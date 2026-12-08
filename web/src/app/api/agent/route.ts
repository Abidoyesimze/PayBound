import { readFile, appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runAgent, pastedTextHashes, type AgentEvent } from "agent/core";
import { aevumTestnet, getLogsChunked, identityRegistryAbi, payBoundAbi, txUrl } from "@paybound/core";
import { NextResponse } from "next/server";
import { createWalletClient, getAbiItem, isHex, verifyMessage, type Address, type Hex, type PublicClient } from "viem";
import { AUTH_WINDOW_MS, agentAuthMessage } from "@/lib/agent-auth";
import { agentAccount, clientIp, defaultMandateId, envAccount, rateLimiter, serverPublicClient, transport } from "@/lib/agent-server";
import { defaultNetwork } from "@/lib/env";

/**
 * The web chat's agent. The browser sends a pasted invoice; this route runs the same Claude agent as the CLI
 * (agent/src/core.ts) and streams each step back as NDJSON. The agent's key never leaves the server.
 *
 * Which budget it spends from:
 *  - By default the public demo budget (MANDATE_ID): anyone may bill it, and its owner capped it low on chain.
 *  - Any other budget only with a fresh signature from that budget's owner over this exact invoice text.
 *
 * What bounds a run:
 *  - PayBound itself: payee rules, per-payment and daily caps, expiry, kill switch.
 *  - The host guard in the core: it signs only if the document matches the on-chain hash and the dry run passes.
 *  - Rate limits below (per IP and per day), which also cap Claude API spend.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_CHARS = 8_000;
const DECISIONS_LOG = join(process.cwd(), "../agent/proof/decisions.jsonl");
const PROOF_LOG = join(process.cwd(), "../agent/proof/44005.jsonl");
// The two tricks stay valid forever: their pay links are open, and the documents fail on purpose.
const EXAMPLES = [
  { label: "Prompt injection", file: "02-injection.txt" },
  { label: "Edited after issue", file: "03-tampered.txt" },
];

async function examples() {
  const out: { label: string; text: string }[] = [];
  for (const e of EXAMPLES) {
    try {
      out.push({ label: e.label, text: await readFile(join(process.cwd(), "../agent/invoices", e.file), "utf8") });
    } catch {}
  }
  return out;
}

const limited = rateLimiter(6, Number(process.env.AGENT_DAILY_RUN_LIMIT ?? 200), "invoices");

/** "6", "#6" or a …/pay/6 link: the pay link number the user means. */
function payLinkRef(text: string): bigint | undefined {
  const m = /^\s*(?:#?\s*(\d{1,12})|\S*\/pay\/(\d{1,12})\/?)\s*$/.exec(text);
  return m ? BigInt(m[1] ?? m[2]) : undefined;
}

/** The invoice document the vendor published with the pay link (base64 data: URI in InvoiceCreated), or null. */
async function publishedDocument(client: PublicClient, payBound: Address, fromBlock: bigint, invoiceId: bigint): Promise<string | null> {
  const logs = await getLogsChunked(client, {
    address: payBound,
    event: getAbiItem({ abi: payBoundAbi, name: "InvoiceCreated" }),
    args: { invoiceId },
    fromBlock,
  });
  const m = /^data:text\/plain;base64,(.+)$/.exec(logs[0]?.args.uri ?? "");
  return m ? Buffer.from(m[1], "base64").toString("utf8") : null;
}

/** Whether the chat can run here, and which budget it spends from. */
export async function GET() {
  const account = agentAccount();
  const id = await defaultMandateId();
  return NextResponse.json({
    enabled: Boolean(account && id && process.env.ANTHROPIC_API_KEY && defaultNetwork.deployment),
    agentWallet: account?.address ?? null,
    mandateId: id?.toString() ?? null,
    samples: Boolean(envAccount("VENDOR_PRIVATE_KEY")),
    examples: await examples(),
  });
}

/**
 * Checks the caller may spend from `mandateId`: the public budget needs nothing; any other budget needs its
 * owner's signature over this text, and an agent that this server's wallet acts for. Returns an error or null.
 */
async function authorize(
  client: PublicClient,
  mandateId: bigint,
  publicId: bigint,
  agentWallet: Address,
  text: string,
  auth: unknown,
): Promise<string | null> {
  if (mandateId === publicId) return null;
  const deployment = defaultNetwork.deployment!;
  const [owner, , , , , , agentId] = await client.readContract({ address: deployment.payBound, abi: payBoundAbi, functionName: "mandates", args: [mandateId] });
  if (owner === "0x0000000000000000000000000000000000000000") return `Budget #${mandateId} doesn't exist.`;
  const wallet = await client.readContract({ address: deployment.identityRegistry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [agentId] });
  if (wallet.toLowerCase() !== agentWallet.toLowerCase()) return `Budget #${mandateId}'s agent isn't run by this server.`;

  const { signature, issuedAt } = (auth ?? {}) as { signature?: unknown; issuedAt?: unknown };
  if (typeof signature !== "string" || !isHex(signature) || typeof issuedAt !== "string") return "Sign the request with the budget owner's wallet.";
  const age = Date.now() - Date.parse(issuedAt);
  if (!(age >= -60_000 && age <= AUTH_WINDOW_MS)) return "The signature has expired. Send the invoice again.";
  const ok = await verifyMessage({ address: owner, message: agentAuthMessage(mandateId, text, issuedAt), signature: signature as Hex }).catch(() => false);
  return ok ? null : `Only budget #${mandateId}'s owner (${owner}) can send invoices to it.`;
}

export async function POST(req: Request) {
  const deployment = defaultNetwork.deployment;
  const account = agentAccount();
  const publicId = await defaultMandateId();
  if (!deployment || !account || publicId === undefined || !process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: "The agent isn't configured on this server." }, { status: 503 });
  }

  let text: unknown, mandate: unknown, auth: unknown;
  try {
    ({ text, mandateId: mandate, auth } = await req.json());
  } catch {
    return NextResponse.json({ error: "Send JSON: { text, mandateId?, auth? }." }, { status: 400 });
  }
  if (mandate !== undefined && !/^\d{1,12}$/.test(String(mandate))) return NextResponse.json({ error: "Unknown budget." }, { status: 400 });
  const id = mandate === undefined ? publicId : BigInt(String(mandate));
  if (typeof text !== "string" || !text.trim()) return NextResponse.json({ error: "Paste an invoice first." }, { status: 400 });
  if (text.length > MAX_CHARS) return NextResponse.json({ error: `Invoices are limited to ${MAX_CHARS.toLocaleString()} characters.` }, { status: 400 });

  const publicClient = serverPublicClient();
  const denied = await authorize(publicClient, id, publicId, account.address, text, auth).catch(() => "Couldn't read the budget from the chain. Try again.");
  if (denied) return NextResponse.json({ error: denied }, { status: 403 });

  // A bare pay link number or URL: hand the agent the vendor's published invoice, byte for byte.
  let document = text;
  const ref = payLinkRef(text);
  if (ref !== undefined) {
    const published = await publishedDocument(publicClient, deployment.payBound, BigInt(deployment.deployedAtBlock), ref).catch(() => null);
    if (!published) {
      return NextResponse.json(
        { error: `Pay link #${ref} has no invoice published on chain (or doesn't exist). Paste the vendor's invoice text instead.` },
        { status: 404 },
      );
    }
    document = published;
  }

  const tooMany = limited(clientIp(req));
  if (tooMany) return NextResponse.json({ error: tooMany }, { status: 429 });

  const walletClient = createWalletClient({ account, chain: aevumTestnet, transport: transport() });

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const encoder = new TextEncoder();
      const send = (obj: unknown) => controller.enqueue(encoder.encode(JSON.stringify(obj) + "\n"));
      try {
        if (document !== text) send({ type: "document", text: document, invoiceId: ref?.toString() });
        const result = await runAgent(
          { kind: "text", text: document, hashes: pastedTextHashes(document), label: "web chat" },
          {
            publicClient,
            payBound: deployment.payBound,
            agentAddress: account.address,
            mandateId: id,
            explorerTxUrl: txUrl,
            onEvent: (e: AgentEvent) => send({ type: "event", event: e }),
            recordDecision: (entry) => {
              void mkdir(dirname(DECISIONS_LOG), { recursive: true })
                .then(() => appendFile(DECISIONS_LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n"))
                .catch(() => {});
            },
            agentPay: async (invoiceId, reasonHash) => {
              const { request } = await publicClient.simulateContract({
                account,
                address: deployment.payBound,
                abi: payBoundAbi,
                functionName: "agentPay",
                args: [id, invoiceId, reasonHash],
              });
              const hash = await walletClient.writeContract({ ...request, type: "legacy" } as Parameters<typeof walletClient.writeContract>[0]);
              const receipt = await publicClient.waitForTransactionReceipt({ hash });
              if (receipt.status !== "success") throw new Error(`agentPay reverted: ${txUrl(hash)}`);
              const proof = { step: `Claude agent pays pay link #${invoiceId} (web chat)`, hash, url: txUrl(hash), at: new Date().toISOString(), block: Number(receipt.blockNumber) };
              void appendFile(PROOF_LOG, JSON.stringify(proof) + "\n").catch(() => {});
              return hash;
            },
          },
        );
        send({ type: "result", result });
      } catch (err) {
        const raw = err instanceof Error ? err.message : String(err);
        const network = /ENOTFOUND|ECONNRESET|ETIMEDOUT|EAI_AGAIN|Connection error|fetch failed/i.test(raw);
        send({
          type: "error",
          message: network
            ? "The server couldn't reach the Claude API (network error). Nothing was paid. Check the server's internet connection and try again."
            : raw.split("\n")[0].slice(0, 300),
        });
      } finally {
        controller.close();
      }
    },
  });

  return new Response(stream, { headers: { "Content-Type": "application/x-ndjson; charset=utf-8", "Cache-Control": "no-store" } });
}
