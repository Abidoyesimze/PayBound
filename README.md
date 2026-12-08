# PayBound

**Pay links for people, bounded budgets for AI agents.** A stablecoin payment app on QDay Aevum testnet: invoices payable in tUSD8 (gaslessly, by signature), and AI agents that pay invoices within limits their owner sets. The contract enforces the limits, so even a tricked agent can't overspend. Agents have ERC-8004 identities, and payees rate them after each payment. Good ratings raise an agent's limits, up to a ceiling the owner chose. Bad ratings shrink them, and eventually freeze the agent.

Built for **Aevum Builder Challenge #1** (QDay on DoraHacks). Based on [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, PQA Labs).

> Status: contracts are deployed on Aevum testnet; the agent and the web app are in progress.

## What's in it

| Part | Where | What it does |
|---|---|---|
| `PayBound` | [contracts/src/PayBound.sol](contracts/src/PayBound.sol) | Pay links (standard and gasless EIP-3009), agent budgets with per-payment and daily caps, approved payees, a kill switch, and reputation-bounded limits |
| ERC-8004 registries | [contracts/src/erc8004/](contracts/src/erc8004/) | Identity (agents as ERC-721, with a signed `agentWallet`) and Reputation (`giveFeedback`, `getSummary`), following the EIP interface |
| `@paybound/core` | [packages/paybound/](packages/paybound/) | ABIs, deployed addresses and refusal messages for the app and the agent |
| `@aevum-kit/aevum` | [packages/aevum/](packages/aevum/) | From the starter kit: chain config, tUSD8, EIP-3009 typed data, `getLogsChunked` |
| Web app | [web/](web/) | Next.js app from the starter kit, being adapted to PayBound |
| Architecture | [docs/architecture.md](docs/architecture.md) | Diagram, permissions, the payment rules, workflows |

## Why the agent can't overspend

Every agent payment goes through `checkAgentPayment`, and `agentPay` reverts with the first rule that fails:

1. The budget is active (the owner can pause it at any time).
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
| PayBound | [`0x8c2Ec03a8Dd89A521FE1cdCa1FCbc876b0eA7B0F`](https://explorer-test.qday.info/address/0x8c2Ec03a8Dd89A521FE1cdCa1FCbc876b0eA7B0F) | [`0xbe4c4e…0e04`](https://explorer-test.qday.info/tx/0xbe4c4eac1bb265716cef5b9b06aac25f78a8a8032c5ea0643a42f2dc25110e04) |
| ERC-8004 IdentityRegistry | [`0x2389A18a3409D4B96bBf038Ab2741BdD8c4Ca247`](https://explorer-test.qday.info/address/0x2389A18a3409D4B96bBf038Ab2741BdD8c4Ca247) | [`0x22ab00…ea94`](https://explorer-test.qday.info/tx/0x22ab00110ec949e3c83e552858a2f6bdf679423e0eca9bbc02a127e7b829ea94) |
| ERC-8004 ReputationRegistry | [`0xA13994C9FB29FafdC60d6e31Ca47afFA57F177De`](https://explorer-test.qday.info/address/0xA13994C9FB29FafdC60d6e31Ca47afFA57F177De) | [`0xa79add…1283`](https://explorer-test.qday.info/tx/0xa79addc37c19d7ec769d196bc4b95372833a43a3cd5a8104b26916928f6e1283) |
| tUSD8 (QDay) | [`0x456569838f1d43009A91ebA4263147Afd7233483`](https://explorer-test.qday.info/address/0x456569838f1d43009A91ebA4263147Afd7233483) | |

Deployed at block 5188050 from source commit [`b4bb100`](../../tree/b4bb100) (the contracts haven't changed since). The explorer's verifier isn't working yet, as the starter kit notes, so the source is linked here instead. Build settings: solc 0.8.24, `evm_version = shanghai`, optimizer 200 runs, `via_ir`. Addresses are also in [contracts/deployments/44005.json](contracts/deployments/44005.json), and the broadcast log is in [contracts/broadcast/](contracts/broadcast/Deploy.s.sol/44005/run-latest.json).

## Credits and licenses

MIT licensed. See [LICENSE](LICENSE).

- Based on [Aevum Starter Kit](https://github.com/qday-io/aevum-starter-kit) (MIT, PQA Labs), imported at commit `e87bcff` (see the first commit). From the kit we use `packages/aevum`, `web/`, `examples/`, `tools/check-shanghai.mjs`, the Makefile, CI, `MockUSD8`, `Signing.sol`, and the EIP-3009 gasless pattern from `Checkout.sol`.
- ERC-8004 registries are written from the [EIP-8004 draft](https://eips.ethereum.org/EIPS/eip-8004).
- Third-party libraries and their licenses are in [NOTICE.md](NOTICE.md).
