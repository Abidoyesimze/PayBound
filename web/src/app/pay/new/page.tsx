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
      <main className="shell">
        <div className="page-head">
          <div>
            <p className="eyebrow">Pay link created</p>
            <h1>Pay link #{created.id.toString()}</h1>
            <p className="lede">Share the link with a person, or hand the invoice document to the PayBound agent.</p>
          </div>
        </div>
        {created.mismatch && (
          <div className="notice warn" role="status">
            <strong>Someone else created a pay link at the same moment</strong>
            <span>The document says a different invoice number. Create a new one so the agent can match it.</span>
          </div>
        )}
        <div className="grid-2">
          <section className="card stack">
            <h2>Share</h2>
            <input className="field" readOnly value={url} onFocus={(e) => e.target.select()} />
            <div style={{ display: "flex", gap: 10, flexWrap: "wrap" }}>
              <Link className="btn" href={`/pay/${created.id}`}>
                Open pay link
              </Link>
              {net.hasExplorer && (
                <a className="btn secondary" href={txUrl(created.tx)} target="_blank" rel="noreferrer">
                  View transaction
                </a>
              )}
            </div>
          </section>
          <section className="card stack">
            <h2>Invoice document</h2>
            <p className="sub" style={{ margin: 0 }}>
              Its hash is on chain. The agent pays only if the document it receives matches.
            </p>
            <pre className="doc">{created.document}</pre>
            <a
              className="btn secondary small"
              download={`paybound-invoice-${created.id}.txt`}
              href={`data:text/plain;charset=utf-8,${encodeURIComponent(created.document)}`}
            >
              Download .txt
            </a>
            <p className="fine">
              Agent: <code>pnpm --filter agent pay paybound-invoice-{created.id.toString()}.txt</code>
            </p>
          </section>
        </div>
      </main>
    );
  }

  return (
    <main className="shell">
      <div className="page-head">
        <div>
          <p className="eyebrow">For vendors</p>
          <h1>Create a pay link</h1>
          <p className="lede">
            Bill in tUSD8. Anyone can pay the link: a person with one signature and no gas, or an AI agent within its owner&apos;s budget.
          </p>
        </div>
      </div>
      <section className="card stack" style={{ maxWidth: 620 }}>
        <label className="field-label">
          Your business name (optional)
          <input className="field" value={vendor} onChange={(e) => setVendor(e.target.value)} placeholder="Acme Design Studio" maxLength={60} />
        </label>
        <label className="field-label">
          What it&apos;s for
          <textarea className="field" value={item} onChange={(e) => setItem(e.target.value)} maxLength={600} />
        </label>
        <div className="row" style={{ gap: 16 }}>
          <label className="field-label" style={{ flex: "1 1 180px" }}>
            Amount (tUSD8)
            <input className="field" inputMode="decimal" value={amount} onChange={(e) => setAmount(e.target.value.trim())} />
          </label>
          <label className="field-label" style={{ flex: "1 1 180px" }}>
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
        {!amountOk && <p className="fine">Enter an amount above zero, with up to 6 decimals.</p>}
        {error && (
          <div className="notice bad" role="alert">
            <strong>Couldn&apos;t create the pay link</strong>
            <span>{error}</span>
          </div>
        )}
        <button type="button" className="btn big block" disabled={!onChain || !payBound || !amountOk || !item.trim() || busy} onClick={create}>
          {!isConnected ? "Connect a wallet to create a pay link" : !onChain ? "Switch network first" : busy ? "Check your wallet…" : `Create pay link for ${amount} tUSD8`}
        </button>
        <p className="fine">You become the payee. One transaction; you pay a little tQDAY gas.</p>
      </section>
    </main>
  );
}
