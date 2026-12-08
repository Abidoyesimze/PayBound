"use client";

import { erc20Abi, txUrl } from "@aevum-kit/aevum";
import { payBoundAbi } from "@paybound/core";
import Link from "next/link";
import { useState } from "react";
import { isAddress, parseUnits, type Address, type Hash } from "viem";
import { useAccount, useConfig, useReadContract, useReadContracts } from "wagmi";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";
import { fmt, short } from "@/lib/paybound";

interface MandateView {
  id: bigint;
  owner: Address;
  validUntil: bigint;
  active: boolean;
  payeeAllowlist: boolean;
  maxBoostBps: number;
  agentId: bigint;
  balance: bigint;
  perPaymentCap: bigint;
  dailyCap: bigint;
  effective?: readonly [bigint, bigint];
  daily?: readonly [bigint, bigint];
  multiplierBps?: bigint;
  trust?: readonly [number, number];
}

export default function BudgetPage() {
  const { net } = useNetwork();
  const payBound = net.deployment?.payBound;
  const { address } = useAccount();
  const [showAll, setShowAll] = useState(false);

  const count = useReadContract({
    address: payBound,
    abi: payBoundAbi,
    functionName: "mandateCount",
    chainId: net.chain.id,
    query: { enabled: Boolean(payBound), refetchInterval: 10_000 },
  });
  const ids = Array.from({ length: Number(count.data ?? 0n) }, (_, i) => BigInt(i + 1));
  const pb = { address: payBound!, abi: payBoundAbi, chainId: net.chain.id } as const;

  const base = useReadContracts({
    contracts: ids.map((id) => ({ ...pb, functionName: "mandates", args: [id] }) as const),
    query: { enabled: ids.length > 0, refetchInterval: 6_000 },
  });
  const derived = useReadContracts({
    contracts: ids.flatMap((id) => [
      { ...pb, functionName: "effectiveLimits", args: [id] } as const,
      { ...pb, functionName: "dailyRemaining", args: [id] } as const,
      { ...pb, functionName: "trustMultiplierBps", args: [id] } as const,
    ]),
    query: { enabled: ids.length > 0, refetchInterval: 6_000 },
  });

  const mandates: MandateView[] = ids.flatMap((id, i) => {
    const r = base.data?.[i];
    if (r?.status !== "success") return [];
    const [owner, , validUntil, active, payeeAllowlist, maxBoostBps, agentId, balance, perPaymentCap, dailyCap] = r.result;
    const d = derived.data;
    return [
      {
        id,
        owner,
        validUntil,
        active,
        payeeAllowlist,
        maxBoostBps,
        agentId,
        balance,
        perPaymentCap,
        dailyCap,
        effective: d?.[i * 3]?.status === "success" ? (d[i * 3].result as readonly [bigint, bigint]) : undefined,
        daily: d?.[i * 3 + 1]?.status === "success" ? (d[i * 3 + 1].result as readonly [bigint, bigint]) : undefined,
        multiplierBps: d?.[i * 3 + 2]?.status === "success" ? (d[i * 3 + 2].result as bigint) : undefined,
      },
    ];
  });

  const agentIds = [...new Set(mandates.map((m) => m.agentId))];
  const trust = useReadContracts({
    contracts: agentIds.map((a) => ({ ...pb, functionName: "trust", args: [a] }) as const),
    query: { enabled: agentIds.length > 0, refetchInterval: 6_000 },
  });
  const trustOf = new Map(agentIds.map((a, i) => [a, trust.data?.[i]?.status === "success" ? (trust.data[i].result as readonly [number, number]) : undefined]));

  const mine = mandates.filter((m) => address && m.owner.toLowerCase() === address.toLowerCase());
  const shown = showAll || mine.length === 0 ? mandates : mine;
  const refetch = () => {
    base.refetch();
    derived.refetch();
    trust.refetch();
  };

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">For agent owners</p>
          <h1>Agent budgets</h1>
          <p className="lede">
            A budget (mandate) is tUSD8 you lock in PayBound for one ERC-8004 agent. The contract checks every payment the agent makes against these
            limits. Ratings from vendors scale the limits, up to the ceiling you set.
          </p>
        </div>
        {mine.length > 0 && mine.length !== mandates.length && (
          <button type="button" className="btn secondary small" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Show only mine" : "Show all budgets"}
          </button>
        )}
      </div>

      {!payBound ? (
        <div className="card empty">PayBound isn&apos;t deployed on {net.label}.</div>
      ) : count.isLoading || base.isLoading ? (
        <div className="card empty">Reading budgets…</div>
      ) : shown.length === 0 ? (
        <div className="card empty">
          No budgets yet. Open one from the agent package: <code>pnpm --filter agent setup-demo</code>.
        </div>
      ) : (
        <div className="stack">
          {address && mine.length === 0 && (
            <p className="fine">You don&apos;t own a budget, so these are read-only. Connect the owner wallet to manage one.</p>
          )}
          {shown.map((m) => (
            <MandateCard
              key={m.id.toString()}
              m={m}
              trust={trustOf.get(m.agentId)}
              isOwner={Boolean(address && m.owner.toLowerCase() === address.toLowerCase())}
              onChange={refetch}
            />
          ))}
        </div>
      )}
    </main>
  );
}

function MandateCard({ m, trust, isOwner, onChange }: { m: MandateView; trust?: readonly [number, number]; isOwner: boolean; onChange: () => void }) {
  const { net } = useNetwork();
  const payBound = net.deployment!.payBound;
  const token = net.deployment!.tUSD8;
  const config = useConfig();
  const { address, chainId } = useAccount();
  const onChain = chainId === net.chain.id;
  const [amount, setAmount] = useState("1");
  const [payee, setPayee] = useState("");
  const [busy, setBusy] = useState<string | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string; tx?: Hash } | null>(null);

  const expired = m.validUntil !== 0n && Date.now() / 1000 > Number(m.validUntil);
  const [ratings, scoreX100] = trust ?? [0, 0];
  const multiplier = m.multiplierBps !== undefined ? Number(m.multiplierBps) / 100 : undefined;
  const [spent, remaining] = m.daily ?? [0n, 0n];
  const dailyLimit = m.effective?.[1] ?? m.dailyCap;
  const usedPct = dailyLimit > 0n ? Math.min(100, Number((spent * 10_000n) / dailyLimit) / 100) : 0;
  const amountOk = /^\d+(\.\d{1,6})?$/.test(amount) && Number(amount) > 0;

  const status = !m.active ? (
    <span className="status-pill idle">Paused</span>
  ) : expired ? (
    <span className="status-pill bad">Expired</span>
  ) : multiplier === 0 ? (
    <span className="status-pill bad">Frozen by ratings</span>
  ) : (
    <span className="status-pill good">Active</span>
  );

  async function run(label: string, fn: () => Promise<Hash>) {
    setBusy(label);
    setResult(null);
    try {
      const tx = await fn();
      const receipt = await waitForTransactionReceipt(config, { hash: tx, chainId: net.chain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted.");
      setResult({ ok: true, text: `${label}: done.`, tx });
      onChange();
    } catch (e) {
      setResult({ ok: false, text: explain(e) });
    } finally {
      setBusy(null);
    }
  }

  async function write(functionName: "setActive" | "withdrawMandate" | "setPayee" | "fundMandate" | "setValidUntil", args: readonly unknown[]) {
    const { request } = await simulateContract(config, {
      account: address,
      address: payBound,
      abi: payBoundAbi,
      functionName,
      args: args as never,
      chainId: net.chain.id,
    });
    return writeContract(config, request);
  }

  async function fund() {
    const value = parseUnits(amount, 6);
    const allowance = await readContract(config, { address: token, abi: erc20Abi, functionName: "allowance", args: [address!, payBound], chainId: net.chain.id });
    if (allowance < value) {
      const h = await writeContract(config, { address: token, abi: erc20Abi, functionName: "approve", args: [payBound, value], chainId: net.chain.id });
      await waitForTransactionReceipt(config, { hash: h, chainId: net.chain.id });
    }
    return write("fundMandate", [m.id, value]);
  }

  const disabled = !onChain || busy !== null;

  return (
    <section className="card stack" aria-label={`Budget ${m.id}`}>
      <div className="page-head" style={{ marginBottom: 0 }}>
        <div>
          <h2 style={{ marginBottom: 4 }}>
            Budget #{m.id.toString()} · <Link href={`/agents/${m.agentId}`}>agent #{m.agentId.toString()}</Link>
          </h2>
          <p className="fine" style={{ margin: 0 }}>
            Owner {short(m.owner)}
            {isOwner ? " (you)" : ""}
          </p>
        </div>
        {status}
      </div>

      <div className="grid-4">
        <Figure label="Balance" value={`${fmt(m.balance)} tUSD8`} />
        <Figure label="Per payment now" value={m.effective ? `${fmt(m.effective[0])}` : "—"} hint={`base ${fmt(m.perPaymentCap)}`} />
        <Figure label="Per day now" value={m.effective ? `${fmt(m.effective[1])}` : "—"} hint={`base ${fmt(m.dailyCap)}`} />
        <Figure
          label="Trust"
          value={ratings > 0 ? `${(scoreX100 / 100).toFixed(0)}/100` : "unrated"}
          hint={`${ratings} rating${ratings === 1 ? "" : "s"} · limits ×${multiplier ?? "—"}`}
        />
      </div>

      <div className="meter">
        <div className="meter-top">
          <span>Spent today: {fmt(spent)} tUSD8</span>
          <span>{fmt(remaining)} left</span>
        </div>
        <div className="meter-bar">
          <span style={{ width: `${usedPct}%` }} />
        </div>
      </div>

      <dl className="kv">
        <dt>Payees</dt>
        <dd>{m.payeeAllowlist ? "Approved payees only" : "Any payee"}</dd>
        <dt>Boost ceiling</dt>
        <dd>
          ×{m.maxBoostBps / 10_000} {m.payeeAllowlist ? "for trusted agents (score 80+, 3+ ratings)" : "(needs the payee allowlist on)"}
        </dd>
        <dt>Valid until</dt>
        <dd>{m.validUntil === 0n ? "No expiry" : new Date(Number(m.validUntil) * 1000).toLocaleString()}</dd>
      </dl>

      {isOwner && (
        <div className="stack" style={{ gap: 12, borderTop: "1px solid var(--line)", paddingTop: 16 }}>
          <div className="mandate-actions">
            <button type="button" className={`btn small ${m.active ? "warn" : ""}`} disabled={disabled} onClick={() => run(m.active ? "Pause" : "Resume", () => write("setActive", [m.id, !m.active]))}>
              {busy === "Pause" || busy === "Resume" ? "Check your wallet…" : m.active ? "Pause agent (kill switch)" : "Resume agent"}
            </button>
            {expired && (
              <button
                type="button"
                className="btn small secondary"
                disabled={disabled}
                onClick={() => run("Extend", () => write("setValidUntil", [m.id, BigInt(Math.floor(Date.now() / 1000) + 14 * 86_400)]))}
              >
                Extend 14 days
              </button>
            )}
          </div>
          <div className="mandate-actions">
            <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Amount in tUSD8" />
            <button type="button" className="btn small secondary" disabled={disabled || !amountOk} onClick={() => run("Fund", fund)}>
              {busy === "Fund" ? "Check your wallet…" : "Add tUSD8"}
            </button>
            <button
              type="button"
              className="btn small secondary"
              disabled={disabled || !amountOk || parseUnits(amountOk ? amount : "0", 6) > m.balance}
              onClick={() => run("Withdraw", () => write("withdrawMandate", [m.id, parseUnits(amount, 6)]))}
            >
              {busy === "Withdraw" ? "Check your wallet…" : "Withdraw"}
            </button>
          </div>
          {m.payeeAllowlist && (
            <div className="mandate-actions">
              <input className="field" value={payee} onChange={(e) => setPayee(e.target.value.trim())} placeholder="Vendor wallet 0x…" aria-label="Payee address" />
              <button type="button" className="btn small secondary" disabled={disabled || !isAddress(payee)} onClick={() => run("Approve payee", () => write("setPayee", [m.id, payee, true]))}>
                Approve payee
              </button>
              <button type="button" className="btn small ghost" disabled={disabled || !isAddress(payee)} onClick={() => run("Remove payee", () => write("setPayee", [m.id, payee, false]))}>
                Remove
              </button>
            </div>
          )}
          {result && (
            <div className={`notice ${result.ok ? "good" : "bad"}`} role={result.ok ? "status" : "alert"}>
              <span>
                {result.text}{" "}
                {result.tx && net.hasExplorer && (
                  <a href={txUrl(result.tx)} target="_blank" rel="noreferrer">
                    View transaction
                  </a>
                )}
              </span>
            </div>
          )}
          {!onChain && <p className="fine">Connect the owner wallet on {net.label} to manage this budget.</p>}
        </div>
      )}
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="stat" style={{ padding: 0 }}>
      <span className="fine">{label}</span>
      <span style={{ fontSize: 20, fontWeight: 600 }}>{value}</span>
      {hint && <span className="fine">{hint}</span>}
    </div>
  );
}
