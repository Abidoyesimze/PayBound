import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { NextResponse } from "next/server";

/**
 * The Claude agent's decisions (paid or declined, with its reason), from agent/proof/decisions.jsonl.
 * Payments are also on chain; declines are not (a refusal sends no transaction), so this is where
 * the feed gets them. Only whitelisted fields are returned.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const LOG = join(process.cwd(), "../agent/proof/decisions.jsonl");

export async function GET() {
  let text = "";
  try {
    text = await readFile(LOG, "utf8");
  } catch {
    return NextResponse.json({ decisions: [] });
  }
  const decisions = text
    .split("\n")
    .filter(Boolean)
    .flatMap((line) => {
      try {
        const d = JSON.parse(line);
        return [
          {
            at: String(d.at ?? ""),
            outcome: d.outcome === "paid" ? "paid" : "declined",
            invoiceId: Number(d.invoiceId) || 0,
            reason: String(d.reason ?? "").slice(0, 400),
            txHash: typeof d.txHash === "string" && /^0x[0-9a-fA-F]{64}$/.test(d.txHash) ? d.txHash : null,
            document: typeof d.document === "string" ? basename(d.document) : null,
          },
        ];
      } catch {
        return [];
      }
    })
    .reverse()
    .slice(0, 50);
  return NextResponse.json({ decisions });
}
