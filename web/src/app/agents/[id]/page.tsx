"use client";

import { addressUrl, txUrl } from "@aevum-kit/aevum";
import { identityRegistryAbi, payBoundAbi, reputationRegistryAbi } from "@paybound/core";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useReadContracts } from "wagmi";
import { useNetwork } from "@/lib/network";
import { decodeRegistration, fmt, short, timeAgo, usePayBoundActivity } from "@/lib/paybound";

export default function AgentPage() {
  const params = useParams<{ id: string }>();
  const valid = /^\d{1,12}$/.test(params.id) && params.id !== "0";
  const id = valid ? BigInt(params.id) : 0n;
  const { net } = useNetwork();
  const d = net.deployment;
  const activity = usePayBoundActivity();

  const reads = useReadContracts({
    allowFailure: true,
    contracts: d
      ? ([
          { address: d.identityRegistry, abi: identityRegistryAbi, functionName: "ownerOf", args: [id], chainId: net.chain.id },
          { address: d.identityRegistry, abi: identityRegistryAbi, functionName: "tokenURI", args: [id], chainId: net.chain.id },
          { address: d.identityRegistry, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [id], chainId: net.chain.id },
          { address: d.payBound, abi: payBoundAbi, functionName: "trust", args: [id], chainId: net.chain.id },
          {
            address: d.reputationRegistry,
            abi: reputationRegistryAbi,
            functionName: "getSummary",
            args: [id, [d.payBound], "paybound", ""],
            chainId: net.chain.id,
          },
        ] as const)
      : [],
    query: { enabled: valid && Boolean(d), refetchInterval: 8_000 },
  });

  if (!valid) {
    return (
      <main className="shell">
        <h1>Agent not found</h1>
      </main>
    );
  }
  if (!d) {
    return (
      <main className="shell">
        <p className="lede">PayBound isn&apos;t deployed on {net.label}.</p>
      </main>
    );
  }

  const [ownerR, uriR, walletR, trustR, summaryR] = reads.data ?? [];
  if (reads.isLoading) {
    return (
      <main className="shell">
        <p className="lede">Loading agent #{params.id}…</p>
      </main>
    );
  }
  if (ownerR?.status !== "success") {
    return (
      <main className="shell">
        <h1>Agent #{params.id} isn&apos;t registered</h1>
        <p className="lede">No ERC-8004 identity with this number exists in PayBound&apos;s Identity Registry.</p>
      </main>
    );
  }

  const owner = ownerR.result;
  const registration = decodeRegistration(uriR?.status === "success" ? uriR.result : undefined);
  const wallet = walletR?.status === "success" ? walletR.result : undefined;
  const [ratings, scoreX100] = trustR?.status === "success" ? trustR.result : [0, 0];
  const summary = summaryR?.status === "success" ? summaryR.result : undefined;
  const reputation = summary && summary[0] > 0n ? Number(summary[1]) / 10 ** summary[2] : undefined;

  const logs = activity.data?.logs ?? [];
  const times = activity.data?.times ?? new Map<bigint, number>();
  const history = logs
    .filter((l) => (l.eventName === "AgentPaid" || l.eventName === "AgentRated" || l.eventName === "MandateOpened") && l.args.agentId === id)
    .sort((a, b) => Number(b.blockNumber - a.blockNumber));
  const paid = history.filter((l) => l.eventName === "AgentPaid");
  const volume = paid.reduce((s, l) => s + (l.eventName === "AgentPaid" ? l.args.amount : 0n), 0n);

  const name = typeof registration?.name === "string" ? registration.name : `Agent #${params.id}`;
  const description = typeof registration?.description === "string" ? registration.description : null;
  const link = (addr: string) =>
    net.hasExplorer ? (
      <a href={addressUrl(addr)} target="_blank" rel="noreferrer">
        {addr}
      </a>
    ) : (
      addr
    );

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">ERC-8004 agent #{params.id}</p>
          <h1>{name}</h1>
          {description && <p className="lede">{description}</p>}
        </div>
      </div>

      <div className="grid-4">
        <div className="card stat">
          <span className="stat-num">{ratings > 0 ? (scoreX100 / 100).toFixed(0) : "—"}</span>
          <span className="fine">PayBound trust score (0–100)</span>
        </div>
        <div className="card stat">
          <span className="stat-num">{ratings}</span>
          <span className="fine">Ratings from vendors</span>
        </div>
        <div className="card stat">
          <span className="stat-num">{paid.length}</span>
          <span className="fine">Invoices paid</span>
        </div>
        <div className="card stat">
          <span className="stat-num">{fmt(volume)}</span>
          <span className="fine">tUSD8 paid</span>
        </div>
      </div>

      <div className="grid-2">
        <section className="card stack">
          <h2>Identity</h2>
          <dl className="kv">
            <dt>Owner</dt>
            <dd>{link(owner)}</dd>
            <dt>Agent wallet</dt>
            <dd>{wallet && wallet !== "0x0000000000000000000000000000000000000000" ? link(wallet) : "not set"}</dd>
            <dt>Identity registry</dt>
            <dd>{link(d.identityRegistry)}</dd>
            <dt>Reputation</dt>
            <dd>
              {reputation !== undefined ? `${reputation.toFixed(1)} average over ${summary![0]} feedback (tag "paybound")` : "No feedback yet"}
            </dd>
          </dl>
          <p className="fine">
            The agent wallet is bound by an EIP-712 signature from that wallet. PayBound only accepts payments sent from it, and stops if the identity
            changes owner.
          </p>
        </section>
        <section className="card stack">
          <h2>Registration file</h2>
          {registration ? <pre className="doc">{JSON.stringify(registration, null, 2)}</pre> : <p className="sub">The agent URI isn&apos;t an inline registration file.</p>}
        </section>
      </div>

      <section className="card flush" aria-label="Agent history">
        <div className="feed-head">
          <h2>History</h2>
        </div>
        {activity.isLoading ? (
          <div className="empty">Reading events…</div>
        ) : history.length === 0 ? (
          <div className="empty">No activity yet.</div>
        ) : (
          <ul className="feed">
            {history.map((l) => (
              <li key={`${l.transactionHash}:${l.logIndex}`} className="feed-row">
                <div className="feed-body">
                  <div className="check-top">
                    <span className="check-title">
                      {l.eventName === "AgentPaid" ? (
                        <>
                          Paid <Link href={`/pay/${l.args.invoiceId}`}>pay link #{l.args.invoiceId.toString()}</Link>: {fmt(l.args.amount)} tUSD8 to{" "}
                          {short(l.args.payee)}
                        </>
                      ) : l.eventName === "AgentRated" ? (
                        <>
                          Rated {l.args.score}/100 by {short(l.args.payee)} for <Link href={`/pay/${l.args.invoiceId}`}>pay link #{l.args.invoiceId.toString()}</Link>
                        </>
                      ) : l.eventName === "MandateOpened" ? (
                        <>
                          <Link href="/budget">Budget #{l.args.mandateId.toString()}</Link> opened by {short(l.args.owner)}
                        </>
                      ) : null}
                    </span>
                    <span className="fine">
                      {timeAgo(times.get(l.blockNumber))}{" "}
                      {net.hasExplorer && (
                        <a href={txUrl(l.transactionHash)} target="_blank" rel="noreferrer">
                          tx {short(l.transactionHash)}
                        </a>
                      )}
                    </span>
                  </div>
                </div>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
