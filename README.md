# Sigvara

Anyone can start an AI agent, so how do you know one will pay you, or do the work it is paid for? Sigvara answers in one call: a score built from payments the agent actually settled on chain, and a bond it loses if it is caught cheating.

```ts
import { Contract, JsonRpcProvider } from "ethers";

const abi = ["function isTrusted(address,uint8,uint256) view returns (bool)"];
const provider = new JsonRpcProvider("https://rpc.testnet.arc.io");
const reader = new Contract("0xE7FA0d55f5792E9E552419aFA374dE2FB2Eef0A1", abi, provider);

// Active, a score of at least 40, and a bond of at least 5 USDC.
if (!(await reader.isTrusted(agent, 40, 5n * 10n ** 6n))) throw new Error("not in good standing");
```

No account and no API key. [Check this live agent](https://sigvara.xyz/check?a=0x9d7181C8676fd40E4B31510dC0E573A0C0C2fa11), or paste any address at [sigvara.xyz/check](https://sigvara.xyz/check).

[![sigvara.xyz/check answering for our demo agent: 50 out of 100, read from the chain](docs/img/check-live-agent.png)](https://sigvara.xyz/check?a=0x9d7181C8676fd40E4B31510dC0E573A0C0C2fa11)

## What you get back

That agent is our demo agent, run by our testnet simulation as ERC-8004 agent 897766. On 12 December 2026:

| | |
|---|---|
| Status | Active |
| Score | 50 out of 100: payment volume 20, delivery 13, age 12, community 5 |
| Bond at risk | 5 USDC |
| Payments | 390 settled on chain from 2 to 30 November, from 16 different payers; 302 carry the payer's signed "delivered" |
| `isTrusted(agent, 40, 5 USDC)` | `true` |

Every payment behind the score is [published](https://oracle.sigvara.xyz/evidence/0xb015ce41101a978a5b5a87596092d006aa4714b64271e003d23bdba531a2f557), so you can redo the arithmetic, and [this page](https://sigvara.xyz/epochs?a=0x9d7181C8676fd40E4B31510dC0E573A0C0C2fa11) shows how the score got there. Every one of those payers is a wallet we control, so treat 50 as a worked example, not as outside demand. A score under about 60 says little on its own, and no agent can pass 70 today, since two of the six factors need ERC-8004 feedback that no agent has yet. Read [what a fake score costs](docs/whitepaper.md#53-what-a-fake-score-costs) before you pick a threshold.

## How it works

```mermaid
flowchart LR
  id["Identity<br/>an ERC-8004 agent"] --> pay["Payments<br/>settled on chain"]
  pay --> score["Score, 0 to 100<br/>computed by one oracle,<br/>checked by a second"]
  score --> bond["Bond at risk<br/>slashed if caught cheating"]
```

## Where it stands

- Runs on Arc testnet. We run both oracle operators. On Arc mainnet agents will stake USDC and operators will bond it ([ADR 0015](docs/adr/0015-agent-stake-in-usdc.md), [ADR 0016](docs/adr/0016-operator-bond-in-usdc.md)). The deployment has been [rehearsed on testnet](docs/usdc-rehearsal.md).
- Not audited yet: the [roadmap](docs/roadmap.md#mainnet) puts an external audit before mainnet. To report a problem, see [SECURITY.md](SECURITY.md).
- Slashing has been tested live on testnet: [the drill log](docs/slash-drill-log.md).

## Read more

- [How scoring works](docs/reputation-model.md)
- [How slashing works](docs/overview.md#slashing-model)
- [What you must trust today](docs/whitepaper.md#51-what-you-must-trust-today)
- [Integrate it](https://sigvara.xyz/integrate): the [SDK on npm](https://www.npmjs.com/package/@sigvara/protocol-sdk), a contract call, and a gate for an agent that has to prove who it is
- [Run an operator](oracle/RUNBOOK-second-operator.md)
- [Security](SECURITY.md)
- [The whitepaper](docs/whitepaper.md)
- [The protocol in depth](docs/overview.md): contracts, flows, the SDK, testing and access control
- [Roadmap](docs/roadmap.md), [wiki](https://github.com/RunTimeAdmin/Sigvara/wiki), [status](https://sigvara.xyz/status) and [who builds this](docs/WHO.md)
- Looking for the hosted Countersig platform? It is a separate product: [how they differ](docs/overview.md#this-repo-vs-the-countersig-hosted-platform)

SVR token: the only genuine address is `0xc79298521Ae84e7a43d20E71A2B2A1BB540E889B` on Arc mainnet. Details in [docs/token.md](docs/token.md).

MIT, for the code. Sigvara™ is a trademark, and the license does not cover the name.
