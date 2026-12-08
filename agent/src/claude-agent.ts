/**
 * CLI wrapper around the shared agent core (src/core.ts): reads an invoice file, prints each step, and signs
 * with this machine's agent key.
 */
import { readFileSync } from "node:fs";
import { extname, relative } from "node:path";
import { keccak256, type Hex, type PublicClient } from "viem";
import { payBoundAbi, txUrl } from "@paybound/core";
import { runAgent, type AgentResult, type ImageMediaType, type InvoiceDocument } from "./core";
import { deployment, publicClient, recordDecision, send, type Wallet } from "./onchain";

const IMAGE_TYPES: Record<string, ImageMediaType> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export type { AgentResult };

/** Runs the agent on one invoice file. `agent` is the wallet registered as the ERC-8004 agentWallet. */
export async function handleInvoice(documentPath: string, agent: Wallet, mandateId: bigint): Promise<AgentResult & { transcript: string[] }> {
  const bytes = readFileSync(documentPath);
  const imageType = IMAGE_TYPES[extname(documentPath).toLowerCase()];
  const hashes = [keccak256(bytes)];
  // Logged in agent/proof, which is public: a path relative to the agent package, never an absolute one.
  const label = relative(process.cwd(), documentPath) || documentPath;
  const doc: InvoiceDocument = imageType
    ? { kind: "image", data: bytes, mediaType: imageType, hashes, label }
    : { kind: "text", text: bytes.toString("utf8"), hashes, label };

  const transcript: string[] = [];
  const log = (line: string) => {
    transcript.push(line);
    console.log(line);
  };

  const result = await runAgent(doc, {
    publicClient: publicClient as PublicClient,
    payBound: deployment.payBound,
    agentAddress: agent.account.address,
    mandateId,
    agentPay: async (invoiceId: bigint, reasonHash: Hex) =>
      (
        await send(
          agent,
          { address: deployment.payBound, abi: payBoundAbi, functionName: "agentPay", args: [mandateId, invoiceId, reasonHash] },
          `Claude agent pays invoice #${invoiceId}`,
        )
      ).hash,
    recordDecision,
    explorerTxUrl: txUrl,
    onEvent: (e) => {
      if (e.type === "text") log(`  claude: ${e.text}`);
      else if (e.type === "tool_call") log(`  → ${e.name}(${JSON.stringify(e.input)})`);
      else if (e.type === "tool_result") log(`  ← ${e.error ? "error: " : ""}${typeof e.result === "string" ? e.result : JSON.stringify(e.result)}`);
      else log(`  claude declined to continue (${e.category})`);
    },
  });
  return { ...result, transcript };
}
