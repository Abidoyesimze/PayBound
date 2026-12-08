# PayBound architecture

PayBound lets an AI agent pay invoices in tUSD8 on QDay Aevum testnet without being able to overspend. The limits live in the contract, so even a tricked or buggy agent is stopped there.

```mermaid
flowchart LR
  subgraph People
    O[Owner<br/>funds the agent]
    V[Vendor<br/>creates pay links]
    C[Customer<br/>pays by hand]
  end
  subgraph Off-chain
    A[Claude agent<br/>reads invoice, checks limits]
    W[Web app<br/>pay links, live feed]
  end
  subgraph Aevum testnet
    PB[PayBound]
    ID[ERC-8004<br/>IdentityRegistry]
    REP[ERC-8004<br/>ReputationRegistry]
    T[tUSD8]
  end
  O -- register agent, bind agentWallet --> ID
  O -- openMandate: caps, payees, deposit --> PB
  V -- createInvoice --> PB
  C -- payInvoice --> PB
  A -- checkAgentPayment / agentPay --> PB
  PB -- who may spend? --> ID
  PB -- move funds --> T
  V -- rateAgent --> PB
  PB -- giveFeedback, tag paybound --> REP
  W -. reads events .-> PB
```

## Contracts

| Contract | Role |
|---|---|
| `PayBound` | Invoices (pay links), mandates (agent budgets), enforcement, ratings |
| `IdentityRegistry` | ERC-8004 identity: each agent is an ERC-721; `agentWallet` is the key allowed to act for it, set only with that wallet's signature and cleared on transfer |
| `ReputationRegistry` | ERC-8004 reputation: public feedback with `getSummary` |

QDay has not opened an official ERC-8004 registry on Aevum for this challenge, so PayBound deploys registries that follow the EIP's interface.

## Who can do what

| Action | Who | Checked by |
|---|---|---|
| Create / cancel a pay link | Anyone / its payee | `createInvoice`, `cancelInvoice` |
| Pay a pay link | Anyone, from their wallet or gasless by signature | `payInvoice`, `payInvoiceWithAuthorization` |
| Open a mandate for an agent | Only the agent's ERC-8004 owner | `openMandate` |
| Fund, withdraw, change limits or expiry, approve payees, pause | Mandate owner | `_ownedMandate` |
| Spend from a mandate | Only the agent's current `agentWallet` | `checkAgentPayment` |
| Rate an agent | Only the payee of an invoice that agent paid, once, never the owner | `rateAgent` |

## The rules an agent payment must pass

`checkAgentPayment` returns the first rule that fails; `agentPay` reverts with that reason as `PaymentRefused(reason)`.

1. The mandate is active (the owner's kill switch) and not past its `validUntil`, like a session key's expiry.
2. The agent still belongs to the owner who opened the mandate.
3. The caller is the agent's registered `agentWallet`.
4. The invoice is open and not expired.
5. The payee is approved, if the allowlist is on.
6. The agent isn't frozen by bad ratings.
7. The amount fits the per-payment cap and what is left of today's cap (both after the trust multiplier).
8. The mandate holds enough tUSD8.

## Reputation-bounded limits

After an agent pays, the payee can rate it once (0-100). The rating:

- is published to the ERC-8004 Reputation Registry with tag `paybound`, so anyone can read payment-backed reviews with `getSummary(agentId, [PayBound], "paybound", "")`;
- moves the agent's trust score, an exponential moving average where each new rating counts for 1/4.

| Trust state | Caps used |
|---|---|
| Fewer than 3 ratings | 100% (probation) |
| Score ≥ 80, allowlist on | Owner's ceiling, 100-300% |
| Score ≥ 50 | 100% |
| Score ≥ 25 | 50% |
| Score < 25 | 0%: frozen |

Why it holds up:

- **Every review costs a real payment.** Only the payee of an invoice the agent actually paid can rate it, once per invoice.
- **Boosts need trusted raters.** Limits rise only when the payee allowlist is on. Without it, an agent could pay a sock-puppet payee and get rated up.
- **The owner sets the ceiling.** Reputation can never push limits past the owner's `maxBoostBps`.
- **Failure is safe.** Bad ratings only shrink limits, and the owner can always pause, withdraw or change limits.

## Workflows

**Pay link (person to person).** A vendor calls `createInvoice` and shares the link. The customer pays either way:

- **Gasless (one signature, no tQDAY needed).** The customer signs an EIP-3009 `ReceiveWithAuthorization` for exactly the invoice amount, with nonce `authorizationNonce(invoiceId)`, and a relayer submits `payInvoiceWithAuthorization`. This is the starter kit's pattern: the nonce binds the signature to one invoice, and `receiveWithAuthorization` stops it from being front-run into a plain transfer.
- **Standard.** The customer approves tUSD8 and calls `payInvoice`.

**Agent payment.**
1. The owner registers the agent in `IdentityRegistry` and binds the agent's wallet. The agent's key signs an EIP-712 consent.
2. The owner calls `openMandate` with the caps, approved payees and a deposit.
3. The agent receives an invoice (text or photo). Claude extracts the payee, amount and memo, and matches it to an on-chain invoice.
4. The agent calls `checkAgentPayment`. If the result isn't `None`, it refuses and explains why.
5. The agent calls `agentPay` with the hash of its written reason, anchoring the justification on chain.
6. The vendor rates the agent, and the agent's limits adjust.

## Platform notes

- Aevum testnet: chain 44005, RPC `https://rpc-test.qday.info`, Shanghai EVM (no `MCOPY`/`TLOAD`). Contracts are compiled for `shanghai` with OpenZeppelin 5.1.0, and `make build` runs the kit's opcode check.
- `eth_getLogs` is capped at 1,000 blocks, so the app reads events with the kit's `getLogsChunked`.
- Scripts send legacy (type 0) transactions, as the kit recommends.
- tUSD8: `0x456569838f1d43009A91ebA4263147Afd7233483`, 6 decimals.
