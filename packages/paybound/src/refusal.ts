/** Mirrors PayBound.Refusal. Index = on-chain enum value. */
export const REFUSALS = [
  { code: "None", message: "Payment allowed" },
  { code: "MandateInactive", message: "The owner has paused this budget" },
  { code: "NotAgentWallet", message: "Caller is not the agent's registered ERC-8004 wallet" },
  { code: "AgentOwnerChanged", message: "The agent changed hands since the budget was opened" },
  { code: "InvoiceNotOpen", message: "Invoice is already paid, cancelled or unknown" },
  { code: "InvoiceExpired", message: "Invoice has expired" },
  { code: "PayeeNotApproved", message: "Payee is not on the owner's approved list" },
  { code: "OverPerPaymentCap", message: "Amount is above the per-payment limit" },
  { code: "OverDailyCap", message: "Amount would exceed today's limit" },
  { code: "InsufficientBalance", message: "Budget does not hold enough tUSD8" },
  { code: "AgentFrozen", message: "Agent is frozen after poor ratings from payees" },
  { code: "MandateExpired", message: "The budget's time window has ended" },
] as const;

export type RefusalCode = (typeof REFUSALS)[number]["code"];
export const describeRefusal = (index: number) => REFUSALS[index] ?? { code: "Unknown", message: `Unknown refusal ${index}` };
