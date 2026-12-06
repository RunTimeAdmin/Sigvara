# Sigvara roadmap

As of 6 December 2026. This is the one list of what comes next. The [launch checklist](launch-checklist.md) holds the detail of each mainnet gate, and [section 8 of the whitepaper](whitepaper.md#8-roadmap) keeps the reasoning behind the main steps.

**The goal:** someone outside the team accepts or refuses an agent in production because of its Sigvara score, on mainnet.

**The number to watch:** outside consumers, meaning independent callers that act on a score in production. Today it is 0. Integrations the team runs do not count.

**The order:** each step comes after what it depends on, and dates appear only where they are real. The adoption and mainnet tracks run side by side, and neither waits for the other.

## Adoption

| Step | Finished when |
|---|---|
| Payer outcomes for Base payments are built ([ADR 0009](adr/0009-payments-on-base.md), section 7), and Base Sepolia has counted on both operators since 7 November. Plain transfers and their signed outcomes went through, from a key and from a smart wallet ([simulation.md](simulation.md)). Next, the same from Wallet MCP | A Wallet MCP x402 payment on Base Sepolia is credited by both operators, and a payer outcome signed on Base is accepted by both |
| A read-only Sigvara plugin for Coinbase's Wallet MCP, once a score describes payments those agents can make | Submitted to `coinbase/agents` |
| Scores posted to the ERC-8004 registries on Base as well as Arc, the other follow-up [ADR 0009](adr/0009-payments-on-base.md) names, so an agent on Base reads them where it already looks. One more chain for the publisher, and its signer's policy, with no new contract | A score Sigvara posted is live in the Reputation Registry on Base Sepolia |
| Design partners | One outside team has agreed to gate on a score |
| The first outside gate in production | Outside consumers reads 1, and [/integrate](https://sigvara.xyz/integrate) says so |
| Use the partner's numbers: real job sizes set how large a job a bond should back, and the spread of scores on [/status](https://sigvara.xyz/status), measured since 13 November but over simulated agents so far, starts to describe agents in real use | The ratio is chosen from real data |

## Mainnet

| Step | When |
|---|---|
| The adversarial [slash drill](slash-drill.md) | Done, 24 November 2026: every prediction held ([log](slash-drill-log.md#the-adversarial-drill)) |
| The staking half of the contract upgrade | Done, 24 November 2026: staking runs `4e8c56b`, with a new `SigvaraReader` ([arc.md](arc.md#implementation-history)) |
| Testnet roles to a Safe and a timelock. Upgrades then wait 48 hours, so this follows the staking upgrade | Next |
| An ADR on who rules a contested negative outcome | Done, 9 November 2026: [ADR 0011](adr/0011-who-rules-negative-outcomes.md) |
| A limit on operators' total epoch spend, and the reads an unstaked registration adds | Done, 10 November 2026: an epoch sends at most `MAX_WRITES_PER_EPOCH` proposals, and an agent below the minimum stake is left out of the reads until a log names it ([#274](https://github.com/RunTimeAdmin/Sigvara/pull/274)). Both operators have run it since 11 November |
| SVR launch through Tolly (checklist phase 3) | Done, 9 November 2026: the address is in [token.md](token.md) |
| Agent stakes and oracle bonds in USDC on Arc mainnet ([ADR 0015](adr/0015-agent-stake-in-usdc.md), [ADR 0016](adr/0016-operator-bond-in-usdc.md)) | Done, 1 December 2026: 5 USDC and 1,000 USDC, the deploy scripts refuse anything else there, and the deployment was [rehearsed on Arc testnet](usdc-rehearsal.md) the same day |
| Arc testnet moves to USDC too: a new staking and bond registry, with both operators first on the version that follows a repointed stake view ([#391](https://github.com/RunTimeAdmin/Sigvara/pull/391)) | After the simulation ends on 9 December 2026 |
| External audit, and fixing what it finds (phase 2) | Next, now that testnet runs the code it will read |
| Registries on Arc mainnet with agent stakes and oracle bonds in USDC, mainnet keepers, pinned operators (phase 4) | After the audit's fixes |

Mainnet launches with payer outcomes positive only, as [ADR 0006](adr/0006-payer-signed-outcomes.md) allows. Arc testnet operators have taken a payer's "not delivered" since 11 November 2026 and hold it 7 days for the agent to refund ([ADR 0011](adr/0011-who-rules-negative-outcomes.md)). On mainnet, non-delivery cannot ground a slash (A3 in [ADR 0010](adr/0010-what-can-be-slashed.md)) until its operators take negatives too.

## After usage

| Step | What starts it |
|---|---|
| An arbiter beyond the committee for a contested negative. Today a full refund within 7 days is the agent's only answer ([ADR 0011](adr/0011-who-rules-negative-outcomes.md)) | A partner needs recourse, and x402's escrow and delivery-receipt work has settled enough to fit |
| Epoch fees on | Real volume (checklist phase 5) |
| The reward distributor, then staking rewards | Mainnet, then treasury inventory |
| A bond review | Any trigger in checklist phase 6, such as 250 active agents |
| Operators run by independent parties, then a drill with a dishonest primary | Someone outside will run one, and what an operator is paid in its first month is settled |

## Candidates

Ideas with a place on the list but no work under way. Each moves up when its event happens.

| Idea | What starts it | Smallest first step |
|---|---|---|
| Proof of personhood for reviewers | A partner asks for it, or real outside reviewers exist | An ADR: reviewers proven to be one person count as one cluster. Oracle side, one provider, opt-in |
| Solana payments | A partner has payers there | The same pattern as ADR 0009: read payments directly, with no bridge |
| Bond-based eligibility tiers | A partner's job sizes | Docs only. `isTrusted(agent, minScore, minBond)` already does it |
| Validations of single payments or jobs in the ERC-8004 Validation Registry. The score itself has answered requests there on Arc testnet since 29 November 2026 ([ADR 0014](adr/0014-answer-erc8004-validation-requests.md), [integration guide](integration.md#the-score-in-the-erc-8004-validation-registry)) | A partner or a registry user asks | Publish CounterAudit validations, or answer a request that names one payment on the same validator (ADR 0014, option F) |
| Evidence bundles, and a `payment_verified` status in the SDK | An integrator wants to re-verify old roots | An ADR on what a bundle holds |
| Bonded score challenges: anyone who posts a bond can contest a proposed score during its 6-hour window, and is paid if the contest holds. Today only the committee can reject a proposal, and the checker that recomputes it is run by the team too | Outside consumers reaches 1, or a wrong score is finalized that the checker missed | An ADR on the challenger's bond, who rules a contest, and where a reward comes from. It touches the committee's sole power to reject ([ADR 0005](adr/0005-governance-and-emergency-powers.md)) and the rule that nobody profits from a slash |

## How a new idea gets on this list

It has to answer five questions:

1. **Whose problem is it?** A named user or a measured attack, not a category.
2. **What changes?** What does an integrator's gate see differently?
3. **Which accepted decision does it touch?** Amend that first, or reshape the idea.
4. **What is the smallest version?** Can it run without a new contract?
5. **What starts it?** An event, not a date.

An example, proof of personhood:

1. A party that builds five reviewers once can point them at any number of its own agents, as the header of [`oracle/reviewers.js`](../oracle/reviewers.js) says. Nobody outside is doing this yet.
2. Up to 25 points of External Trust. Reaching all 25 would need some proven reviewers, or an opt-in changes nothing.
3. Vouching for newcomers touches [ADR 0010](adr/0010-what-can-be-slashed.md), under which a Sybil fleet that breaks no rule is not slashable, and section 1 of the whitepaper, so it stays out. Counting reviewers once touches neither.
4. It runs in the oracle, with no verifier or nullifier contract. A nullifier scoped to each agent would let one person back a whole fleet, so it needs one scope for all of Sigvara, with the agent bound in the proof's message. That makes one person's agents linkable, which is why it is opt-in. Proofs still need a public place both operators read at the snapshot.
5. A partner asks, or real outside reviewers exist.
