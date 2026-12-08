"use client";

import { txUrl } from "@aevum-kit/aevum";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { CheckIcon, CrossIcon } from "@/components/Icons";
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
  // A person's payment emits InvoicePaid; an agent's emits InvoicePaid and AgentPaid in the same tx. Show the agent one.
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

  const stats = {
    links: logs.filter((l) => l.eventName === "InvoiceCreated").length,
    agentPaid: logs.filter((l) => l.eventName === "AgentPaid"),
    volume: logs.filter((l) => l.eventName === "InvoicePaid").reduce((s, l) => s + (l.eventName === "InvoicePaid" ? l.args.amount : 0n), 0n),
    refused: (decisions.data ?? []).filter((d) => d.outcome === "declined").length,
  };

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">PayBound · tUSD8 on QDay Aevum</p>
          <h1>Let AI agents pay invoices, without letting them overspend.</h1>
          <p className="lede">
            Vendors send pay links. A Claude agent reads each invoice and pays it from a budget its owner funded, but the PayBound
            contract sets the limits, not the agent. Payees rate the agent after it pays them, and the rating raises or lowers its limits through ERC-8004.
          </p>
        </div>
        <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
          <Link className="btn" href="/pay/new">
            Create a pay link
          </Link>
          <Link className="btn secondary" href="/budget">
            Agent budgets
          </Link>
        </div>
      </div>

      <div className="grid-3">
        {[
          { title: "1 · Claude checks", body: "The agent treats every invoice as untrusted. It matches the document to the hash on chain and dry-runs the budget before it pays." },
          { title: "2 · The host re-checks", body: "The code holding the agent's key signs only if the document matches and the contract would accept. The model never holds the key." },
          { title: "3 · The contract enforces", body: "Per-payment and daily caps, approved payees, expiry and a kill switch. A tricked agent's transaction simply reverts." },
        ].map((c) => (
          <section key={c.title} className="card">
            <h2>{c.title}</h2>
            <p className="sub" style={{ marginBottom: 0 }}>
              {c.body}
            </p>
          </section>
        ))}
      </div>

      <div className="grid-4">
        <Stat label="Pay links" value={String(stats.links)} />
        <Stat label="tUSD8 paid" value={fmt(stats.volume)} />
        <Stat label="Paid by the agent" value={String(stats.agentPaid.length)} />
        <Stat label="Refused by the agent" value={String(stats.refused)} />
      </div>

      <section className="card flush" aria-label="Live activity">
        <div className="feed-head">
          <h2>Live activity</h2>
          <span className="pill">
            <span className={`dot ${activity.isError ? "bad" : ""}`} />
            {activity.data ? `${net.chain.name} · block ${activity.data.head.toLocaleString("en-US")}` : "Connecting…"}
          </span>
        </div>
        {!net.deployment ? (
          <div className="empty">PayBound isn&apos;t deployed on {net.label}.</div>
        ) : activity.isLoading ? (
          <div className="empty">Reading PayBound events since deployment…</div>
        ) : feed.length === 0 ? (
          <div className="empty">No activity yet.</div>
        ) : (
          <ul className="feed">
            {feed.slice(0, 40).map((item) => (
              <FeedRow key={item.key} item={item} hasExplorer={net.hasExplorer} />
            ))}
          </ul>
        )}
      </section>
    </main>
  );
}

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <div className="card stat">
      <span className="stat-num">{value}</span>
      <span className="fine">{label}</span>
    </div>
  );
}

function FeedRow({ item, hasExplorer }: { item: FeedItem; hasExplorer: boolean }) {
  if (item.kind === "declined") {
    const d = item.decision;
    return (
      <li className="feed-row">
        <span className="chip bad">
          <CrossIcon />
        </span>
        <div className="feed-body">
          <div className="check-top">
            <span className="check-title">
              Agent refused to pay {d.invoiceId ? <Link href={`/pay/${d.invoiceId}`}>pay link #{d.invoiceId}</Link> : "an invoice"}
            </span>
            <span className="fine">{timeAgo(item.time)}</span>
          </div>
          <p className="feed-reason">“{d.reason}”</p>
          <p className="fine">No transaction was sent.{d.document ? ` Invoice: ${d.document}` : ""}</p>
        </div>
      </li>
    );
  }

  const { log, decision } = item;
  const link = hasExplorer ? (
    <a href={txUrl(log.transactionHash)} target="_blank" rel="noreferrer" className="fine">
      tx {short(log.transactionHash)}
    </a>
  ) : null;
  let chip: "ok" | "idle" | "warn" = "idle";
  let title: React.ReactNode = null;
  let detail: React.ReactNode = null;

  switch (log.eventName) {
    case "AgentPaid":
      chip = "ok";
      title = (
        <>
          <Link href={`/agents/${log.args.agentId}`}>Agent #{log.args.agentId.toString()}</Link> paid{" "}
          <Link href={`/pay/${log.args.invoiceId}`}>pay link #{log.args.invoiceId.toString()}</Link>: {fmt(log.args.amount)} tUSD8
        </>
      );
      detail = decision ? <p className="feed-reason">“{decision.reason}”</p> : <p className="fine">Reason hash {short(log.args.reasonHash, 10, 6)}</p>;
      break;
    case "InvoicePaid":
      chip = "ok";
      title = (
        <>
          {short(log.args.payer)} paid <Link href={`/pay/${log.args.invoiceId}`}>pay link #{log.args.invoiceId.toString()}</Link>:{" "}
          {fmt(log.args.amount)} tUSD8
        </>
      );
      break;
    case "InvoiceCreated":
      title = (
        <>
          {short(log.args.payee)} created <Link href={`/pay/${log.args.invoiceId}`}>pay link #{log.args.invoiceId.toString()}</Link> for{" "}
          {fmt(log.args.amount)} tUSD8
        </>
      );
      break;
    case "AgentRated":
      chip = log.args.score >= 50 ? "ok" : "warn";
      title = (
        <>
          Vendor rated <Link href={`/agents/${log.args.agentId}`}>agent #{log.args.agentId.toString()}</Link> {log.args.score}/100
        </>
      );
      detail = <p className="fine">Trust score now {(log.args.newScoreX100 / 100).toFixed(0)}. Published to the ERC-8004 Reputation Registry.</p>;
      break;
    case "MandateOpened":
      title = (
        <>
          {short(log.args.owner)} funded budget #{log.args.mandateId.toString()} for{" "}
          <Link href={`/agents/${log.args.agentId}`}>agent #{log.args.agentId.toString()}</Link>: {fmt(log.args.perPaymentCap)} per payment,{" "}
          {fmt(log.args.dailyCap)} a day
        </>
      );
      break;
  }

  return (
    <li className="feed-row">
      <span className={`chip ${chip}`}>{chip === "idle" ? <span className="dot" style={{ background: "var(--text-faint)" }} /> : <CheckIcon />}</span>
      <div className="feed-body">
        <div className="check-top">
          <span className="check-title">{title}</span>
          <span className="fine">
            {timeAgo(item.time)} {link}
          </span>
        </div>
        {detail}
      </div>
    </li>
  );
}
