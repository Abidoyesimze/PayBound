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
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";
import { fmt, short } from "@/lib/paybound";

type Mode = "gasless" | "standard";
type Phase = "idle" | "working" | "done" | "error";

/** What the payer waits on at each step. */
const PROGRESS: Record<Mode, string[]> = {
  gasless: ["Sign the payment in your wallet", "Relayer is submitting the payment", "Confirming on Aevum"],
  standard: ["Approve tUSD8 in your wallet", "Confirm the payment in your wallet", "Confirming on Aevum"],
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
      <main className="shell narrow">
        <div className="page-head">
          <div>
            <h1>Pay link not found</h1>
            <p>Pay link numbers are whole numbers, like /pay/2.</p>
          </div>
        </div>
      </main>
    );
  }
  if (invoice.isLoading || !payBound) {
    return (
      <main className="shell narrow">
        <p className="muted">{payBound ? "Loading pay link…" : `PayBound isn't deployed on ${net.label}.`}</p>
      </main>
    );
  }
  if (!invoice.data || status === 0) {
    return (
      <main className="shell narrow">
        <div className="page-head">
          <div>
            <h1>Pay link #{params.id} doesn&apos;t exist</h1>
            <p>
              Check the number, or <Link href="/pay/new">create a pay link</Link>.
            </p>
          </div>
        </div>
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

  const statusBadge =
    status === 2 ? (
      <span className="badge good">Paid</span>
    ) : status === 3 ? (
      <span className="badge">Cancelled</span>
    ) : expired ? (
      <span className="badge bad">Expired</span>
    ) : (
      <span className="badge warn">Due</span>
    );
  const explorerTx = (hash: string) =>
    net.hasExplorer ? (
      <a href={txUrl(hash)} target="_blank" rel="noreferrer">
        {short(hash, 8, 6)} ↗
      </a>
    ) : (
      <span className="addr">{short(hash, 8, 6)}</span>
    );
  const agentPaidTx = events.data?.agentPaid?.transactionHash;

  return (
    <main className="shell narrow">
      <section className="card stack" aria-label={`Pay link ${params.id}`} style={{ gap: 20 }}>
        <div className="between">
          <span className="muted">Pay link #{params.id}</span>
          {statusBadge}
        </div>

        <div>
          <div className="amount">
            {amount !== undefined ? fmt(amount) : "–"}
            <small>tUSD8</small>
          </div>
          <p className="muted" style={{ marginTop: 6 }}>
            to{" "}
            {payee && net.hasExplorer ? (
              <a className="addr" href={addressUrl(payee)} target="_blank" rel="noreferrer">
                {short(payee)}
              </a>
            ) : (
              <span className="addr">{payee ? short(payee) : "–"}</span>
            )}
          </p>
        </div>

        <div className="divider" />

        <dl className="kv">
          <dt>Invoice document</dt>
          <dd>
            {events.data?.document ? (
              documentOk ? (
                <span className="badge good">Matches on-chain hash</span>
              ) : (
                <span className="badge bad">Doesn&apos;t match on-chain hash</span>
              )
            ) : events.isLoading ? (
              <span className="faint">Checking…</span>
            ) : (
              <span className="faint">Not published</span>
            )}
          </dd>
          <dt>Expires</dt>
          <dd>{expiresAt ? new Date(Number(expiresAt) * 1000).toLocaleString() : "Never"}</dd>
          {status === 2 && (
            <>
              <dt>Paid by</dt>
              <dd>
                {agentId !== undefined ? (
                  <Link href={`/agents/${agentId}`}>Agent #{agentId.toString()}</Link>
                ) : (
                  <span className="addr">{payer ? short(payer) : "–"}</span>
                )}
              </dd>
              <dt>Paid</dt>
              <dd>{paidAt ? new Date(Number(paidAt) * 1000).toLocaleString() : "–"}</dd>
              {(agentPaidTx || txHash) && (
                <>
                  <dt>Transaction</dt>
                  <dd>{explorerTx((agentPaidTx ?? txHash)!)}</dd>
                </>
              )}
            </>
          )}
        </dl>

        {events.data?.document && (
          <details className="disclosure">
            <summary>View invoice</summary>
            <pre className="doc">{events.data.document}</pre>
          </details>
        )}

        {status === 1 && !expired && (
          <>
            <div className="divider" />
            <div className="stack" style={{ gap: 10 }}>
              <div className="segmented" role="radiogroup" aria-label="Payment method">
                {(["gasless", "standard"] as const).map((m) => (
                  <button
                    key={m}
                    type="button"
                    role="radio"
                    aria-checked={mode === m}
                    disabled={busy || (m === "gasless" && !gaslessAvailable)}
                    onClick={() => {
                      setMode(m);
                      setStep(0);
                      setPhase("idle");
                      setError(null);
                    }}
                  >
                    {m === "gasless" ? "Gasless" : "Standard"}
                  </button>
                ))}
              </div>
              <p className="fine">
                {mode === "gasless"
                  ? "Sign once. A relayer submits it, so you need no tQDAY. Valid 10 minutes, for this amount and this link only."
                  : gaslessAvailable
                    ? "Approve the exact amount, then pay. Two transactions; you pay gas in tQDAY."
                    : "Gasless is off on this server. Approve the exact amount, then pay. You pay gas in tQDAY."}
              </p>
            </div>

            {!enoughBalance && (
              <div className="notice warn" role="status">
                Your wallet holds less than {amount !== undefined ? fmt(amount) : ""} tUSD8. <Link href="/setup">Get test tokens</Link>
              </div>
            )}
            {error && (
              <div className="notice bad" role="alert">
                <strong>Payment didn&apos;t go through</strong>
                <span>{error}</span>
              </div>
            )}

            <div className="stack" style={{ gap: 10 }}>
              <button type="button" className="btn large block" disabled={!onChain || busy || !enoughBalance} onClick={onPay}>
                {!isConnected ? "Connect a wallet to pay" : !onChain ? "Switch network to pay" : busy ? "Processing…" : `Pay ${amount !== undefined ? fmt(amount) : ""} tUSD8`}
              </button>
              {busy && (
                <p className="progress-text" aria-live="polite">
                  {PROGRESS[mode][step] ?? "Working…"}
                </p>
              )}
            </div>
            {isPayee && (
              <button type="button" className="link-btn fine" style={{ alignSelf: "center" }} onClick={onCancel}>
                Cancel this pay link
              </button>
            )}
          </>
        )}

        {status === 3 && <div className="notice">The vendor cancelled this pay link. It can no longer be paid.</div>}
        {status === 1 && expired && <div className="notice">This pay link has expired. It can no longer be paid.</div>}
        {status === 2 && phase === "done" && (
          <div className="notice good" role="status">
            Payment received. The vendor has been paid.
          </div>
        )}
      </section>

      {status === 2 && agentId !== undefined && (isPayee || rated || rating.tx) && (
        <section className="card stack" aria-label="Rate the agent">
          <div>
            <h2>Rate this payment</h2>
            <p className="muted" style={{ marginTop: 4 }}>
              Your rating goes to the agent&apos;s ERC-8004 reputation and adjusts its spending limits.
            </p>
          </div>
          {rated || rating.tx ? (
            <div className="notice good" role="status">
              Rated. Thanks, it&apos;s recorded on chain.
            </div>
          ) : (
            <>
              <div className="segmented" role="radiogroup" aria-label="Score out of 100">
                {[0, 25, 50, 75, 100].map((s) => (
                  <button key={s} type="button" role="radio" aria-checked={score === s} onClick={() => setScore(s)}>
                    {s}
                  </button>
                ))}
              </div>
              <p className="fine">80 or more raises its limits, up to the owner&apos;s ceiling. Below 50 lowers them; below 25 freezes the agent.</p>
              {rating.error && (
                <div className="notice bad" role="alert">
                  {rating.error}
                </div>
              )}
              <button type="button" className="btn block" disabled={score === null || rating.busy || !onChain} onClick={onRate}>
                {rating.busy ? "Confirm in your wallet…" : score === null ? "Choose a score" : `Submit ${score}/100`}
              </button>
            </>
          )}
        </section>
      )}
    </main>
  );
}
