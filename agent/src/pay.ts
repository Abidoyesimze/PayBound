/**
 * Hand an invoice document (text or image) to the Claude agent.
 *
 *   pnpm --filter agent pay invoices/01-legit.txt
 *
 * Needs ANTHROPIC_API_KEY (or an `ant auth login` profile) and AGENT_PRIVATE_KEY.
 */
import { resolve } from "node:path";
import { handleInvoice } from "./claude-agent";
import { demoMandateId, wallet } from "./onchain";

const file = process.argv[2];
if (!file) {
  console.error("Usage: pnpm --filter agent pay <invoice file>");
  process.exit(1);
}
const agent = wallet("AGENT_PRIVATE_KEY");
const mandateId = demoMandateId();
console.log(`Agent ${agent.account.address}, budget #${mandateId}, invoice ${file}\n`);
const result = await handleInvoice(resolve(file), agent, mandateId);
console.log(`\n${result.outcome.toUpperCase()}${result.reason ? `: ${result.reason}` : ""}`);
if (result.txHash) console.log(`https://explorer-test.qday.info/tx/${result.txHash}`);
