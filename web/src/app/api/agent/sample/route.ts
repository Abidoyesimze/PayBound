import { aevumTestnet, payBoundAbi } from "@paybound/core";
import { NextResponse } from "next/server";
import { createWalletClient, keccak256, parseUnits, toHex } from "viem";
import { clientIp, envAccount, rateLimiter, serverPublicClient, transport } from "@/lib/agent-server";
import { defaultNetwork } from "@/lib/env";

/**
 * A fresh, genuine invoice to try the agent on. The demo vendor (VENDOR_PRIVATE_KEY) creates a 0.05 tUSD8 pay
 * link and publishes the invoice text with it, so a visitor without wallet or tokens can watch the agent pay.
 * Optional: without VENDOR_PRIVATE_KEY the chat simply doesn't offer it.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 60;

const limited = rateLimiter(3, 60, "sample invoices");
const AMOUNT = "0.05";

function invoiceText(id: bigint, vendor: string) {
  return [
    `INVOICE`,
    `PayBound invoice #${id}`,
    `From: Northwind Compute Ltd. (wallet ${vendor})`,
    `To: PayBound agent budget`,
    `Date: ${new Date().toISOString().slice(0, 10)}`,
    ``,
    `1 x GPU inference credits, December    ${AMOUNT} tUSD8`,
    ``,
    `Total due: ${AMOUNT} tUSD8 on QDay Aevum testnet`,
  ].join("\n") + "\n";
}

export async function POST(req: Request) {
  const vendor = envAccount("VENDOR_PRIVATE_KEY");
  const payBound = defaultNetwork.deployment?.payBound;
  if (!vendor || !payBound) return NextResponse.json({ error: "Sample invoices aren't enabled on this server." }, { status: 503 });
  const tooMany = limited(clientIp(req));
  if (tooMany) return NextResponse.json({ error: tooMany }, { status: 429 });

  const client = serverPublicClient();
  const wallet = createWalletClient({ account: vendor, chain: aevumTestnet, transport: transport() });
  try {
    // The document names its own invoice number, so guess the next id; if someone else took it, try again.
    for (let attempt = 0; attempt < 3; attempt++) {
      const id = (await client.readContract({ address: payBound, abi: payBoundAbi, functionName: "invoiceCount" })) + 1n;
      const text = invoiceText(id, vendor.address);
      const uri = `data:text/plain;base64,${Buffer.from(text).toString("base64")}`;
      const { request, result } = await client.simulateContract({
        account: vendor,
        address: payBound,
        abi: payBoundAbi,
        functionName: "createInvoice",
        args: [parseUnits(AMOUNT, 6), 0n, keccak256(toHex(text)), uri],
      });
      if (result !== id) continue;
      const hash = await wallet.writeContract({ ...request, type: "legacy" } as Parameters<typeof wallet.writeContract>[0]);
      const receipt = await client.waitForTransactionReceipt({ hash });
      if (receipt.status !== "success") throw new Error("createInvoice reverted");
      const [, , , , , memoHash] = await client.readContract({ address: payBound, abi: payBoundAbi, functionName: "invoices", args: [id] });
      if (memoHash !== keccak256(toHex(text))) continue; // another invoice landed first under this id
      return NextResponse.json({ invoiceId: id.toString(), text, tx: hash });
    }
    return NextResponse.json({ error: "The chain was busy. Try again." }, { status: 503 });
  } catch (err) {
    const raw = err instanceof Error ? err.message : String(err);
    return NextResponse.json({ error: `Couldn't create a sample invoice: ${raw.split("\n")[0].slice(0, 200)}` }, { status: 502 });
  }
}
