# Third-party notices

PayBound is MIT licensed (see [LICENSE](LICENSE)) and is based on Aevum Starter Kit (MIT, PQA Labs). It builds on the open-source projects below.
None of their code is copied into this repository: the Solidity libraries are git submodules that keep
their own LICENSE files, and the JavaScript packages are installed from npm.

## Solidity libraries (`contracts/lib`, git submodules)

| Project | Version | License | Source |
|---|---|---|---|
| forge-std | v1.9.6 | MIT or Apache-2.0 | https://github.com/foundry-rs/forge-std |
| OpenZeppelin Contracts | v5.1.0 | MIT | https://github.com/OpenZeppelin/openzeppelin-contracts |

## JavaScript packages (direct dependencies)

| Package | Version | License | Used in |
|---|---|---|---|
| next | 16.4.3 | MIT | web |
| react, react-dom | 19.2.0 | MIT | web |
| @rainbow-me/rainbowkit | 2.2.11 | MIT | web |
| wagmi | 2.19.5 | MIT | web |
| @tanstack/react-query | 5.90.2 | MIT | web |
| viem | 2.57.12 | MIT | web, agent, examples, packages |
| @anthropic-ai/sdk | 1.18.0 | MIT | agent, web (through the agent core) |
| tsx | 4.23.15 | MIT | examples, agent (dev) |
| typescript | 5.9.3 | Apache-2.0 | all (dev) |

## Fonts (bundled by `next/font` at build time)

| Font | License | Source |
|---|---|---|
| Inter | SIL Open Font License 1.1 | https://github.com/rsms/inter |
| Instrument Serif | SIL Open Font License 1.1 | https://github.com/Instrument/instrument-serif |
| JetBrains Mono | SIL Open Font License 1.1 | https://github.com/JetBrains/JetBrainsMono |

Their own dependencies carry their own licenses. To list them all, run `pnpm licenses list` in the repo root.
