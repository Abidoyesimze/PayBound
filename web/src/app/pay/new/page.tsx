"use client";

import { txUrl } from "@aevum-kit/aevum";
import { payBoundAbi } from "@paybound/core";
import Link from "next/link";
import { useState } from "react";
import { keccak256, parseEventLogs, parseUnits, toHex, type Hash } from "viem";
import { useAccount, useConfig } from "wagmi";
import { readContract, simulateContract, waitForTransactionReceipt, writeContract } from "wagmi/actions";
import { explain } from "@/lib/errors";
import { useNetwork } from "@/lib/network";

const EXPIRY = [
  { label: "Never", seconds: 0 },
  { label: "24 hours", seconds: 86_400 },
  { label: "7 days", seconds: 7 * 86_400 },
  { label: "30 days", seconds: 30 * 86_400 },
];

/** The invoice document. Its keccak256 is stored on chain, so payers and agents can prove they read the real one. */
function invoiceDocument(id: bigint, from: string, payee: string, item: string, amount: string) {
  return [
    `INVOICE`,
    `PayBound invoice #${id}`,
    `From: ${from || "Vendor"} (wallet ${payee})`,
    `Date: ${new Date().toISOString().slice(0, 10)}`,
    ``,
    item.trim(),
    ``,
    `Total due: ${amount} tUSD8 on QDay Aevum testnet`,
  ].join("\n") + "\n";
}

export default function NewPayLinkPage() {
  const { net } = useNetwork();
  const config = useConfig();
  const { address, isConnected, chainId } = useAccount();
  const onChain = isConnected && chainId === net.chain.id;
  const payBound = net.deployment?.payBound;

  const [vendor, setVendor] = useState("");
  const [item, setItem] = useState("1 x Consulting, December");
  const [amount, setAmount] = useState("0.50");
  const [expiry, setExpiry] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<{ id: bigint; tx: Hash; document: string; mismatch: boolean } | null>(null);

  const amountOk = /^\d+(\.\d{1,6})?$/.test(amount) && Number(amount) > 0;

  async function create() {
    if (!address || !payBound) return;
    setBusy(true);
    setError(null);
    try {
      // The document names its invoice number, so predict it; checked against the event below.
      const id = (await readContract(config, { address: payBound, abi: payBoundAbi, functionName: "invoiceCount", chainId: net.chain.id })) + 1n;
      const document = invoiceDocument(id, vendor, address, item, amount);
      const expiresAt = expiry ? BigInt(Math.floor(Date.now() / 1000) + expiry) : 0n;
      const uri = `data:text/plain;base64,${btoa(unescape(encodeURIComponent(document)))}`;
      const { request } = await simulateContract(config, {
        account: address,
        address: payBound,
        abi: payBoundAbi,
        functionName: "createInvoice",
        args: [parseUnits(amount, 6), expiresAt, keccak256(toHex(document)), uri],
        chainId: net.chain.id,
      });
      const tx = await writeContract(config, request);
      const receipt = await waitForTransactionReceipt(config, { hash: tx, chainId: net.chain.id });
      if (receipt.status !== "success") throw new Error("The transaction reverted. Nothing was created.");
      const [event] = parseEventLogs({ abi: payBoundAbi, logs: receipt.logs, eventName: "InvoiceCreated" });
      setCreated({ id: event.args.invoiceId, tx, document, mismatch: event.args.invoiceId !== id });
    } catch (e) {
      setError(explain(e));
    } finally {
      setBusy(false);
    }
  }

  if (created) {
    const url = `${typeof window !== "undefined" ? window.location.origin : ""}/pay/${created.id}`;
    return (
      <main className="shell narrow">
        <section className="card stack" style={{ gap: 20 }}>
          <div className="between">
            <h1 style={{ fontSize: 20 }}>Pay link #{created.id.toString()} is live</h1>
            <span className="badge good">Created</span>
          </div>
          {created.mismatch && (
            <div className="notice warn" role="status">
              Another pay link was created at the same moment, so the document names a different number. Create a new one before handing it to
              the agent.
            </div>
          )}
          <label className="field-label">
            Share this link
            <div className="hstack" style={{ flexWrap: "nowrap" }}>
              <input className="field mono" readOnly value={url} onFocus={(e) => e.target.select()} />
              <button type="button" className="btn secondary" onClick={() => navigator.clipboard?.writeText(url)}>
                Copy
              </button>
            </div>
          </label>
          <details className="disclosure">
            <summary>Invoice document</summary>
            <div className="stack" style={{ gap: 10 }}>
              <pre className="doc">{created.document}</pre>
              <p className="fine">
                Its hash is on chain. To have the agent pay it, save the file and run{" "}
                <code>pnpm --filter agent pay paybound-invoice-{created.id.toString()}.txt</code>
              </p>
            </div>
          </details>
          <div className="hstack">
            <Link className="btn" href={`/pay/${created.id}`}>
              Open pay link
            </Link>
            <a className="btn secondary" download={`paybound-invoice-${created.id}.txt`} href={`data:text/plain;charset=utf-8,${encodeURIComponent(created.document)}`}>
              Download invoice
            </a>
            {net.hasExplorer && (
              <a className="link-btn fine" style={{ marginLeft: "auto" }} href={txUrl(created.tx)} target="_blank" rel="noreferrer">
                Transaction ↗
              </a>
            )}
          </div>
        </section>
      </main>
    );
  }

  return (
    <main className="shell narrow">
      <div className="page-head">
        <div>
          <h1>New pay link</h1>
          <p>Bill in tUSD8. A person can pay it with one signature, or an AI agent can pay it from its budget.</p>
        </div>
      </div>
      <section className="card stack">
        <label className="field-label">
          <span>
            Business name <span className="faint" style={{ fontWeight: 400 }}>(optional)</span>
          </span>
          <input className="field" value={vendor} onChange={(e) => setVendor(e.target.value)} placeholder="Acme Design Studio" maxLength={60} />
        </label>
        <label className="field-label">
          Description
          <textarea className="field" value={item} onChange={(e) => setItem(e.target.value)} maxLength={600} rows={3} />
        </label>
        <div className="field-row">
          <label className="field-label">
            Amount
            <div className="input-affix">
              <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} style={{ paddingRight: 60 }} />
              <span>tUSD8</span>
            </div>
          </label>
          <label className="field-label">
            Expires
            <select className="field" value={expiry} onChange={(e) => setExpiry(Number(e.target.value))}>
              {EXPIRY.map((x) => (
                <option key={x.seconds} value={x.seconds}>
                  {x.label}
                </option>
              ))}
            </select>
          </label>
        </div>
        {!amountOk && amount !== "" && <p className="fine" style={{ color: "var(--bad)" }}>Enter an amount above zero, with up to 6 decimals.</p>}
        {error && (
          <div className="notice bad" role="alert">
            <strong>Couldn&apos;t create the pay link</strong>
            <span>{error}</span>
          </div>
        )}
        <div className="divider" />
        <div className="between">
          <span className="fine">Payments go to your connected wallet.</span>
          <button type="button" className="btn" disabled={!onChain || !payBound || !amountOk || !item.trim() || busy} onClick={create}>
            {!isConnected ? "Connect a wallet" : !onChain ? "Switch network" : busy ? "Confirm in your wallet…" : "Create pay link"}
          </button>
        </div>
      </section>
    </main>
  );
}
