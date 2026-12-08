# PayBound contracts

Foundry project. Targets **Shanghai EVM** (Aevum testnet has no Cancun opcodes), so OpenZeppelin is pinned to v5.1.0 (as in the starter kit) and `via_ir` is on.

| Contract | What it does |
|---|---|
| `src/PayBound.sol` | Pay links (invoices) in tUSD8, agent mandates with per-payment/daily caps, payee allowlist, kill switch, and reputation-bounded limits |
| `src/erc8004/IdentityRegistry.sol` | ERC-8004 Identity Registry (agents as ERC-721, signed `agentWallet`) |
| `src/erc8004/ReputationRegistry.sol` | ERC-8004 Reputation Registry (`giveFeedback`, `getSummary`, ...) |

```sh
forge test                 # unit + fuzz tests
make deploy-aevum ACCOUNT=aevum-deployer   # from the repo root
```
