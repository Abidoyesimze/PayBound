"use client";

import { txUrl } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import type { ReactNode } from "react";
import { useNetwork } from "@/lib/network";
import { fmt, short, timeAgo, usePayBoundActivity, type PayBoundLog } from "@/lib/paybound";

interface Decision {
  at: string;
  outcome: "paid" | "declined";
  invoiceId: number;
  reason: string;
  txHash: string | null;
  document: string | null;
}

type FeedItem =
  | { kind: "chain"; key: string; time: number; log: PayBoundLog; decision?: Decision }
  | { kind: "declined"; key: string; time: number; decision: Decision };

export default function OverviewPage() {
  const { net } = useNetwork();
  const activity = usePayBoundActivity();
  const decisions = useQuery({
    queryKey: ["decisions"],
    refetchInterval: 6_000,
    queryFn: async () => ((await (await fetch("/api/decisions")).json()) as { decisions: Decision[] }).decisions,
  });

  const logs = activity.data?.logs ?? [];
  const times = activity.data?.times ?? new Map<bigint, number>();
  const byInvoice = new Map((decisions.data ?? []).filter((d) => d.outcome === "paid").map((d) => [d.invoiceId, d]));
  // An agent payment emits InvoicePaid and AgentPaid in the same transaction; show it once, as the agent's.
  const agentTxs = new Set(logs.filter((l) => l.eventName === "AgentPaid").map((l) => l.transactionHash));

  const feed: FeedItem[] = [
    ...logs
      .filter((l) => !(l.eventName === "InvoicePaid" && agentTxs.has(l.transactionHash)))
      .map((log) => ({
        kind: "chain" as const,
        key: `${log.transactionHash}:${log.logIndex}`,
        time: times.get(log.blockNumber) ?? 0,
        log,
        decision: log.eventName === "AgentPaid" ? byInvoice.get(Number(log.args.invoiceId)) : undefined,
      })),
    ...(decisions.data ?? [])
      .filter((d) => d.outcome === "declined")
      .map((d) => ({ kind: "declined" as const, key: `declined:${d.at}`, time: Math.floor(Date.parse(d.at) / 1000), decision: d })),
  ].sort((a, b) => b.time - a.time);

  const volume = logs.reduce((s, l) => s + (l.eventName === "InvoicePaid" ? l.args.amount : 0n), 0n);
  const stats = [
    { label: "Volume", value: `${fmt(volume)}`, hint: "tUSD8 settled" },
    { label: "Pay links", value: String(logs.filter((l) => l.eventName === "InvoiceCreated").length) },
    { label: "Paid by agent", value: String(agentTxs.size) },
    { label: "Declined by agent", value: String((decisions.data ?? []).filter((d) => d.outcome === "declined").length) },
  ];

  return (
    <main className="shell">
      <div className="page-head hero">
        <div>
          <h1>Invoices your AI agent can pay, within limits you set on chain.</h1>
          <p>Vendors send pay links. A Claude agent pays them from a budget you fund, and the contract refuses anything over its limits.</p>
        </div>
        <div className="hstack">
          <Link className="btn secondary" href="/budget">
            View budgets
          </Link>
          <Link className="btn" href="/pay/new">
            New pay link
          </Link>
        </div>
      </div>

      <div className="metrics">
        {stats.map((s) => (
          <div className="metric" key={s.label}>
            <span className="metric-label">{s.label}</span>
            <span className="metric-value">{activity.data ? s.value : "–"}</span>
            {s.hint && <span className="metric-hint">{s.hint}</span>}
          </div>
        ))}
      </div>

      <section className="card flush" aria-label="Activity">
        <div className="card-head">
          <h2>Activity</h2>
          <span className={`live ${activity.isError ? "bad" : ""}`}>
            {activity.data ? `Block ${activity.data.head.toLocaleString("en-US")}` : "Connecting"}
          </span>
        </div>
        {!net.deployment ? (
          <div className="empty">PayBound isn&apos;t deployed on {net.label}.</div>
        ) : activity.isLoading ? (
          <div className="empty">Loading activity…</div>
        ) : feed.length === 0 ? (
          <div className="empty">No activity yet.</div>
        ) : (
          <ul className="rows">
            {feed.slice(0, 30).map((item) => (
              <Row key={item.key} item={item} hasExplorer={net.hasExplorer} />
            ))}
          </ul>
        )}
      </section>

      <section className="how" aria-label="How it works">
        <div>
          <span className="n">01</span>
          <h3>The agent checks</h3>
          <p>Claude treats every invoice as untrusted. It matches the document to its hash on chain and dry-runs the budget before paying.</p>
        </div>
        <div>
          <span className="n">02</span>
          <h3>The host re-checks</h3>
          <p>The process that holds the agent&apos;s key signs only if the document matches and the contract would accept the payment.</p>
        </div>
        <div>
          <span className="n">03</span>
          <h3>The contract enforces</h3>
          <p>Per-payment and daily caps, approved payees, expiry and a kill switch. Vendor ratings move the limits through ERC-8004.</p>
        </div>
      </section>
    </main>
  );
}

function Row({ item, hasExplorer }: { item: FeedItem; hasExplorer: boolean }) {
  const payLink = (id: bigint | number) => <Link href={`/pay/${id}`}>pay link #{id.toString()}</Link>;

  if (item.kind === "declined") {
    const d = item.decision;
    return (
      <li>
        <span className="badge bad">Declined</span>
        <span className="what">Agent declined {d.invoiceId ? payLink(d.invoiceId) : "an invoice"}</span>
        <span className="when">{timeAgo(item.time)}</span>
        <span className="why">{d.reason}</span>
      </li>
    );
  }

  const { log, decision } = item;
  let badge: ReactNode = null;
  let what: ReactNode = null;
  let amount: bigint | undefined;
  let why: ReactNode = null;

  switch (log.eventName) {
    case "AgentPaid":
      badge = <span className="badge good">Agent paid</span>;
      what = (
        <>
          <Link href={`/agents/${log.args.agentId}`}>Agent #{log.args.agentId.toString()}</Link> paid {payLink(log.args.invoiceId)}
        </>
      );
      amount = log.args.amount;
      why = decision?.reason;
      break;
    case "InvoicePaid":
      badge = <span className="badge good">Paid</span>;
      what = (
        <>
          <span className="addr">{short(log.args.payer)}</span> paid {payLink(log.args.invoiceId)}
        </>
      );
      amount = log.args.amount;
      break;
    case "InvoiceCreated":
      badge = <span className="badge">Created</span>;
      what = (
        <>
          <span className="addr">{short(log.args.payee)}</span> created {payLink(log.args.invoiceId)}
        </>
      );
      amount = log.args.amount;
      break;
    case "AgentRated":
      badge = <span className={`badge ${log.args.score >= 50 ? "" : "warn"}`}>Rated</span>;
      what = (
        <>
          Vendor rated <Link href={`/agents/${log.args.agentId}`}>agent #{log.args.agentId.toString()}</Link> {log.args.score}/100 · trust now{" "}
          {(log.args.newScoreX100 / 100).toFixed(0)}
        </>
      );
      break;
    case "MandateOpened":
      badge = <span className="badge">Budget</span>;
      what = (
        <>
          Budget #{log.args.mandateId.toString()} opened for <Link href={`/agents/${log.args.agentId}`}>agent #{log.args.agentId.toString()}</Link>{" "}
          · {fmt(log.args.perPaymentCap)} per payment, {fmt(log.args.dailyCap)} a day
        </>
      );
      break;
  }

  return (
    <li>
      {badge}
      <span className="what">
        {what}
        {amount !== undefined && <span className="amt"> · {fmt(amount)} tUSD8</span>}
      </span>
      <span className="when">
        {hasExplorer ? (
          <a href={txUrl(log.transactionHash)} target="_blank" rel="noreferrer" title="View transaction">
            {timeAgo(item.time)} ↗
          </a>
        ) : (
          timeAgo(item.time)
        )}
      </span>
      {why && <span className="why">{why}</span>}
    </li>
  );
}
