/**
 * Clients, roles and a safe transaction helper for PayBound on Aevum testnet.
 * Follows the starter kit's rules: simulate before sending, legacy (type 0) transactions, HTTPS only.
 */
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  http,
  isHex,
  type Abi,
  type Account,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { aevumDeployment, aevumTestnet, txUrl } from "@paybound/core";

export const deployment = (() => {
  if (!aevumDeployment) throw new Error("No Aevum deployment. Run `make deploy-aevum` and `pnpm sync` first.");
  return aevumDeployment;
})();

export const publicClient = createPublicClient({ chain: aevumTestnet, transport: http() });

export function keyFromEnv(name: string): Hex {
  const v = process.env[name]?.trim();
  const key = (v?.startsWith("0x") ? v : `0x${v}`) as Hex;
  if (!v || !isHex(key) || key.length !== 66) {
    throw new Error(`${name} is missing or not a 32-byte hex key. Put it in web/.env or .env (both git-ignored).`);
  }
  return key;
}

export function wallet(envName: string) {
  const account = privateKeyToAccount(keyFromEnv(envName));
  return createWalletClient({ account, chain: aevumTestnet, transport: http() });
}

export type Wallet = ReturnType<typeof wallet>;

const here = dirname(fileURLToPath(import.meta.url));
const PROOF_LOG = join(here, "../proof/44005.jsonl");

/** Appends a line to agent/proof/44005.jsonl, which becomes the README's proof table. */
export function recordProof(step: string, hash: Hex, extra: Record<string, unknown> = {}) {
  mkdirSync(dirname(PROOF_LOG), { recursive: true });
  appendFileSync(PROOF_LOG, JSON.stringify({ step, hash, url: txUrl(hash), at: new Date().toISOString(), ...extra }) + "\n");
}

/** Simulates, sends as a legacy transaction, waits, and throws if it reverted. */
export async function send<
  const abi extends Abi,
  name extends ContractFunctionName<abi, "nonpayable" | "payable">,
  args extends ContractFunctionArgs<abi, "nonpayable" | "payable", name>,
>(
  from: Wallet,
  call: { address: Hex; abi: abi; functionName: name; args: args },
  proofStep?: string,
) {
  // Arguments are type-checked at the call site via the generics above; viem's overloads need a loose cast here.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const { request, result } = await publicClient.simulateContract({ ...(call as any), account: from.account as Account });
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const hash = await from.writeContract({ ...(request as any), type: "legacy" });
  const receipt = await publicClient.waitForTransactionReceipt({ hash });
  if (receipt.status !== "success") throw new Error(`${String(call.functionName)} reverted: ${txUrl(hash)}`);
  if (proofStep) recordProof(proofStep, hash, { block: Number(receipt.blockNumber) });
  return { hash, receipt, result: result as unknown };
}

const DECISIONS_LOG = join(here, "../proof/decisions.jsonl");

/** Appends the agent's decision (paid or declined, with its reason) to agent/proof/decisions.jsonl. */
export function recordDecision(entry: Record<string, unknown>) {
  mkdirSync(dirname(DECISIONS_LOG), { recursive: true });
  appendFileSync(DECISIONS_LOG, JSON.stringify({ at: new Date().toISOString(), ...entry }) + "\n");
}

/** The budget the demo agent spends from: MANDATE_ID, or the one setup-demo opened. */
export function demoMandateId(): bigint {
  if (process.env.MANDATE_ID) return BigInt(process.env.MANDATE_ID);
  const statePath = join(here, "../proof/state.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  if (state.payBound !== deployment.payBound || !state.mandateId) throw new Error("Run `pnpm --filter agent setup-demo` first.");
  return BigInt(state.mandateId);
}
