/**
 * Proves the contract is the last line of defence: the agent's wallet calls agentPay directly on an
 * over-limit invoice, skipping Claude and skipping simulation. The transaction is mined and reverts with
 * PaymentRefused(OverPerPaymentCap), and the failed transaction stays on the explorer as evidence.
 *
 *   pnpm --filter agent force-overspend <invoiceId>
 */
import { BaseError, decodeErrorResult, keccak256, toHex, type Hex } from "viem";
import { describeRefusal, payBoundAbi, txUrl } from "@paybound/core";
import { demoMandateId, deployment, publicClient, recordProof, wallet } from "./onchain";

const invoiceId = BigInt(process.argv[2] ?? "0");
if (invoiceId === 0n) {
  console.error("Usage: pnpm --filter agent force-overspend <invoiceId>");
  process.exit(1);
}
const agent = wallet("AGENT_PRIVATE_KEY");
const mandateId = demoMandateId();

const refusal = await publicClient.readContract({
  address: deployment.payBound,
  abi: payBoundAbi,
  functionName: "checkAgentPayment",
  args: [mandateId, invoiceId, agent.account.address],
});
console.log(`checkAgentPayment says: ${describeRefusal(refusal).code}. Sending anyway, with no simulation...`);

// A fixed gas limit skips estimation, which would otherwise stop us before broadcasting.
const hash = await agent.writeContract({
  address: deployment.payBound,
  abi: payBoundAbi,
  functionName: "agentPay",
  args: [mandateId, invoiceId, keccak256(toHex("forced overspend test"))],
  gas: 300_000n,
  type: "legacy",
});
const receipt = await publicClient.waitForTransactionReceipt({ hash });
console.log(`mined in block ${receipt.blockNumber}: ${receipt.status}`);

if (receipt.status === "reverted") {
  // Replay the call at that block to read the revert reason.
  let reason = "unknown";
  try {
    await publicClient.call({
      account: agent.account.address,
      to: deployment.payBound,
      data: (await publicClient.getTransaction({ hash })).input as Hex,
      blockNumber: receipt.blockNumber - 1n,
    });
  } catch (err) {
    // viem nests the RPC error; walk the chain to the first error that carries revert data.
    const withData = err instanceof BaseError ? err.walk((e) => typeof (e as { data?: unknown }).data === "string") : undefined;
    const data = (withData as { data?: Hex } | undefined)?.data;
    if (data) {
      const decoded = decodeErrorResult({ abi: payBoundAbi, data });
      reason = `${decoded.errorName}(${decoded.args?.map((a) => describeRefusal(Number(a)).code).join(", ")})`;
    }
  }
  console.log(`contract refused: ${reason}`);
  recordProof(`Contract refuses forced overspend on invoice #${invoiceId} (reverted: ${reason})`, hash, {
    block: Number(receipt.blockNumber),
    status: "reverted",
  });
}
console.log(txUrl(hash));
