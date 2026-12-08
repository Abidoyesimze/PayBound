# PayBound

**Pay links for people, bounded budgets for AI agents.** A stablecoin payment app on QDay Aevum testnet: invoices payable in tUSD8 (gaslessly, by signature), and AI agents that pay invoices within limits their owner sets. The contract enforces the limits, so even a tricked agent can't overspend. Agents have ERC-8004 identities, and payees rate them after each payment. Good ratings raise an agent's limits, up to a ceiling the owner chose. Bad ratings shrink them, and eventually freeze the agent.

Built for **Aevum Builder Challenge #1** (QDay on DoraHacks). Based on [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, PQA Labs).

> Status: contracts are deployed on Aevum testnet; the agent and the web app are in progress.

## What's in it

| Part | Where | What it does |
|---|---|---|
| `PayBound` | [contracts/src/PayBound.sol](contracts/src/PayBound.sol) | Pay links (standard and gasless EIP-3009), agent budgets with per-payment and daily caps, an expiry time, approved payees, a kill switch, and reputation-bounded limits |
| ERC-8004 registries | [contracts/src/erc8004/](contracts/src/erc8004/) | Identity (agents as ERC-721, with a signed `agentWallet`) and Reputation (`giveFeedback`, `getSummary`), following the EIP interface |
| `@paybound/core` | [packages/paybound/](packages/paybound/) | ABIs, deployed addresses and refusal messages for the app and the agent |
| `@aevum-kit/aevum` | [packages/aevum/](packages/aevum/) | From the starter kit: chain config, tUSD8, EIP-3009 typed data, `getLogsChunked` |
| Web app | [web/](web/) | Next.js app from the starter kit, being adapted to PayBound |
| Architecture | [docs/architecture.md](docs/architecture.md) | Diagram, permissions, the payment rules, workflows |

## Why the agent can't overspend

Every agent payment goes through `checkAgentPayment`, and `agentPay` reverts with the first rule that fails:

1. The budget is active (the owner can pause it at any time) and hasn't expired.
2. The agent still belongs to the owner who funded it.
3. The caller is the agent's registered ERC-8004 `agentWallet`.
4. The invoice is open and not expired.
5. The payee is on the owner's approved list.
6. The agent isn't frozen by bad ratings.
7. The amount fits the per-payment cap and what's left of today's cap.
8. The budget holds enough tUSD8.

Ratings come only from payees the agent actually paid, one per invoice, and they're published to the ERC-8004 Reputation Registry under the tag `paybound`. Limits can rise only when the approved-payee list is on, so an agent can't boost itself by paying a sock-puppet payee.

## Quickstart

You need Node 22+, pnpm and Foundry.

```bash
git clone --recursive <this repo>
cd PayBound
make install
make check            # build, Shanghai opcode check, unit tests, fork tests against real tUSD8
```

Deploy to Aevum testnet with a keystore (never a raw key in a file):

```bash
cast wallet import aevum-deployer --interactive
make deploy-aevum ACCOUNT=aevum-deployer    # writes contracts/deployments/44005.json, then syncs packages/paybound
```

## Network

| | |
|---|---|
| Chain | QDay Aevum Testnet, ID `44005` |
| RPC | `https://rpc-test.qday.info` (HTTPS only) |
| Explorer | https://explorer-test.qday.info |
| EVM | Shanghai |
| tUSD8 | `0x456569838f1d43009A91ebA4263147Afd7233483` (6 decimals, EIP-2612 and EIP-3009) |
| Test tokens | QDay Discord `/faucet`, or https://faucet.qday.info |

## Deployed on Aevum testnet (chain 44005)

| Contract | Address | Deploy tx |
|---|---|---|
| PayBound | [`0xC8fE39091F04e4cde7D588d5aa089587632A3B07`](https://explorer-test.qday.info/address/0xC8fE39091F04e4cde7D588d5aa089587632A3B07) | [`0xa48239…704f`](https://explorer-test.qday.info/tx/0xa482397d60f91c1defa3d8f77dfa3598ff95f315a344d4852afb17eb3fef704f) |
| ERC-8004 IdentityRegistry | [`0x871259eBa2e148c08e75C5A9e7474b0294714Cf0`](https://explorer-test.qday.info/address/0x871259eBa2e148c08e75C5A9e7474b0294714Cf0) | [`0xab87be…e7d9`](https://explorer-test.qday.info/tx/0xab87be93f7b4da83889f0c84bd7e2c3912f7fe7927aa3d2f17b952364132e7d9) |
| ERC-8004 ReputationRegistry | [`0x0208844fBFbD40152AA1F93EFfF3862408f11f89`](https://explorer-test.qday.info/address/0x0208844fBFbD40152AA1F93EFfF3862408f11f89) | [`0x21605b…3466`](https://explorer-test.qday.info/tx/0x21605b89cc7e07e05b2c6761d46991a31e0f221e9834d17d8277a50900093466) |
| tUSD8 (QDay) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) | |

Deployed at block 5188378 from source commit [`0716f79`](../../tree/0716f79). The explorer's verifier isn't working yet, as the starter kit notes, so the source is linked here instead. Build settings: solc 0.8.24, `evm_version = shanghai`, optimizer 200 runs, `via_ir`. Addresses are also in [contracts/deployments/44005.json](contracts/deployments/44005.json), and the broadcast log is in [contracts/broadcast/](contracts/broadcast/Deploy.s.sol/44005/run-latest.json).

## Credits and licenses

MIT licensed. See [LICENSE](LICENSE).

- Based on [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, PQA Labs), imported at commit `e87bcff` (see the first commit). From the kit we use `packages/aevum`, `web/`, `examples/`, `tools/check-shanghai.mjs`, the Makefile, CI, `MockUSD8`, `Signing.sol`, and the EIP-3009 gasless pattern from `Checkout.sol`.
- ERC-8004 registries are written from the [EIP-8004 draft](https://eips.ethereum.org/EIPS/eip-8004).
- Third-party libraries and their licenses are in [NOTICE.md](NOTICE.md).
