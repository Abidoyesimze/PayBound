"use client";

import { erc20Abi, txUrl } from "@aevum-kit/aevum";
import { identityRegistryAbi, payBoundAbi } from "@paybound/core";
import Link from "next/link";
import { useState } from "react";
import { isAddress, parseEventLogs, parseUnits, type Address, type Hash } from "viem";
import { useAccount, useConfig, useReadContract, useReadContracts } from "wagmi";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { agentRegistrationUri } from "@/lib/agent-auth";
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
    count.refetch();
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
        <div className="hstack">
        {mine.length > 0 && mine.length !== mandates.length && (
          <button type="button" className="btn secondary" onClick={() => setShowAll((v) => !v)}>
            {showAll ? "Only mine" : "All budgets"}
          </button>
        )}
        </div>
      </div>

      {payBound && <NewBudget agentIds={[...new Set(mine.map((m) => m.agentId))]} onCreated={refetch} />}

      {!payBound ? (
        <div className="card empty">PayBound isn&apos;t deployed on {net.label}.</div>
      ) : count.isLoading || base.isLoading ? (
        <div className="card empty">Loading budgets…</div>
      ) : shown.length === 0 ? (
        <div className="card empty">
          No budgets yet. Create one above.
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

const STEPS = ["Register your agent (ERC-8004)", "Let the PayBound agent act for it", "Allow the deposit", "Open the budget"] as const;
type StepState = "todo" | "active" | "done" | "skipped";

/**
 * Creates a budget the PayBound agent can spend from, for any wallet. Only an agent's owner can fund a budget for
 * it, so the wallet gets its own ERC-8004 agent (once), pointed at the PayBound agent wallet with that wallet's
 * signed consent. Then the usual approve + openMandate.
 */
function NewBudget({ agentIds, onCreated }: { agentIds: bigint[]; onCreated: () => void }) {
  const { net } = useNetwork();
  const d = net.deployment!;
  const config = useConfig();
  const { address, chainId } = useAccount();
  const onChain = chainId === net.chain.id;
  const [open, setOpen] = useState(false);
  const [perPayment, setPerPayment] = useState("0.5");
  const [daily, setDaily] = useState("2");
  const [days, setDays] = useState("30");
  const [deposit, setDeposit] = useState("1");
  const [onlyApproved, setOnlyApproved] = useState(false);
  const [payees, setPayees] = useState("");
  const [steps, setSteps] = useState<StepState[] | null>(null);
  const [result, setResult] = useState<{ ok: boolean; text: string; id?: bigint } | null>(null);

  const amount = (v: string) => (/^\d+(\.\d{1,6})?$/.test(v) ? parseUnits(v, 6) : undefined);
  const per = amount(perPayment);
  const day = amount(daily);
  const dep = amount(deposit);
  const dayCount = /^\d{1,3}$/.test(days) ? Number(days) : 0;
  const payeeList = payees.split(/[\s,]+/).filter(Boolean);
  const problem =
    !per || per === 0n
      ? "Set a per-payment limit above 0."
      : !day || day < per
        ? "The daily limit must be at least the per-payment limit."
        : dayCount < 1 || dayCount > 365
          ? "Choose between 1 and 365 days."
          : dep === undefined
            ? "Enter a deposit (0 is fine)."
            : onlyApproved && (payeeList.length === 0 || !payeeList.every((p) => isAddress(p)))
              ? "List at least one valid payee address."
              : null;
  const busy = steps !== null && !result;

  async function send(call: Parameters<typeof simulateContract>[1]) {
    const { request } = await simulateContract(config, { ...call, account: address, chainId: net.chain.id } as never);
    const hash = await writeContract(config, request);
    const receipt = await waitForTransactionReceipt(config, { hash, chainId: net.chain.id });
    if (receipt.status !== "success") throw new Error("The transaction reverted.");
    return receipt;
  }

  async function create() {
    const mark = (i: number, st: StepState) => setSteps((s) => (s ? s.map((v, j) => (j === i ? st : v)) : s));
    setResult(null);
    setSteps(["todo", "todo", "todo", "todo"]);
    try {
      const status = await (await fetch("/api/agent")).json();
      const agentWallet = status.agentWallet as Address | null;
      if (!agentWallet) throw new Error("The PayBound agent isn't configured on this server.");
      const id = { address: d.identityRegistry, abi: identityRegistryAbi, chainId: net.chain.id } as const;

      // 1. Reuse an agent this wallet already owns, else register one.
      mark(0, "active");
      const key = `paybound:agent:${net.chain.id}:${address!.toLowerCase()}`;
      const saved = localStorage.getItem(key);
      let agentId: bigint | undefined;
      for (const c of [...(saved && /^\d+$/.test(saved) ? [BigInt(saved)] : []), ...agentIds]) {
        const owner = await readContract(config, { ...id, functionName: "ownerOf", args: [c] }).catch(() => undefined);
        if (owner?.toLowerCase() === address!.toLowerCase()) {
          agentId = c;
          break;
        }
      }
      if (agentId === undefined) {
        const receipt = await send({ ...id, functionName: "register", args: [agentRegistrationUri(address!, d.payBound)] } as never);
        const [registered] = parseEventLogs({ abi: identityRegistryAbi, logs: receipt.logs, eventName: "Registered" });
        agentId = registered.args.agentId;
        localStorage.setItem(key, agentId.toString());
        mark(0, "done");
      } else mark(0, "skipped");

      // 2. Point the agent at the PayBound agent wallet, with that wallet's signed consent.
      mark(1, "active");
      const current = await readContract(config, { ...id, functionName: "getAgentWallet", args: [agentId] });
      if (current.toLowerCase() !== agentWallet.toLowerCase()) {
        const res = await fetch("/api/agent/consent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ agentId: agentId.toString() }) });
        const consent = await res.json();
        if (!res.ok) throw new Error(consent.error ?? "The agent didn't sign its consent.");
        await send({ ...id, functionName: "setAgentWallet", args: [agentId, consent.wallet, BigInt(consent.deadline), consent.signature] } as never);
        mark(1, "done");
      } else mark(1, "skipped");

      // 3. Allow PayBound to pull the deposit.
      mark(2, "active");
      const allowance = dep! > 0n ? await readContract(config, { address: d.tUSD8, abi: erc20Abi, functionName: "allowance", args: [address!, d.payBound], chainId: net.chain.id }) : 0n;
      if (dep! > 0n && allowance < dep!) {
        await send({ address: d.tUSD8, abi: erc20Abi, functionName: "approve", args: [d.payBound, dep!] } as never);
        mark(2, "done");
      } else mark(2, "skipped");

      // 4. Open the budget.
      mark(3, "active");
      const validUntil = BigInt(Math.floor(Date.now() / 1000) + dayCount * 86_400);
      const receipt = await send({
        address: d.payBound,
        abi: payBoundAbi,
        functionName: "openMandate",
        args: [agentId, per!, day!, onlyApproved ? 15_000 : 10_000, onlyApproved, validUntil, dep!, onlyApproved ? payeeList : []],
      } as never);
      const [opened] = parseEventLogs({ abi: payBoundAbi, logs: receipt.logs, eventName: "MandateOpened" });
      mark(3, "done");
      setResult({ ok: true, text: `Budget #${opened.args.mandateId} is open.`, id: opened.args.mandateId });
      onCreated();
    } catch (e) {
      setSteps((s) => (s ? s.map((v) => (v === "active" ? "todo" : v)) : s));
      setResult({ ok: false, text: explain(e) });
    }
  }

  if (!open) {
    return (
      <div className="card between" style={{ marginBottom: 16 }}>
        <span className="muted">Let Claude pay your invoices: lock tUSD8 with your own limits, and the agent can only spend within them.</span>
        <button type="button" className="btn" onClick={() => setOpen(true)}>
          Create a budget
        </button>
      </div>
    );
  }

  return (
    <section className="card stack" style={{ marginBottom: 16 }} aria-label="Create a budget">
      <div className="between">
        <h2>New budget</h2>
        {!busy && (
          <button type="button" className="btn secondary" onClick={() => { setOpen(false); setSteps(null); setResult(null); }}>
            Close
          </button>
        )}
      </div>
      <div className="field-row">
        <Field label="Per payment" value={perPayment} onChange={setPerPayment} suffix="tUSD8" disabled={busy} />
        <Field label="Per day" value={daily} onChange={setDaily} suffix="tUSD8" disabled={busy} />
        <Field label="Valid for" value={days} onChange={setDays} suffix="days" disabled={busy} />
        <Field label="Deposit now" value={deposit} onChange={setDeposit} suffix="tUSD8" disabled={busy} />
      </div>
      <label className="hstack" style={{ gap: 8 }}>
        <input type="checkbox" checked={onlyApproved} onChange={(e) => setOnlyApproved(e.target.checked)} disabled={busy} />
        <span>Only pay vendors I approve (unlocks up to ×1.5 limits once vendors rate the agent well)</span>
      </label>
      {onlyApproved && (
        <textarea
          className="field mono"
          rows={2}
          value={payees}
          onChange={(e) => setPayees(e.target.value)}
          placeholder="0x… vendor wallets, one per line"
          aria-label="Approved payees"
          disabled={busy}
        />
      )}
      {steps && (
        <ul className="steps-list">
          {STEPS.map((label, i) => (
            <li key={label} className={`step-line ${steps[i] === "done" || steps[i] === "skipped" ? "good" : steps[i] === "active" ? "pending" : "neutral"}`}>
              <span className="step-mark" aria-hidden="true" />
              <div>
                <span>{label}</span>
                {steps[i] === "skipped" && <span className="step-detail">Already done</span>}
                {steps[i] === "active" && <span className="step-detail">Confirm in your wallet…</span>}
              </div>
            </li>
          ))}
        </ul>
      )}
      {result && (
        <div className={`notice ${result.ok ? "good" : "bad"}`} role={result.ok ? "status" : "alert"}>
          <span>
            {result.text}{" "}
            {result.ok && (
              <>
                <Link href="/agent">Send it an invoice →</Link>
              </>
            )}
          </span>
        </div>
      )}
      <div className="between">
        <span className="fine">
          {!address ? "Connect a wallet to create a budget." : !onChain ? `Switch your wallet to ${net.label}.` : problem ?? "Up to 4 wallet confirmations the first time; it needs a little tQDAY for gas."}
        </span>
        <button type="button" className="btn" disabled={!address || !onChain || Boolean(problem) || busy} onClick={create}>
          {busy ? "Working…" : "Create budget"}
        </button>
      </div>
    </section>
  );
}

function Field({ label, value, onChange, suffix, disabled }: { label: string; value: string; onChange: (v: string) => void; suffix: string; disabled?: boolean }) {
  return (
    <label className="stack" style={{ gap: 6 }}>
      <span className="fine">{label}</span>
      <div className="input-affix">
        <input className="field" inputMode="decimal" value={value} onChange={(e) => onChange(e.target.value.trim())} disabled={disabled} style={{ paddingRight: 60 }} />
        <span>{suffix}</span>
      </div>
    </label>
  );
}
