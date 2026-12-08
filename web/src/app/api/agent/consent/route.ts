import { identityRegistryAbi } from "@paybound/core";
import { NextResponse } from "next/server";
import { agentAccount, clientIp, rateLimiter, serverPublicClient } from "@/lib/agent-server";
import { defaultNetwork } from "@/lib/env";

/**
 * ERC-8004 only lets an agent's owner point it at a wallet that agreed to act for it. This returns that
 * agreement: the PayBound agent wallet's EIP-712 signature for `setAgentWallet(agentId, wallet, deadline, sig)`.
 * The owner then sends the transaction themselves, and can undo it any time with `unsetAgentWallet`.
 *
 * Signing it costs nothing and moves no money: the agent can only spend budgets that owner funds and limits.
 */
export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const limited = rateLimiter(10, 500, "agent sign-ups");

export async function POST(req: Request) {
  const account = agentAccount();
  const registry = defaultNetwork.deployment?.identityRegistry;
  if (!account || !registry) return NextResponse.json({ error: "The agent isn't configured on this server." }, { status: 503 });

  let agentId: bigint;
  try {
    const body = await req.json();
    if (!/^\d{1,12}$/.test(String(body.agentId))) throw new Error();
    agentId = BigInt(body.agentId);
  } catch {
    return NextResponse.json({ error: "Send JSON: { agentId }." }, { status: 400 });
  }
  const tooMany = limited(clientIp(req));
  if (tooMany) return NextResponse.json({ error: tooMany }, { status: 429 });

  const client = serverPublicClient();
  try {
    await client.readContract({ address: registry, abi: identityRegistryAbi, functionName: "ownerOf", args: [agentId] });
  } catch {
    return NextResponse.json({ error: `Agent #${agentId} isn't registered.` }, { status: 404 });
  }
  const deadline = BigInt(Math.floor(Date.now() / 1000) + 30 * 60);
  const digest = await client.readContract({
    address: registry,
    abi: identityRegistryAbi,
    functionName: "agentWalletDigest",
    args: [agentId, account.address, deadline],
  });
  const signature = await account.sign({ hash: digest });
  return NextResponse.json({ wallet: account.address, deadline: deadline.toString(), signature });
}
