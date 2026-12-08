import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { aevumTestnet } from "@paybound/core";
import { createPublicClient, http, isHex, type Hex, type PublicClient } from "viem";
import { nonceManager, privateKeyToAccount, type PrivateKeyAccount } from "viem/accounts";
import { defaultNetwork } from "@/lib/env";

/** Server-only helpers shared by the agent routes. Keys come from the environment and never leave the server. */

const accounts = new Map<string, PrivateKeyAccount | null>();

/** The account for a private key in env `name` (AGENT_PRIVATE_KEY, VENDOR_PRIVATE_KEY), or undefined if unset. */
export function envAccount(name: string): PrivateKeyAccount | undefined {
  if (!accounts.has(name)) {
    const raw = process.env[name]?.trim();
    const key = (raw?.startsWith("0x") ? raw : `0x${raw ?? ""}`) as Hex;
    accounts.set(name, raw && isHex(key) && key.length === 66 ? privateKeyToAccount(key, { nonceManager }) : null);
  }
  return accounts.get(name) ?? undefined;
}

export const agentAccount = () => envAccount("AGENT_PRIVATE_KEY");

export const transport = () => http(aevumTestnet.rpcUrls.default.http[0]);
export const serverPublicClient = () => createPublicClient({ chain: aevumTestnet, transport: transport() }) as PublicClient;

/** The budget the chat spends from when the user picks none: MANDATE_ID, else the public budget the scripts opened. */
export async function defaultMandateId(): Promise<bigint | undefined> {
  if (process.env.MANDATE_ID) return BigInt(process.env.MANDATE_ID);
  try {
    const state = JSON.parse(await readFile(join(process.cwd(), "../agent/proof/state.json"), "utf8"));
    const id = state.publicMandateId ?? state.mandateId;
    if (state.payBound === defaultNetwork.deployment?.payBound && id) return BigInt(id);
  } catch {}
  return undefined;
}

export function clientIp(req: Request): string {
  const header = process.env.TRUSTED_IP_HEADER;
  if (header) return req.headers.get(header) ?? "unknown";
  const xff = req.headers.get("x-forwarded-for");
  return xff ? xff.split(",").at(-1)!.trim() : "local";
}

/**
 * In-memory limits: `perIp` requests per IP per 10 minutes and `perDay` in total. Fine for one server; on
 * serverless each instance counts separately.
 */
export function rateLimiter(perIp: number, perDay: number, what: string) {
  const hits = new Map<string, number[]>();
  let day = "";
  let today = 0;
  return (ip: string): string | null => {
    const d = new Date().toISOString().slice(0, 10);
    if (d !== day) {
      day = d;
      today = 0;
    }
    if (today >= perDay) return `The daily limit for ${what} is used up. Try again tomorrow.`;
    const now = Date.now();
    const recent = (hits.get(ip) ?? []).filter((t) => now - t < 600_000);
    if (recent.length >= perIp) return `Too many ${what} from you in the last 10 minutes. Wait a few minutes and try again.`;
    recent.push(now);
    hits.set(ip, recent);
    today++;
    return null;
  };
}
