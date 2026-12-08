/**
 * Sets up the PayBound demo on Aevum testnet with real transactions:
 *   1. OWNER registers the agent in the ERC-8004 IdentityRegistry, with a registration file.
 *   2. AGENT signs consent and OWNER binds it as the agent's `agentWallet`.
 *   3. OWNER funds a budget (mandate): caps, expiry, approved payee VENDOR.
 *   4. VENDOR creates a pay link, AGENT pays it, VENDOR rates the agent.
 *
 *   pnpm --filter agent setup-demo
 *
 * Re-running skips steps already done (state in agent/proof/state.json) and does one more pay + rate.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatUnits, keccak256, parseUnits, toHex, type Hex } from "viem";
import { TUSD8_DECIMALS, addressUrl, erc20Abi, identityRegistryAbi, payBoundAbi } from "@paybound/core";
import { deployment, publicClient, send, wallet } from "./onchain";

const owner = wallet("OWNER_PRIVATE_KEY");
const agent = wallet("AGENT_PRIVATE_KEY");
const vendor = wallet("VENDOR_PRIVATE_KEY");
const usd = (n: string) => parseUnits(n, TUSD8_DECIMALS);
const fmt = (n: bigint) => `${formatUnits(n, TUSD8_DECIMALS)} tUSD8`;

const here = dirname(fileURLToPath(import.meta.url));
const STATE = join(here, "../proof/state.json");
type State = { payBound: Hex; agentId?: string; walletBound?: boolean; mandateId?: string };
let state: State = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : { payBound: deployment.payBound };
if (state.payBound !== deployment.payBound) state = { payBound: deployment.payBound }; // new deployment: start over
const save = () => writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");

const id = { address: deployment.identityRegistry, abi: identityRegistryAbi } as const;
const pb = { address: deployment.payBound, abi: payBoundAbi } as const;

console.log(`PayBound ${deployment.payBound}`);
console.log(`owner ${owner.account.address}\nagent ${agent.account.address}\nvendor ${vendor.account.address}\n`);

/** ERC-8004 registration file, stored on chain as a base64 data URI (the EIP's recommendation). */
function registrationFile(agentId?: bigint) {
  const file = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: "PayBound Accounts-Payable Agent",
    description:
      "Claude-powered agent that reads invoices and pays them in tUSD8 on QDay Aevum, only within the budget its owner set in PayBound.",
    image: "",
    services: [{ name: "paybound", endpoint: `eip155:44005:${deployment.payBound}`, version: "1" }],
    x402Support: false,
    active: true,
    registrations: agentId
      ? [{ agentId: Number(agentId), agentRegistry: `eip155:44005:${deployment.identityRegistry}` }]
      : [],
    supportedTrust: ["reputation"],
  };
  return `data:application/json;base64,${Buffer.from(JSON.stringify(file)).toString("base64")}`;
}

// 1. Register the agent ------------------------------------------------------------------------
if (!state.agentId) {
  const { result } = await send(owner, { ...id, functionName: "register", args: [registrationFile()] }, "ERC-8004: register agent");
  const agentId = result as bigint;
  await send(owner, { ...id, functionName: "setAgentURI", args: [agentId, registrationFile(agentId)] }, "ERC-8004: set registration file");
  state.agentId = agentId.toString();
  save();
}
const agentId = BigInt(state.agentId);
console.log(`✓ ERC-8004 agent #${agentId}`);

// 2. Bind the agent's wallet (the agent signs, proving it accepts) ------------------------------
if (!state.walletBound) {
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 3600);
  const digest = await publicClient.readContract({
    ...id,
    functionName: "agentWalletDigest",
    args: [agentId, agent.account.address, deadline],
  });
  const signature = await agent.account.sign!({ hash: digest });
  await send(owner, { ...id, functionName: "setAgentWallet", args: [agentId, agent.account.address, deadline, signature] }, "ERC-8004: bind agentWallet");
  state.walletBound = true;
  save();
}
console.log(`✓ agentWallet = ${await publicClient.readContract({ ...id, functionName: "getAgentWallet", args: [agentId] })}`);

// 3. Fund a budget ------------------------------------------------------------------------------
if (!state.mandateId) {
  const deposit = usd("3");
  await send(owner, { address: deployment.tUSD8, abi: erc20Abi, functionName: "approve", args: [deployment.payBound, deposit] }, "tUSD8: approve budget deposit");
  const validUntil = BigInt(Math.floor(Date.now() / 1000) + 14 * 24 * 3600);
  const { result } = await send(
    owner,
    {
      ...pb,
      functionName: "openMandate",
      // 1 tUSD8 per payment, 2 tUSD8 a day, up to 1.5x with good reputation, only VENDOR, 14 days, 3 tUSD8 deposit
      args: [agentId, usd("1"), usd("2"), 15_000, true, validUntil, deposit, [vendor.account.address]],
    },
    "PayBound: open agent budget",
  );
  state.mandateId = (result as bigint).toString();
  save();
}
const mandateId = BigInt(state.mandateId);
const [perPayment, daily] = await publicClient.readContract({ ...pb, functionName: "effectiveLimits", args: [mandateId] });
console.log(`✓ budget #${mandateId}: ${fmt(perPayment)} per payment, ${fmt(daily)} per day`);

// 4. Vendor creates a pay link, the agent pays it, the vendor rates the agent ---------------------
const memo = `Invoice from ${vendor.account.address}: API credits, December. Amount 0.50 tUSD8.`;
const { result: invoiceResult } = await send(
  vendor,
  { ...pb, functionName: "createInvoice", args: [usd("0.5"), 0n, keccak256(toHex(memo)), ""] },
  "PayBound: vendor creates pay link",
);
const invoiceId = invoiceResult as bigint;
console.log(`✓ pay link #${invoiceId} for 0.5 tUSD8`);

const refusal = await publicClient.readContract({ ...pb, functionName: "checkAgentPayment", args: [mandateId, invoiceId, agent.account.address] });
if (refusal !== 0) throw new Error(`agent payment would be refused: ${refusal}`);
const reason = `Approved vendor, 0.5 tUSD8 is within the 1 tUSD8 per-payment cap and today's remaining budget.`;
await send(agent, { ...pb, functionName: "agentPay", args: [mandateId, invoiceId, keccak256(toHex(reason))] }, "PayBound: agent pays pay link");
console.log(`✓ agent paid pay link #${invoiceId}`);

await send(vendor, { ...pb, functionName: "rateAgent", args: [invoiceId, 95, ""] }, "PayBound → ERC-8004: vendor rates agent");
const [ratings, scoreX100] = await publicClient.readContract({ ...pb, functionName: "trust", args: [agentId] });
console.log(`✓ vendor rated the agent 95/100 (trust score ${Number(scoreX100) / 100}, ${ratings} ratings)`);

const vendorBalance = await publicClient.readContract({ address: deployment.tUSD8, abi: erc20Abi, functionName: "balanceOf", args: [vendor.account.address] });
console.log(`\nvendor holds ${fmt(vendorBalance)} · ${addressUrl(deployment.payBound)}`);
