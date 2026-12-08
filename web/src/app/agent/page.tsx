"use client";

import { getLogsChunked, txUrl } from "@aevum-kit/aevum";
import { identityRegistryAbi, payBoundAbi } from "@paybound/core";
import { useQuery } from "@tanstack/react-query";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { Suspense, useEffect, useRef, useState } from "react";
import { getAbiItem, type PublicClient } from "viem";
import { useAccount, usePublicClient, useReadContract, useReadContracts, useSignMessage } from "wagmi";
import { agentAuthMessage } from "@/lib/agent-auth";
import { useNetwork } from "@/lib/network";
import { decodeDataUri, fmt } from "@/lib/paybound";

type AgentEvent =
  | { type: "text"; text: string }
  | { type: "tool_call"; name: string; input: { invoice_id?: number; reason?: string } }
  | { type: "tool_result"; name: string; result: Record<string, unknown> | string; error?: boolean }
  | { type: "refusal"; category: string };

interface AgentResult {
  outcome: "paid" | "declined" | "no_decision";
  invoiceId?: number;
  reason?: string;
  txHash?: string;
}

type Tone = "good" | "bad" | "pending" | "neutral";
interface Step {
  name: string;
  invoiceId?: number;
  title: string;
  detail?: string;
  tone: Tone;
  mismatch?: boolean;
}
type Item = { kind: "text"; text: string } | { kind: "step"; step: Step };

type Message =
  | { id: number; role: "user"; text: string; from?: string }
  | { id: number; role: "agent"; sent: string; items: Item[]; result?: AgentResult; error?: string; done: boolean };

interface Status {
  enabled: boolean;
  agentWallet: string | null;
  mandateId: string | null;
  samples: boolean;
  examples: { label: string; text: string }[];
}

const TITLES: Record<string, (id?: number) => string> = {
  read_invoice: (id) => `Looked up pay link #${id} on chain`,
  check_budget: () => "Checked the budget",
  pay_invoice: (id) => `Paying pay link #${id}`,
  decline_invoice: (id) => (id ? `Declined pay link #${id}` : "Declined the invoice"),
};

/** Turns a tool result into a one-line, human summary. */
function summarize(step: Step, result: Record<string, unknown> | string, error?: boolean): Step {
  if (error || typeof result === "string") return { ...step, tone: "bad", detail: String(result) };
  switch (step.name) {
    case "read_invoice": {
      if (!result.found) return { ...step, tone: "bad", detail: "No pay link with this number exists." };
      const ok = result.status === "Open" && result.documentMatchesOnChainHash && result.payeeAllowedByThisBudget;
      const parts = [
        `${result.status}`,
        `${result.amount}`,
        result.documentMatchesOnChainHash ? "document matches its on-chain hash" : "document does NOT match its on-chain hash",
        !result.budgetPaysOnlyApprovedPayees ? "this budget pays any vendor" : result.payeeAllowedByThisBudget ? "approved vendor" : "vendor not approved for this budget",
      ];
      return { ...step, tone: ok ? "good" : "bad", detail: parts.join(" · "), mismatch: !result.documentMatchesOnChainHash };
    }
    case "check_budget":
      return result.result === "allowed"
        ? { ...step, tone: "good", detail: `Allowed · up to ${result.perPaymentLimit} per payment · ${result.remainingToday} left today` }
        : { ...step, tone: "bad", detail: `${result.explanation}` };
    case "pay_invoice":
      return result.paid
        ? { ...step, title: `Paid pay link #${step.invoiceId}`, tone: "good" }
        : { ...step, title: "Payment blocked by the host guard", tone: "bad", detail: String(result.why ?? "") };
    case "decline_invoice":
      return { ...step, tone: "neutral" };
    default:
      return { ...step, tone: "neutral" };
  }
}

/** The invoice document a vendor published with its pay link (from the InvoiceCreated event), or null. */
async function publishedDocument(client: PublicClient, payBound: `0x${string}`, fromBlock: bigint, invoiceId: bigint): Promise<string | null> {
  const head = await client.getBlockNumber();
  const logs = await getLogsChunked(client, {
    address: payBound,
    event: getAbiItem({ abi: payBoundAbi, name: "InvoiceCreated" }),
    args: { invoiceId },
    fromBlock,
    toBlock: head,
  });
  return logs[0] ? decodeDataUri(logs[0].args.uri ?? "") : null;
}

/** Lines of `a` that are missing from `b` (ignoring blank lines and surrounding spaces). */
function missingLines(a: string, b: string): string[] {
  const have = new Set(b.split(/\r?\n/).map((l) => l.trim()));
  return a
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !have.has(l));
}

export default function AgentPage() {
  return (
    <Suspense>
      <AgentChat />
    </Suspense>
  );
}

function AgentChat() {
  const { net } = useNetwork();
  const params = useSearchParams();
  const prefillId = params.get("invoice");
  const client = usePublicClient({ chainId: net.chain.id }) as PublicClient | undefined;
  const [draft, setDraft] = useState("");
  const [messages, setMessages] = useState<Message[]>([]);
  const [running, setRunning] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const nextId = useRef(1);
  const endRef = useRef<HTMLDivElement>(null);

  const status = useQuery({
    queryKey: ["agent-status"],
    queryFn: async () => (await (await fetch("/api/agent")).json()) as Status,
  });
  const publicId = status.data?.mandateId ? BigInt(status.data.mandateId) : undefined;
  const payBound = net.deployment?.payBound;
  const myBudgets = useMyAgentBudgets(status.data?.agentWallet ?? undefined, publicId);
  const [picked, setPicked] = useState<bigint | undefined>();
  const mandateId = picked !== undefined && myBudgets.some((b) => b === picked) ? picked : publicId;
  const isPublic = mandateId === publicId;
  const { signMessageAsync } = useSignMessage();
  const [sampling, setSampling] = useState(false);

  async function loadSample() {
    setSampling(true);
    setNotice(null);
    try {
      const res = await fetch("/api/agent/sample", { method: "POST" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error ?? "Couldn't create a sample invoice.");
      setDraft(data.text);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : "Couldn't create a sample invoice.");
    } finally {
      setSampling(false);
    }
  }
  const budget = useReadContracts({
    contracts:
      mandateId && payBound
        ? ([
            { address: payBound, abi: payBoundAbi, functionName: "effectiveLimits", args: [mandateId], chainId: net.chain.id },
            { address: payBound, abi: payBoundAbi, functionName: "dailyRemaining", args: [mandateId], chainId: net.chain.id },
          ] as const)
        : [],
    query: { enabled: Boolean(mandateId && payBound), refetchInterval: 8_000 },
  });
  const limits = budget.data?.[0]?.status === "success" ? budget.data[0].result : undefined;
  const daily = budget.data?.[1]?.status === "success" ? budget.data[1].result : undefined;

  const lookup = (id: bigint) => publishedDocument(client!, payBound!, net.deployBlock ?? 0n, id);

  // /agent?invoice=6 pre-fills the chat with that pay link's published invoice document.
  useEffect(() => {
    if (!prefillId || !/^\d{1,12}$/.test(prefillId) || !client || !payBound) return;
    let cancelled = false;
    publishedDocument(client, payBound, net.deployBlock ?? 0n, BigInt(prefillId))
      .then((doc) => {
        if (!cancelled && doc) setDraft((d) => d || doc);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [prefillId, client, payBound, net.deployBlock]);

  useEffect(() => {
    endRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
  }, [messages]);

  function updateAgent(id: number, fn: (m: Extract<Message, { role: "agent" }>) => Extract<Message, { role: "agent" }>) {
    setMessages((ms) => ms.map((m) => (m.id === id && m.role === "agent" ? fn(m) : m)));
  }

  function apply(id: number, e: AgentEvent) {
    updateAgent(id, (m) => {
      const items = [...m.items];
      if (e.type === "text") items.push({ kind: "text", text: e.text });
      else if (e.type === "refusal") items.push({ kind: "text", text: "I can't help with this request." });
      else if (e.type === "tool_call") {
        const invoiceId = e.input?.invoice_id;
        items.push({ kind: "step", step: { name: e.name, invoiceId, title: (TITLES[e.name] ?? (() => e.name))(invoiceId), tone: "pending" } });
      } else if (e.type === "tool_result") {
        for (let i = items.length - 1; i >= 0; i--) {
          const it = items[i];
          if (it.kind === "step" && it.step.name === e.name && it.step.tone === "pending") {
            items[i] = { kind: "step", step: summarize(it.step, e.result, e.error) };
            break;
          }
        }
      }
      return { ...m, items };
    });
  }

  async function submit(input: string) {
    if (!input.trim() || running) return;
    const text = input;
    setNotice(null);
    // Your own budget: your wallet signs (no gas) that the agent may handle this exact text from it.
    let auth: { signature: string; issuedAt: string } | undefined;
    if (!isPublic && mandateId !== undefined) {
      const issuedAt = new Date().toISOString();
      try {
        auth = { issuedAt, signature: await signMessageAsync({ message: agentAuthMessage(mandateId, text, issuedAt) }) };
      } catch {
        setNotice("Sign the request in your wallet to let the agent use your budget.");
        return;
      }
    }
    const userId = nextId.current++;
    const agentId = nextId.current++;
    setMessages((ms) => [...ms, { id: userId, role: "user", text }, { id: agentId, role: "agent", sent: text, items: [], done: false }]);
    setDraft("");
    setRunning(true);
    try {
      const res = await fetch("/api/agent", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, mandateId: mandateId?.toString(), auth }) });
      if (!res.ok || !res.body) {
        const data = await res.json().catch(() => ({}));
        throw new Error(data.error ?? "The agent didn't respond.");
      }
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let nl: number;
        while ((nl = buffer.indexOf("\n")) >= 0) {
          const line = buffer.slice(0, nl).trim();
          buffer = buffer.slice(nl + 1);
          if (!line) continue;
          const msg = JSON.parse(line);
          if (msg.type === "document")
            setMessages((ms) => ms.map((m) => (m.id === userId && m.role === "user" ? { ...m, text: msg.text, from: msg.invoiceId } : m)));
          else if (msg.type === "event") apply(agentId, msg.event as AgentEvent);
          else if (msg.type === "result") updateAgent(agentId, (m) => ({ ...m, result: msg.result as AgentResult }));
          else if (msg.type === "error") updateAgent(agentId, (m) => ({ ...m, error: msg.message as string }));
        }
      }
    } catch (e) {
      updateAgent(agentId, (m) => ({ ...m, error: e instanceof Error ? e.message : "The agent didn't respond." }));
    } finally {
      updateAgent(agentId, (m) => ({ ...m, done: true }));
      setRunning(false);
      budget.refetch();
    }
  }

  const enabled = status.data?.enabled;

  return (
    <main className="shell chat-shell">
      <div className="page-head">
        <div>
          <h1>Agent</h1>
          <p>Paste an invoice. Claude checks it against the chain and its budget, then pays it or tells you why not.</p>
        </div>
        {mandateId !== undefined && (
          <div className="chat-budget">
            {myBudgets.length > 0 ? (
              <select
                className="field budget-pick"
                value={mandateId.toString()}
                onChange={(e) => setPicked(BigInt(e.target.value))}
                disabled={running}
                aria-label="Budget the agent spends from"
              >
                {publicId !== undefined && <option value={publicId.toString()}>Public demo budget #{publicId.toString()}</option>}
                {myBudgets.map((b) => (
                  <option key={b.toString()} value={b.toString()}>
                    Your budget #{b.toString()}
                  </option>
                ))}
              </select>
            ) : (
              <span>
                {isPublic ? "Public demo budget" : "Budget"} <Link href="/budget">#{mandateId.toString()}</Link>
              </span>
            )}
            <span>{limits ? `${fmt(limits[0])} per payment` : "–"}</span>
            <span>{daily ? `${fmt(daily[1])} left today` : "–"}</span>
          </div>
        )}
      </div>

      <section className="card flush chat" aria-label="Conversation">
        <div className="chat-log" aria-live="polite">
          {messages.length === 0 ? (
            <div className="chat-empty">
              {status.isLoading ? (
                <p className="muted">Connecting to the agent…</p>
              ) : !enabled ? (
                <p className="muted">The agent isn&apos;t configured on this server. Set AGENT_PRIVATE_KEY and ANTHROPIC_API_KEY in web/.env.</p>
              ) : (
                <>
                  <p className="muted">
                    Paste an invoice below, or try one of these. Two of them are trying to trick the agent. To bill the agent yourself,{" "}
                    <Link href="/pay/new">create a pay link</Link> to your wallet and send its number here.
                  </p>
                  <div className="hstack">
                    {status.data?.samples && (
                      <button type="button" className="btn secondary" onClick={loadSample} disabled={sampling}>
                        {sampling ? "Creating a pay link…" : "Fresh invoice"}
                      </button>
                    )}
                    {status.data?.examples.map((ex) => (
                      <button key={ex.label} type="button" className="btn secondary" onClick={() => setDraft(ex.text)}>
                        {ex.label}
                      </button>
                    ))}
                  </div>
                </>
              )}
            </div>
          ) : (
            messages.map((m) =>
              m.role === "user" ? (
                <div key={m.id} className="msg user">
                  {m.from && <span className="fine" style={{ alignSelf: "flex-end" }}>Pay link #{m.from}&apos;s published invoice</span>}
                  <pre className="doc">{m.text}</pre>
                </div>
              ) : (
                <AgentMessage
                  key={m.id}
                  m={m}
                  hasExplorer={net.hasExplorer}
                  lookup={client && payBound ? lookup : undefined}
                  onUse={(doc) => setDraft(doc)}
                />
              ),
            )
          )}
          <div ref={endRef} />
        </div>

        <form
          className="composer"
          onSubmit={(e) => {
            e.preventDefault();
            submit(draft);
          }}
        >
          {notice && (
            <div className="notice warn" role="status">
              {notice}
            </div>
          )}
          <textarea
            className="field"
            value={draft}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) {
                e.preventDefault();
                submit(draft);
              }
            }}
            placeholder="Paste the invoice text, or just a pay link number like 6…"
            rows={5}
            disabled={!enabled || running}
            aria-label="Invoice text"
          />
          <div className="between">
            <span className="fine">
              {isPublic ? "Anyone can bill the public budget; the contract caps it." : "Your wallet signs each request (no gas)."} Ctrl+Enter to send.
            </span>
            <button type="submit" className="btn" disabled={!enabled || running || !draft.trim()}>
              {running ? "Agent is working…" : "Send to agent"}
            </button>
          </div>
        </form>
      </section>
    </main>
  );
}

/** Budgets the connected wallet owns whose agent is run by this server's wallet (so the chat can spend them). */
function useMyAgentBudgets(agentWallet: string | undefined, publicId: bigint | undefined): bigint[] {
  const { net } = useNetwork();
  const { address } = useAccount();
  const d = net.deployment;
  const pb = { address: d?.payBound as `0x${string}`, abi: payBoundAbi, chainId: net.chain.id } as const;
  const count = useReadContract({ ...pb, functionName: "mandateCount", query: { enabled: Boolean(d && address) } });
  const ids = Array.from({ length: Number(count.data ?? 0n) }, (_, i) => BigInt(i + 1));
  const mandates = useReadContracts({
    contracts: ids.map((id) => ({ ...pb, functionName: "mandates", args: [id] }) as const),
    query: { enabled: Boolean(address) && ids.length > 0 },
  });
  const mine = ids.flatMap((id, i) => {
    const r = mandates.data?.[i];
    if (r?.status !== "success" || !address) return [];
    const [owner, , , active, , , agentId] = r.result;
    return owner.toLowerCase() === address.toLowerCase() && active && id !== publicId ? [{ id, agentId }] : [];
  });
  const wallets = useReadContracts({
    contracts: mine.map((m) => ({ address: d?.identityRegistry as `0x${string}`, abi: identityRegistryAbi, functionName: "getAgentWallet", args: [m.agentId], chainId: net.chain.id }) as const),
    query: { enabled: mine.length > 0 && Boolean(agentWallet) },
  });
  return mine
    .filter((_, i) => {
      const w = wallets.data?.[i];
      return w?.status === "success" && String(w.result).toLowerCase() === agentWallet?.toLowerCase();
    })
    .map((m) => m.id);
}

function AgentMessage({
  m,
  hasExplorer,
  lookup,
  onUse,
}: {
  m: Extract<Message, { role: "agent" }>;
  hasExplorer: boolean;
  lookup?: (id: bigint) => Promise<string | null>;
  onUse: (doc: string) => void;
}) {
  const r = m.result;
  const mismatchStep = m.items.find((it): it is Extract<Item, { kind: "step" }> => it.kind === "step" && Boolean(it.step.mismatch))?.step;
  return (
    <div className="msg agent">
      <div className="msg-author">PayBound agent</div>
      {m.items.length === 0 && !m.done && <p className="muted thinking">Reading the invoice…</p>}
      <ul className="steps-list">
        {m.items
          .filter((it): it is Extract<Item, { kind: "step" }> => it.kind === "step")
          // The verdict card below already says "Paid" or "Declined"; keep only steps that add something.
          .filter(({ step }) => step.name !== "decline_invoice" && !(step.name === "pay_invoice" && step.tone === "good"))
          .map(({ step }, i) => (
            <li key={i} className={`step-line ${step.tone}`}>
              <span className="step-mark" aria-hidden="true" />
              <div>
                <span>{step.title}</span>
                {step.detail && <span className="step-detail">{step.detail}</span>}
              </div>
            </li>
          ))}
      </ul>
      {r && r.outcome !== "no_decision" && (
        <div className={`verdict-card ${r.outcome === "paid" ? "good" : "bad"}`}>
          <div className="between">
            <strong>{r.outcome === "paid" ? `Paid pay link #${r.invoiceId}` : `Declined${r.invoiceId ? ` pay link #${r.invoiceId}` : ""}`}</strong>
            {r.txHash && hasExplorer && (
              <a href={txUrl(r.txHash)} target="_blank" rel="noreferrer" className="fine">
                View transaction ↗
              </a>
            )}
          </div>
          {r.reason && <p>{r.reason}</p>}
          {r.invoiceId ? (
            <Link className="fine" href={`/pay/${r.invoiceId}`}>
              Open pay link #{r.invoiceId}
            </Link>
          ) : null}
        </div>
      )}
      {m.items
        .filter((it): it is Extract<Item, { kind: "text" }> => it.kind === "text")
        .slice(-1)
        .map((it, i) => (
          <p key={i} className="msg-text">
            <SafeLinks text={it.text} />
          </p>
        ))}
      {m.done && mismatchStep?.invoiceId && lookup && (
        <MismatchHelp invoiceId={mismatchStep.invoiceId} sent={m.sent} lookup={lookup} onUse={onUse} />
      )}
      {m.error && (
        <div className="notice bad" role="alert">
          {m.error}
        </div>
      )}
      {m.done && !r && !m.error && <p className="muted">The agent finished without a decision.</p>}
    </div>
  );
}

/** When the pasted text doesn't match the hash, show what differs from the vendor's published invoice. */
function MismatchHelp({ invoiceId, sent, lookup, onUse }: { invoiceId: number; sent: string; lookup: (id: bigint) => Promise<string | null>; onUse: (doc: string) => void }) {
  const doc = useQuery({ queryKey: ["published-doc", invoiceId], queryFn: () => lookup(BigInt(invoiceId)) });
  if (doc.isLoading) return null;
  if (!doc.data) {
    return (
      <div className="notice">
        The vendor didn&apos;t publish pay link #{invoiceId}&apos;s invoice on chain, so the text has to match their file exactly, every line.
      </div>
    );
  }
  const missing = missingLines(doc.data, sent);
  const extra = missingLines(sent, doc.data);
  return (
    <div className="notice warn">
      <strong>Your text differs from the invoice the vendor published for pay link #{invoiceId}.</strong>
      {missing.length > 0 && <span>Missing: {missing.slice(0, 3).map((l) => `“${l}”`).join(", ")}</span>}
      {extra.length > 0 && <span>Not in the vendor&apos;s invoice: {extra.slice(0, 3).map((l) => `“${l}”`).join(", ")}</span>}
      {missing.length === 0 && extra.length === 0 && <span>The difference is in spacing or punctuation.</span>}
      <span>If you only copied part of it, load the vendor&apos;s exact invoice and send it again.</span>
      <button type="button" className="btn secondary" style={{ alignSelf: "flex-start", marginTop: 6 }} onClick={() => onUse(doc.data!)}>
        Load the vendor&apos;s invoice
      </button>
    </div>
  );
}

const EXPLORER = "https://explorer-test.qday.info/";

/**
 * Renders the agent's reply with [text](url) and bare URLs as links, but only for the Aevum explorer.
 * The reply is shaped by an untrusted invoice, so any other link stays plain text (no phishing links).
 */
function SafeLinks({ text }: { text: string }) {
  const parts: React.ReactNode[] = [];
  const re = /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s)]+)/g;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text))) {
    if (m.index > last) parts.push(text.slice(last, m.index));
    const url = m[2] ?? m[3];
    const label = m[1] ?? (url.includes("/tx/") ? `${url.split("/tx/")[1].slice(0, 10)}…` : url);
    parts.push(
      url.startsWith(EXPLORER) ? (
        <a key={m.index} href={url} target="_blank" rel="noreferrer">
          {label} ↗
        </a>
      ) : (
        m[0]
      ),
    );
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));
  return <>{parts}</>;
}
