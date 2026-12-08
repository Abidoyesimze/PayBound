import { keccak256, toHex } from "viem";

/** How long an owner's signature authorizing one chat request stays valid. */
export const AUTH_WINDOW_MS = 10 * 60_000;

/**
 * The message a budget's owner signs (no gas) to let the agent handle one invoice from their budget.
 * Shared by the browser, which asks the wallet to sign it, and the server, which checks the signer owns the budget.
 */
export function agentAuthMessage(mandateId: bigint | string, text: string, issuedAt: string): string {
  return [
    `PayBound: let the agent handle this invoice from my budget #${mandateId}.`,
    `It pays only if the invoice passes every check and the budget's limits.`,
    ``,
    `Invoice fingerprint: ${keccak256(toHex(text))}`,
    `Issued at: ${issuedAt}`,
  ].join("\n");
}

/** ERC-8004 registration file for a user's own PayBound agent, as a base64 data URI (ASCII only). */
export function agentRegistrationUri(owner: string, payBound: string): string {
  const file = {
    type: "https://eips.ethereum.org/EIPS/eip-8004#registration-v1",
    name: `PayBound agent for ${owner.slice(0, 6)}…${owner.slice(-4)}`.replace("…", "..."),
    description: "Claude-powered accounts-payable agent. Pays invoices in tUSD8 on QDay Aevum, only within the budget its owner set in PayBound.",
    image: "",
    services: [{ name: "paybound", endpoint: `eip155:44005:${payBound}`, version: "1" }],
    x402Support: false,
    active: true,
    registrations: [],
    supportedTrust: ["reputation"],
  };
  const json = JSON.stringify(file);
  const b64 = typeof btoa === "function" ? btoa(json) : Buffer.from(json).toString("base64");
  return `data:application/json;base64,${b64}`;
}
