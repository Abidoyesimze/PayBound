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
          <h1>Budgets</h1>
          <p>tUSD8 you lock in PayBound for one agent. The contract checks every payment against these limits; vendor ratings scale them.</p>
        </div>
        {mine.length > 0 && mine.length !== mandates.length && (
          <button type="button" className="btn secondary" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Only mine" : "All budgets"}
          </button>
        )}
      </div>

      {!payBound ? (
        <div className="card empty">PayBound isn&apos;t deployed on {net.label}.</div>
      ) : count.isLoading || base.isLoading ? (
        <div className="card empty">Loading budgets…</div>
      ) : shown.length === 0 ? (
        <div className="card empty">
          No budgets yet. Open one with <code>pnpm --filter agent setup-demo</code>.
        </div>
      ) : (
        <div className="stack">
          {address && mine.length === 0 && <p className="fine">You don&apos;t own any of these budgets. Connect the owner&apos;s wallet to manage one.</p>}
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
  const multiplier = m.multiplierBps !== undefined ? Number(m.multiplierBps) / 10_000 : undefined;
  const [spent, remaining] = m.daily ?? [0n, 0n];
  const dailyLimit = m.effective?.[1] ?? m.dailyCap;
  const usedPct = dailyLimit > 0n ? Math.min(100, Number((spent * 10_000n) / dailyLimit) / 100) : 0;
  const amountOk = /^\d+(\.\d{1,6})?$/.test(amount) && Number(amount) > 0;

  const status = !m.active ? (
    <span className="badge">Paused</span>
  ) : expired ? (
    <span className="badge bad">Expired</span>
  ) : multiplier === 0 ? (
    <span className="badge bad">Frozen by ratings</span>
  ) : (
    <span className="badge good">Active</span>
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
  const label = (l: string, idle: string) => (busy === l ? "Confirm in wallet…" : idle);

  return (
    <section className="card flush" aria-label={`Budget ${m.id}`}>
      <div className="card-head">
        <div className="hstack" style={{ gap: 10 }}>
          <h2>Budget #{m.id.toString()}</h2>
          {status}
        </div>
        <span className="fine">
          <Link href={`/agents/${m.agentId}`}>Agent #{m.agentId.toString()}</Link> · owner <span className="addr">{short(m.owner)}</span>
          {isOwner ? " (you)" : ""}
        </span>
      </div>

      <div className="metrics inset" style={{ borderTop: 0 }}>
        <Figure label="Balance" value={fmt(m.balance)} hint="tUSD8" />
        <Figure label="Per payment" value={m.effective ? fmt(m.effective[0]) : "–"} hint={`Base ${fmt(m.perPaymentCap)}`} />
        <Figure label="Per day" value={m.effective ? fmt(m.effective[1]) : "–"} hint={`Base ${fmt(m.dailyCap)}`} />
        <Figure
          label="Trust"
          value={ratings > 0 ? `${(scoreX100 / 100).toFixed(0)}` : "–"}
          hint={`${ratings} rating${ratings === 1 ? "" : "s"} · ×${multiplier ?? "–"} limits`}
        />
      </div>

      <div className="card-section stack" style={{ gap: 14 }}>
        <div>
          <div className="meter-top">
            <span>Spent today {fmt(spent)} tUSD8</span>
            <span>{fmt(remaining)} left</span>
          </div>
          <div className="meter-bar">
            <span style={{ width: `${usedPct}%` }} />
          </div>
        </div>
        <div className="facts">
          <span>{m.payeeAllowlist ? "Approved payees only" : "Any payee"}</span>
          <span>{m.payeeAllowlist ? `Trusted agents up to ×${m.maxBoostBps / 10_000}` : "No trust boost"}</span>
          <span>{m.validUntil === 0n ? "No expiry" : `${expired ? "Expired" : "Expires"} ${new Date(Number(m.validUntil) * 1000).toLocaleDateString()}`}</span>
        </div>
      </div>

      {isOwner && (
        <details className="card-section disclosure">
          <summary>Manage</summary>
          <div className="manage">
            <span>Agent</span>
            <div className="controls">
              <button
                type="button"
                className={`btn ${m.active ? "danger" : ""}`}
                disabled={disabled}
                onClick={() => run(m.active ? "Pause" : "Resume", () => write("setActive", [m.id, !m.active]))}
              >
                {m.active ? label("Pause", "Pause agent") : label("Resume", "Resume agent")}
              </button>
              {expired && (
                <button
                  type="button"
                  className="btn secondary"
                  disabled={disabled}
                  onClick={() => run("Extend", () => write("setValidUntil", [m.id, BigInt(Math.floor(Date.now() / 1000) + 14 * 86_400)]))}
                >
                  {label("Extend", "Extend 14 days")}
                </button>
              )}
            </div>

            <span>Funds</span>
            <div className="controls">
              <div className="input-affix" style={{ flex: "1 1 180px" }}>
                <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} aria-label="Amount in tUSD8" style={{ paddingRight: 60 }} />
                <span>tUSD8</span>
              </div>
              <button type="button" className="btn secondary" disabled={disabled || !amountOk} onClick={() => run("Fund", fund)}>
                {label("Fund", "Add")}
              </button>
              <button
                type="button"
                className="btn secondary"
                disabled={disabled || !amountOk || parseUnits(amountOk ? amount : "0", 6) > m.balance}
                onClick={() => run("Withdraw", () => write("withdrawMandate", [m.id, parseUnits(amount, 6)]))}
              >
                {label("Withdraw", "Withdraw")}
              </button>
            </div>

            {m.payeeAllowlist && (
              <>
                <span>Payees</span>
                <div className="controls">
                  <input className="field mono" value={payee} onChange={(e) => setPayee(e.target.value.trim())} placeholder="0x… vendor wallet" aria-label="Payee address" />
                  <button type="button" className="btn secondary" disabled={disabled || !isAddress(payee)} onClick={() => run("Approve payee", () => write("setPayee", [m.id, payee, true]))}>
                    {label("Approve payee", "Approve")}
                  </button>
                  <button type="button" className="btn secondary" disabled={disabled || !isAddress(payee)} onClick={() => run("Remove payee", () => write("setPayee", [m.id, payee, false]))}>
                    {label("Remove payee", "Remove")}
                  </button>
                </div>
              </>
            )}
          </div>
          {result && (
            <div className={`notice ${result.ok ? "good" : "bad"}`} role={result.ok ? "status" : "alert"} style={{ marginTop: 14 }}>
              <span>
                {result.text}{" "}
                {result.tx && net.hasExplorer && (
                  <a href={txUrl(result.tx)} target="_blank" rel="noreferrer">
                    View transaction ↗
                  </a>
                )}
              </span>
            </div>
          )}
          {!onChain && <p className="fine" style={{ marginTop: 12 }}>Connect the owner&apos;s wallet on {net.label} to make changes.</p>}
        </details>
      )}
    </section>
  );
}

function Figure({ label, value, hint }: { label: string; value: string; hint?: string }) {
  return (
    <div className="metric">
      <span className="metric-label">{label}</span>
      <span className="metric-value">{value}</span>
      {hint && <span className="metric-hint">{hint}</span>}
    </div>
  );
}
