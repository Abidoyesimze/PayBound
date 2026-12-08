/** End-to-end check of the web app's gasless relay: the vendor creates a pay link, a payer signs EIP-3009, /api/relay submits. */
import { authorizationWindow, checkoutTypedData, payBoundAbi } from "@paybound/core";
import { keccak256, parseEventLogs, parseUnits, toHex } from "viem";
import { deployment, publicClient, recordProof, send, wallet } from "./onchain";

const base = process.env.WEB_URL ?? "http://localhost:3100";
const vendor = wallet("VENDOR_PRIVATE_KEY");
const payer = wallet("OWNER_PRIVATE_KEY");
const pb = { address: deployment.payBound, abi: payBoundAbi } as const;

const status = await (await fetch(`${base}/api/relay?chainId=44005`)).json();
console.log("relay status", status);

const doc = `INVOICE\nPayBound gasless relay test\nTotal due: 0.05 tUSD8\n`;
const { receipt } = await send(
  vendor,
  { ...pb, functionName: "createInvoice", args: [parseUnits("0.05", 6), 0n, keccak256(toHex(doc)), `data:text/plain;base64,${Buffer.from(doc).toString("base64")}`] },
  "Vendor creates pay link (web relay test)",
);
const [ev] = parseEventLogs({ abi: payBoundAbi, logs: receipt.logs, eventName: "InvoiceCreated" });
const id = ev.args.invoiceId;
const nonce = await publicClient.readContract({ ...pb, functionName: "authorizationNonce", args: [id] });
const { validAfter, validBefore } = authorizationWindow(600);
const signature = await payer.signTypedData(
  checkoutTypedData(44005, deployment.tUSD8, { from: payer.account.address, to: deployment.payBound, value: parseUnits("0.05", 6), validAfter, validBefore, nonce }),
);
const res = await fetch(`${base}/api/relay`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ chainId: 44005, invoiceId: id.toString(), from: payer.account.address, validAfter: validAfter.toString(), validBefore: validBefore.toString(), signature }),
});
const body = await res.json();
console.log(res.status, body);
if (body.hash) {
  const r = await publicClient.waitForTransactionReceipt({ hash: body.hash });
  const inv = await publicClient.readContract({ ...pb, functionName: "invoices", args: [id] });
  recordProof(`Gasless pay via web /api/relay (pay link #${id})`, body.hash, { block: Number(r.blockNumber) });
  console.log(`pay link #${id}: tx ${r.status}, status ${inv[2]} (2 = paid), payer ${inv[6]}`);
}
