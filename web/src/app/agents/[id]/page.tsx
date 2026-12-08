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
        <p className="muted">PayBound isn&apos;t deployed on {net.label}.</p>
      </main>
    );
  }

  const [ownerR, uriR, walletR, trustR, summaryR] = reads.data ?? [];
  if (reads.isLoading) {
    return (
      <main className="shell">
        <p className="muted">Loading agent #{params.id}…</p>
      </main>
    );
  }
  if (ownerR?.status !== "success") {
    return (
      <main className="shell">
        <div className="page-head">
          <div>
            <h1>Agent #{params.id} isn&apos;t registered</h1>
            <p>No ERC-8004 identity with this number exists in PayBound&apos;s Identity Registry.</p>
          </div>
        </div>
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
      <a className="addr" href={addressUrl(addr)} target="_blank" rel="noreferrer">
        {short(addr, 8, 6)}
      </a>
    ) : (
      <span className="addr">{short(addr, 8, 6)}</span>
    );
  const zero = "0x0000000000000000000000000000000000000000";

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="crumb">ERC-8004 agent #{params.id}</p>
          <h1>{name}</h1>
          {description && <p>{description}</p>}
        </div>
      </div>

      <div className="metrics">
        <div className="metric">
          <span className="metric-label">Trust score</span>
          <span className="metric-value">{ratings > 0 ? (scoreX100 / 100).toFixed(0) : "–"}</span>
          <span className="metric-hint">out of 100</span>
        </div>
        <div className="metric">
          <span className="metric-label">Ratings</span>
          <span className="metric-value">{ratings}</span>
          <span className="metric-hint">from vendors it paid</span>
        </div>
        <div className="metric">
          <span className="metric-label">Invoices paid</span>
          <span className="metric-value">{paid.length}</span>
        </div>
        <div className="metric">
          <span className="metric-label">Volume</span>
          <span className="metric-value">{fmt(volume)}</span>
          <span className="metric-hint">tUSD8</span>
        </div>
      </div>

      <div className="split">
        <section className="card stack">
          <h2>Identity</h2>
          <dl className="kv">
            <dt>Owner</dt>
            <dd>{link(owner)}</dd>
            <dt>Agent wallet</dt>
            <dd>{wallet && wallet !== zero ? link(wallet) : <span className="faint">Not set</span>}</dd>
            <dt>Registry</dt>
            <dd>{link(d.identityRegistry)}</dd>
            <dt>Reputation</dt>
            <dd>{reputation !== undefined ? `${reputation.toFixed(1)} avg · ${summary![0]} feedback` : <span className="faint">No feedback yet</span>}</dd>
          </dl>
          {registration && (
            <details className="disclosure">
              <summary>Registration file</summary>
              <pre className="doc">{JSON.stringify(registration, null, 2)}</pre>
            </details>
          )}
        </section>
        <section className="card stack">
          <h2>How its limits work</h2>
          <p className="muted">
            PayBound only accepts payments sent from the agent wallet above, and stops paying if the identity changes owner. After three ratings,
            a trust score of 80+ raises its limits to the owner&apos;s ceiling, below 50 halves them, and below 25 freezes it.
          </p>
        </section>
      </div>

      <section className="card flush" aria-label="History">
        <div className="card-head">
          <h2>History</h2>
        </div>
        {activity.isLoading ? (
          <div className="empty">Loading history…</div>
        ) : history.length === 0 ? (
          <div className="empty">No activity yet.</div>
        ) : (
          <ul className="rows">
            {history.map((l) => (
              <li key={`${l.transactionHash}:${l.logIndex}`}>
                {l.eventName === "AgentPaid" ? (
                  <span className="badge good">Paid</span>
                ) : l.eventName === "AgentRated" ? (
                  <span className={`badge ${l.args.score >= 50 ? "" : "warn"}`}>Rated</span>
                ) : (
                  <span className="badge">Budget</span>
                )}
                <span className="what">
                  {l.eventName === "AgentPaid" ? (
                    <>
                      Paid <Link href={`/pay/${l.args.invoiceId}`}>pay link #{l.args.invoiceId.toString()}</Link> to{" "}
                      <span className="addr">{short(l.args.payee)}</span>
                      <span className="amt"> · {fmt(l.args.amount)} tUSD8</span>
                    </>
                  ) : l.eventName === "AgentRated" ? (
                    <>
                      {l.args.score}/100 from <span className="addr">{short(l.args.payee)}</span> for{" "}
                      <Link href={`/pay/${l.args.invoiceId}`}>pay link #{l.args.invoiceId.toString()}</Link>
                    </>
                  ) : l.eventName === "MandateOpened" ? (
                    <>
                      <Link href="/budget">Budget #{l.args.mandateId.toString()}</Link> opened by <span className="addr">{short(l.args.owner)}</span>
                    </>
                  ) : null}
                </span>
                <span className="when">
                  {net.hasExplorer ? (
                    <a href={txUrl(l.transactionHash)} target="_blank" rel="noreferrer" title="View transaction">
                      {timeAgo(times.get(l.blockNumber))} ↗
                    </a>
                  ) : (
                    timeAgo(times.get(l.blockNumber))
                  )}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}
