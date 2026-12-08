import { readFile, appendFile, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { runAgent, pastedTextHashes, type AgentEvent } from "agent/core";
import { aevumTestnet, getLogsChunked, payBoundAbi, txUrl } from "@paybound/core";
import { NextResponse } from "next/server";
import { createPublicClient, createWalletClient, getAbiItem, http, isHex, type Address, type Hex, type PublicClient } from "viem";
import { nonceManager, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { defaultNetwork } from "@/lib/env";

/**
 * The web chat's agent. The browser sends a pasted invoice; this route runs the same Claude agent as the CLI
 * (agent/src/core.ts) and streams each step back as NDJSON. The agent's key never leaves the server.
 *
 * Anyone who can open the page can ask the agent to pay. What bounds that:
 *  - PayBound itself: only approved payees, per-payment and daily caps, expiry, kill switch.
 *  - The host guard in the core: it signs only if the document matches the on-chain hash and the dry run passes.
 *  - Rate limits below (per IP and per day), which also cap Claude API spend.
 * The limits live in this process's memory: fine for `next start` on one server, not for serverless.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

const MAX_CHARS = 8_000;
const PER_IP_PER_10_MIN = 6;
const DAILY_RUNS = Number(process.env.AGENT_DAILY_RUN_LIMIT ?? 200);
const DECISIONS_LOG = join(process.cwd(), "../agent/proof/decisions.jsonl");
const PROOF_LOG = join(process.cwd(), "../agent/proof/44005.jsonl");
const STATE = join(process.cwd(), "../agent/proof/state.json");
const EXAMPLES = [
  { label: "Normal invoice", file: "01-legit.txt" },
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

const hits = new Map<string, number[]>();
let day = "";
let runsToday = 0;

let cachedAccount: PrivateKeyAccount | null | undefined;
function agentAccount(): PrivateKeyAccount | undefined {
  if (cachedAccount !== undefined) return cachedAccount ?? undefined;
  const raw = process.env.AGENT_PRIVATE_KEY?.trim();
  const key = (raw?.startsWith("0x") ? raw : `0x${raw ?? ""}`) as Hex;
  cachedAccount = raw && isHex(key) && key.length === 66 ? privateKeyToAccount(key, { nonceManager }) : null;
  return cachedAccount ?? undefined;
}

async function mandateId(): Promise<bigint | undefined> {
  if (process.env.MANDATE_ID) return BigInt(process.env.MANDATE_ID);
  try {
    const state = JSON.parse(await readFile(STATE, "utf8"));
    if (state.payBound === defaultNetwork.deployment?.payBound && state.mandateId) return BigInt(state.mandateId);
  } catch {}
  return undefined;
}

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

function clientIp(req: Request): string {
  const header = process.env.TRUSTED_IP_HEADER;
  if (header) return req.headers.get(header) ?? "unknown";
  const xff = req.headers.get("x-forwarded-for");
  return xff ? xff.split(",").at(-1)!.trim() : "local";
}

function rateLimited(ip: string): string | null {
  const today = new Date().toISOString().slice(0, 10);
  if (today !== day) {
    day = today;
    runsToday = 0;
  }
  if (runsToday >= DAILY_RUNS) return "The agent has handled its maximum number of invoices for today. Try again tomorrow.";
  const now = Date.now();
  const recent = (hits.get(ip) ?? []).filter((t) => now - t < 600_000);
  if (recent.length >= PER_IP_PER_10_MIN) return "Too many invoices from you in the last 10 minutes. Wait a few minutes and try again.";
  recent.push(now);
  hits.set(ip, recent);
  runsToday++;
  return null;
}

/** Whether the chat can run here, and which budget it spends from. */
export async function GET() {
  const account = agentAccount();
  const id = await mandateId();
  return NextResponse.json({
    enabled: Boolean(account && id && process.env.ANTHROPIC_API_KEY && defaultNetwork.deployment),
    agentWallet: account?.address ?? null,
    mandateId: id?.toString() ?? null,
    examples: await examples(),
  });
}

export async function POST(req: Request) {
  const deployment = defaultNetwork.deployment;
  const account = agentAccount();
  const id = await mandateId();
  if (!deployment || !account || id === undefined || !process.env.ANTHROPIC_API_KEY) {
    return NextResponse.json({ error: "The agent isn't configured on this server." }, { status: 503 });
  }

  let text: unknown;
  try {
    ({ text } = await req.json());
  } catch {
    return NextResponse.json({ error: "Send JSON: { text }." }, { status: 400 });
  }
  if (typeof text !== "string" || !text.trim()) return NextResponse.json({ error: "Paste an invoice first." }, { status: 400 });
  if (text.length > MAX_CHARS) return NextResponse.json({ error: `Invoices are limited to ${MAX_CHARS.toLocaleString()} characters.` }, { status: 400 });

  const transport = http(aevumTestnet.rpcUrls.default.http[0]);
  const publicClient = createPublicClient({ chain: aevumTestnet, transport }) as PublicClient;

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

  const limited = rateLimited(clientIp(req));
  if (limited) return NextResponse.json({ error: limited }, { status: 429 });

  const walletClient = createWalletClient({ account, chain: aevumTestnet, transport });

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
