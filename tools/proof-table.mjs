#!/usr/bin/env node
// Writes the README's proof table from agent/proof/44005.jsonl (every transaction the demo scripts and the
// web agent sent on Aevum testnet). Replaces the text between the proof:start and proof:end markers.
//   node tools/proof-table.mjs      (or: pnpm proof)
import { readFileSync, writeFileSync } from "node:fs";

const LOG = "agent/proof/44005.jsonl";
const README = "README.md";
const EXPLORER = "https://explorer-test.qday.info/tx/";

const rows = readFileSync(LOG, "utf8")
  .split("\n")
  .filter(Boolean)
  .map((l) => JSON.parse(l))
  .sort((a, b) => (a.block ?? 0) - (b.block ?? 0));

const short = (h) => `${h.slice(0, 10)}…${h.slice(-4)}`;
const table = [
  "| # | What happened | Block | Transaction |",
  "|---|---|---|---|",
  ...rows.map(
    (r, i) =>
      `| ${i + 1} | ${r.step.replace(/\|/g, "\\|")}${r.status === "reverted" && !/revert/i.test(r.step) ? " (reverted)" : ""} | ${r.block ?? ""} | [\`${short(r.hash)}\`](${EXPLORER}${r.hash}) |`,
  ),
].join("\n");

const readme = readFileSync(README, "utf8");
const start = "<!-- proof:start -->";
const end = "<!-- proof:end -->";
const a = readme.indexOf(start);
const b = readme.indexOf(end);
if (a < 0 || b < a) throw new Error(`README.md needs ${start} and ${end} markers`);
writeFileSync(README, `${readme.slice(0, a + start.length)}\n${table}\n${readme.slice(b)}`);
console.log(`Wrote ${rows.length} transactions to the README proof table.`);
