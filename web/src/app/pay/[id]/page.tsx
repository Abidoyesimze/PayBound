"use client";

// Payment flow adapted from Aevum Starter Kit's checkout page (MIT, PQA Labs).

import { addressUrl, authorizationWindow, checkoutTypedData, erc20Abi, getLogsChunked, txUrl } from "@aevum-kit/aevum";
import { payBoundAbi } from "@paybound/core";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { getAbiItem, keccak256, toHex, type Hash, type PublicClient } from "viem";
import { useAccount, useConfig, usePublicClient, useReadContract } from "wagmi";
import { readContract, signTypedData, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { CheckIcon } from "@/components/Icons";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";
import { fmt, INVOICE_STATUS, short } from "@/lib/paybound";

type Mode = "gasless" | "standard";
type Phase = "idle" | "working" | "done" | "error";

const STEPS: Record<Mode, { title: string; who: string }[]> = {
  gasless: [
    { title: "Sign payment authorization", who: "EIP-3009 · your wallet signs, no gas" },
    { title: "Relayer submits", who: "payInvoiceWithAuthorization · the relayer pays gas" },
    { title: "Confirmed on Aevum", who: "Funds go straight to the vendor" },
  ],
  standard: [
    { title: "Approve tUSD8", who: "approve(PayBound, exact amount) · you pay gas" },
    { title: "Pay", who: "PayBound.payInvoice · you pay gas" },
    { title: "Confirmed on Aevum", who: "Funds go straight to the vendor" },
  ],
};

function decodeDataUri(uri: string): string | null {
  const m = /^data:text\/plain;base64,(.+)$/.exec(uri);
  if (!m) return null;
  try {
    return decodeURIComponent(escape(atob(m[1])));
  } catch {
    return null;
  }
}

export default function PayLinkPage() {
  const params = useParams<{ id: string }>();
  const valid = /^\d{1,12}$/.test(params.id) && params.id !== "0";
  const id = valid ? BigInt(params.id) : 0n;
  const { net } = useNetwork();
  const payBound = net.deployment?.payBound;
  const token = net.deployment?.tUSD8;
  const config = useConfig();
  const client = usePublicClient({ chainId: net.chain.id }) as PublicClient | undefined;
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === net.chain.id;

  const invoice = useReadContract({
    address: payBound,
    abi: payBoundAbi,
    functionName: "invoices",
    args: [id],
    chainId: net.chain.id,
    query: { enabled: valid && Boolean(payBound), refetchInterval: 5_000 },
  });
  const [payee, expiresAt, status, rated, amount, memoHash, payer, paidAt, mandateId] = invoice.data ?? [];

  // The vendor's document (if it was published with the pay link) and the agent payment, from events.
  const events = useQuery({
    queryKey: ["invoice-events", net.chain.id, payBound, params.id, status],
    enabled: valid && Boolean(client && payBound) && status !== undefined && status !== 0,
    queryFn: async () => {
      const head = await client!.getBlockNumber();
      const from = net.deployBlock ?? (head > 50_000n ? head - 50_000n : 0n);
      const [created, agentPaid] = await Promise.all([
        getLogsChunked(client!, { address: payBound!, event: getAbiItem({ abi: payBoundAbi, name: "InvoiceCreated" }), args: { invoiceId: id }, fromBlock: from, toBlock: head }),
        status === 2
          ? getLogsChunked(client!, { address: payBound!, event: getAbiItem({ abi: payBoundAbi, name: "AgentPaid" }), args: { invoiceId: id }, fromBlock: from, toBlock: head })
          : Promise.resolve([]),
      ]);
      const doc = created[0] ? decodeDataUri(created[0].args.uri ?? "") : null;
      return { createdTx: created[0]?.transactionHash, document: doc, agentPaid: agentPaid[0] };
    },
  });
  const documentOk = events.data?.document && memoHash ? keccak256(toHex(events.data.document)) === memoHash : undefined;

  const mandate = useReadContract({
    address: payBound,
    abi: payBoundAbi,
    functionName: "mandates",
    args: [mandateId ?? 0n],
    chainId: net.chain.id,
    query: { enabled: Boolean(mandateId && mandateId > 0n) },
  });
  const agentId = mandate.data?.[6];

  const balance = useReadContract({
    address: token,
    abi: erc20Abi,
    functionName: "balanceOf",
    args: address ? [address] : undefined,
    chainId: net.chain.id,
    query: { enabled: onChain && Boolean(token) },
  });

  const relay = useQuery({
    queryKey: ["relay-status", net.chain.id],
    queryFn: async () => (await fetch(`/api/relay?chainId=${net.chain.id}`)).json() as Promise<{ enabled: boolean }>,
  });
  const gaslessAvailable = relay.data?.enabled ?? false;

  const [mode, setMode] = useState<Mode>("gasless");
  const [step, setStep] = useState(0);
  const [phase, setPhase] = useState<Phase>("idle");
  const [error, setError] = useState<string | null>(null);
  const [txHash, setTxHash] = useState<Hash | null>(null);
  const [score, setScore] = useState<number | null>(null);
  const [rating, setRating] = useState<{ busy: boolean; error: string | null; tx: Hash | null }>({ busy: false, error: null, tx: null });

  useEffect(() => {
    if (relay.data) setMode(relay.data.enabled ? "gasless" : "standard");
  }, [relay.data]);

  if (!valid) {
    return (
      <main className="shell">
        <h1>Pay link not found</h1>
        <p className="lede">Pay link numbers are whole numbers, like /pay/2.</p>
      </main>
    );
  }
  if (invoice.isLoading || !payBound) {
    return (
      <main className="shell">
        <p className="lede">{payBound ? "Loading pay link…" : `PayBound isn't deployed on ${net.label}.`}</p>
      </main>
    );
  }
  if (!invoice.data || status === 0) {
    return (
      <main className="shell">
        <h1>Pay link #{params.id} doesn&apos;t exist</h1>
        <p className="lede">
          Check the number, or <Link href="/pay/new">create a pay link</Link>.
        </p>
      </main>
    );
  }

  const isPayee = Boolean(address && payee && address.toLowerCase() === payee.toLowerCase());
  const expired = expiresAt !== undefined && expiresAt !== 0n && Date.now() / 1000 > Number(expiresAt);
  const open = status === 1 && !expired;
  const enoughBalance = balance.data === undefined || amount === undefined || balance.data >= amount;
  const busy = phase === "working";

  async function payGasless() {
    if (!address || !payBound || !token || amount === undefined) return;
    // The nonce ties this signature to this pay link; the amount is the invoice amount.
    const nonce = await readContract(config, { address: payBound, abi: payBoundAbi, functionName: "authorizationNonce", args: [id], chainId: net.chain.id });
    const { validAfter, validBefore } = authorizationWindow(600);
    const signature = await signTypedData(config, {
      account: address,
      ...checkoutTypedData(net.chain.id, token, { from: address, to: payBound, value: amount, validAfter, validBefore, nonce }),
    });
    setStep(1);
    const res = await fetch("/api/relay", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chainId: net.chain.id,
        invoiceId: id.toString(),
        from: address,
        validAfter: validAfter.toString(),
        validBefore: validBefore.toString(),
        signature,
      }),
    });
    const data = (await res.json()) as { hash?: Hash; error?: string };
    if (!res.ok || !data.hash) throw new Error(data.error ?? "The relayer didn't accept the payment.");
    setTxHash(data.hash);
    setStep(2);
    return data.hash;
  }

  async function payStandard() {
    if (!address || !payBound || !token || amount === undefined) return;
    const allowance = await readContract(config, { address: token, abi: erc20Abi, functionName: "allowance", args: [address, payBound], chainId: net.chain.id });
    if (allowance < amount) {
      const approveHash = await writeContract(config, { address: token, abi: erc20Abi, functionName: "approve", args: [payBound, amount], chainId: net.chain.id });
      await waitForTransactionReceipt(config, { hash: approveHash, chainId: net.chain.id });
    }
    setStep(1);
    const { request } = await simulateContract(config, { account: address, address: payBound, abi: payBoundAbi, functionName: "payInvoice", args: [id], chainId: net.chain.id });
    const hash = await writeContract(config, request);
    setTxHash(hash);
    setStep(2);
    return hash;
  }

  async function onPay() {
    setError(null);
    setPhase("working");
    setStep(0);
    try {
      const hash = mode === "gasless" ? await payGasless() : await payStandard();
      if (!hash) throw new Error("Connect your wallet first.");
      const receipt = await waitForTransactionReceipt(config, { hash, chainId: net.chain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted on chain. Nothing was charged.");
      setStep(3);
      setPhase("done");
      balance.refetch();
      invoice.refetch();
    } catch (e) {
      setError(explain(e));
      setPhase("error");
    }
  }

  async function onCancel() {
    if (!address || !payBound) return;
    setError(null);
    try {
      const { request } = await simulateContract(config, { account: address, address: payBound, abi: payBoundAbi, functionName: "cancelInvoice", args: [id], chainId: net.chain.id });
      await waitForTransactionReceipt(config, { hash: await writeContract(config, request), chainId: net.chain.id });
      invoice.refetch();
    } catch (e) {
      setError(explain(e));
    }
  }

  async function onRate() {
    if (!address || !payBound || score === null) return;
    setRating({ busy: true, error: null, tx: null });
    try {
      const { request } = await simulateContract(config, { account: address, address: payBound, abi: payBoundAbi, functionName: "rateAgent", args: [id, score, ""], chainId: net.chain.id });
      const tx = await writeContract(config, request);
      await waitForTransactionReceipt(config, { hash: tx, chainId: net.chain.id });
      setRating({ busy: false, error: null, tx });
      invoice.refetch();
    } catch (e) {
      setRating({ busy: false, error: explain(e), tx: null });
    }
  }

  const statusPill =
    status === 2 ? <span className="status-pill good">Paid</span> : status === 3 ? <span className="status-pill idle">Cancelled</span> : expired ? <span className="status-pill bad">Expired</span> : <span className="status-pill warn">Open</span>;

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">Pay link #{params.id}</p>
          <div className="receipt-amount">
            {amount !== undefined ? fmt(amount) : "…"} <small style={{ fontSize: 22, color: "var(--text-muted)" }}>tUSD8</small>
          </div>
          <p className="lede" style={{ marginTop: 6 }}>
            to {payee ? short(payee) : "…"} {statusPill}
          </p>
        </div>
      </div>

      <div className="row">
        <section className="card stack" aria-label="Invoice" style={{ flex: "1 1 360px" }}>
          <h2>Invoice</h2>
          {events.data?.document ? (
            <>
              <pre className="doc">{events.data.document}</pre>
              <span className={`status-pill ${documentOk ? "good" : "bad"}`} style={{ alignSelf: "flex-start" }}>
                {documentOk ? <CheckIcon /> : null}
                {documentOk ? "Document matches the hash on chain" : "Document does NOT match the hash on chain"}
              </span>
            </>
          ) : (
            <p className="sub" style={{ margin: 0 }}>
              {events.isLoading ? "Looking for the invoice document…" : "The vendor didn't publish the document on chain. Its hash is below; ask the vendor for the file."}
            </p>
          )}
          <dl className="kv">
            <dt>Payee</dt>
            <dd>{payee && net.hasExplorer ? <a href={addressUrl(payee)} target="_blank" rel="noreferrer">{payee}</a> : payee}</dd>
            <dt>Document hash</dt>
            <dd>{memoHash ? short(memoHash, 10, 8) : "—"}</dd>
            <dt>Expires</dt>
            <dd>{expiresAt ? new Date(Number(expiresAt) * 1000).toLocaleString() : "Never"}</dd>
            {status === 2 && (
              <>
                <dt>Paid by</dt>
                <dd>{payer ? short(payer) : "—"}</dd>
                <dt>Paid at</dt>
                <dd>{paidAt ? new Date(Number(paidAt) * 1000).toLocaleString() : "—"}</dd>
              </>
            )}
          </dl>
        </section>

        <section className="card stack" aria-label="Payment" style={{ flex: "1.2 1 420px" }}>
          {status === 2 && agentId !== undefined ? (
            <>
              <h2>Paid by an AI agent</h2>
              <p className="sub" style={{ margin: 0 }}>
                <Link href={`/agents/${agentId}`}>ERC-8004 agent #{agentId.toString()}</Link> paid this from budget #{mandateId?.toString()}, within the
                limits its owner set in PayBound.
              </p>
              {events.data?.agentPaid && (
                <dl className="kv">
                  <dt>Transaction</dt>
                  <dd>
                    {net.hasExplorer ? (
                      <a href={txUrl(events.data.agentPaid.transactionHash)} target="_blank" rel="noreferrer">
                        {short(events.data.agentPaid.transactionHash, 10, 8)}
                      </a>
                    ) : (
                      short(events.data.agentPaid.transactionHash, 10, 8)
                    )}
                  </dd>
                  <dt>Agent&apos;s reason</dt>
                  <dd>hash {short(events.data.agentPaid.args.reasonHash ?? "", 10, 8)}</dd>
                </dl>
              )}
              {rated || rating.tx ? (
                <div className="notice good" role="status">
                  <strong>The vendor rated this payment</strong>
                  <span>The rating is published to the ERC-8004 Reputation Registry and moves the agent&apos;s limits.</span>
                </div>
              ) : isPayee ? (
                <div className="stack" style={{ gap: 12 }}>
                  <strong>Rate the agent (once per payment)</strong>
                  <div className="rating" role="radiogroup" aria-label="Score">
                    {[0, 25, 50, 75, 100].map((s) => (
                      <button key={s} type="button" role="radio" aria-checked={score === s} className={`btn small ${score === s ? "" : "secondary"}`} onClick={() => setScore(s)}>
                        {s}
                      </button>
                    ))}
                  </div>
                  <p className="fine">80+ from approved payees raises the agent&apos;s limits up to its owner&apos;s ceiling; below 50 lowers them; below 25 freezes the agent.</p>
                  {rating.error && (
                    <div className="notice bad" role="alert">
                      <span>{rating.error}</span>
                    </div>
                  )}
                  <button type="button" className="btn block" disabled={score === null || rating.busy || !onChain} onClick={onRate}>
                    {rating.busy ? "Check your wallet…" : score === null ? "Pick a score" : `Rate ${score}/100`}
                  </button>
                </div>
              ) : (
                <p className="fine">Only the vendor can rate the agent for this payment.</p>
              )}
            </>
          ) : status === 2 ? (
            <div className="notice good" role="status">
              <strong>Paid</strong>
              <span>
                {payer ? short(payer) : "Someone"} paid this pay link{txHash && net.hasExplorer ? " · " : ""}
                {txHash && net.hasExplorer && (
                  <a href={txUrl(txHash)} target="_blank" rel="noreferrer">
                    view transaction
                  </a>
                )}
              </span>
            </div>
          ) : !open ? (
            <div className="notice warn" role="status">
              <strong>{status === 3 ? "Cancelled by the vendor" : "This pay link has expired"}</strong>
              <span>It can no longer be paid.</span>
            </div>
          ) : (
            <>
              <div className="modes" role="radiogroup" aria-label="Payment mode">
                {(
                  [
                    { id: "gasless", title: "Gasless", tag: "EIP-3009", desc: gaslessAvailable ? "Sign once. A relayer submits it. You need no tQDAY." : "Off: the relayer isn't configured." },
                    { id: "standard", title: "Standard", tag: "approve + pay", desc: "Two wallet transactions. You pay gas in tQDAY." },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    role="radio"
                    className="mode"
                    aria-checked={mode === m.id}
                    disabled={busy || (m.id === "gasless" && !gaslessAvailable)}
                    onClick={() => {
                      setMode(m.id);
                      setStep(0);
                      setPhase("idle");
                      setError(null);
                    }}
                  >
                    <span className="mode-top">
                      {m.title}
                      <span className="tag">{m.tag}</span>
                    </span>
                    <span className="mode-desc">{m.desc}</span>
                  </button>
                ))}
              </div>
              <ol className="steps">
                {STEPS[mode].map((s, i) => {
                  const done = step > i;
                  const active = busy && step === i;
                  return (
                    <li key={s.title} className={`step ${done ? "done" : active ? "active" : ""}`}>
                      <div className="step-dot">{done ? <CheckIcon /> : i + 1}</div>
                      <div className="step-body">
                        <div className="step-top">
                          <span className="step-title">{s.title}</span>
                          <span className="step-state">{done ? "Done" : active ? "In progress…" : "Waiting"}</span>
                        </div>
                        <p className="step-who">{s.who}</p>
                      </div>
                    </li>
                  );
                })}
              </ol>
              {!enoughBalance && (
                <div className="notice warn" role="status">
                  <strong>Not enough tUSD8</strong>
                  <span>
                    You need {amount !== undefined ? fmt(amount) : ""} tUSD8. See <Link href="/setup">Setup</Link> for test tokens.
                  </span>
                </div>
              )}
              {error && (
                <div className="notice bad" role="alert">
                  <strong>Payment didn&apos;t go through</strong>
                  <span>{error}</span>
                </div>
              )}
              <button type="button" className="btn big block" disabled={!onChain || busy || !enoughBalance} onClick={onPay}>
                {!isConnected
                  ? "Connect a wallet to pay"
                  : !onChain
                    ? "Switch network to pay"
                    : busy
                      ? ["Check your wallet…", mode === "gasless" ? "Waiting for relayer…" : "Check your wallet…", "Confirming…"][step] ?? "Working…"
                      : `${mode === "gasless" ? "Sign & pay" : "Approve & pay"} ${amount !== undefined ? fmt(amount) : ""} tUSD8`}
              </button>
              <p className="fine">
                {mode === "gasless" ? "The signature is valid for 10 minutes, for this exact amount, and only for this pay link." : "The approval is for the exact amount, never unlimited."}
              </p>
              {isPayee && (
                <button type="button" className="btn ghost small" onClick={onCancel}>
                  Cancel this pay link
                </button>
              )}
            </>
          )}
        </section>
      </div>
    </main>
  );
}
