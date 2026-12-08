/**
 * Opens the public demo budget the web chat spends from by default: anyone can bill it (no payee allowlist),
 * and the contract keeps the damage small (0.1 tUSD8 per payment, 0.5 tUSD8 a day).
 *
 *   pnpm --filter agent open-public-budget [deposit]      (deposit in tUSD8, default 1.5)
 *
 * OWNER owns agent #1 (from setup-demo), so it can open budgets for it. Set MANDATE_ID to the printed id on the
 * web server so the chat uses it.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { formatUnits, parseUnits } from "viem";
import { TUSD8_DECIMALS, erc20Abi, payBoundAbi } from "@paybound/core";
import { deployment, publicClient, send, wallet } from "./onchain";

const owner = wallet("OWNER_PRIVATE_KEY");
const usd = (n: string) => parseUnits(n, TUSD8_DECIMALS);
const STATE = join(dirname(fileURLToPath(import.meta.url)), "../proof/state.json");
const state = existsSync(STATE) ? JSON.parse(readFileSync(STATE, "utf8")) : {};
if (state.payBound !== deployment.payBound || !state.agentId) throw new Error("Run `pnpm --filter agent setup-demo` first.");
if (state.publicMandateId) {
  console.log(`Public budget already open: #${state.publicMandateId}`);
  process.exit(0);
}

const deposit = usd(process.argv[2] ?? "1.5");
const balance = await publicClient.readContract({ address: deployment.tUSD8, abi: erc20Abi, functionName: "balanceOf", args: [owner.account.address] });
if (balance < deposit) throw new Error(`Owner holds ${formatUnits(balance, TUSD8_DECIMALS)} tUSD8, less than the deposit.`);

await send(owner, { address: deployment.tUSD8, abi: erc20Abi, functionName: "approve", args: [deployment.payBound, deposit] }, "tUSD8: approve public budget deposit");
const validUntil = BigInt(Math.floor(Date.now() / 1000) + 90 * 86_400);
const { result } = await send(
  owner,
  {
    address: deployment.payBound,
    abi: payBoundAbi,
    functionName: "openMandate",
    // 0.1 per payment, 0.5 a day, no trust boost, any payee, 90 days
    args: [BigInt(state.agentId), usd("0.1"), usd("0.5"), 10_000, false, validUntil, deposit, []],
  },
  "PayBound: open public demo budget (any payee, 0.1 per payment)",
);
state.publicMandateId = (result as bigint).toString();
writeFileSync(STATE, JSON.stringify(state, null, 2) + "\n");
console.log(`✓ public budget #${state.publicMandateId} with ${formatUnits(deposit, TUSD8_DECIMALS)} tUSD8. Set MANDATE_ID=${state.publicMandateId} on the web server.`);
