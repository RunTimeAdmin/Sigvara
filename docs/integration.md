# Integrating Sigvara

For contracts and services that need to decide whether to deal with an agent. To register an
agent, see the [quickstart](quickstart.md). For how the score is built, see the
[reputation model](reputation-model.md).

## The short version

```solidity
import {ISigvaraReader} from "sigvara/src/interfaces/ISigvara.sol";

ISigvaraReader sigvara = ISigvaraReader(READER); // on Arc testnet, 0xE7FA0d55f5792E9E552419aFA374dE2FB2Eef0A1

require(sigvara.isTrusted(agent, 40), "agent not in good standing");
```

`isTrusted(agent, minScore)` is true when the agent is Active, the bond it holds now meets the
staking contract's current minimum, and its spendable score is at least `minScore`. It takes
the agent's address, so there is no didHash to derive first. The bond is read at call time
because status is stored: if the minimum is raised, an agent admitted at the old one stays
Active and keeps its score while holding less than the new one asks, and `isTrusted` stops
returning true for it until it tops up. `trust(agent).collateralized` reports the same check.
`SigvaraReader` is a small stateless contract that reads the three registries. See
[Deploying a reader](#deploying-a-reader).

## Which read to use

| You want | Call | Notes |
|---|---|---|
| A yes or no | `reader.isTrusted(agent, minScore)` | Status, current bond and score together |
| A yes or no that also asks for a larger bond | `reader.isTrusted(agent, minScore, minBond)` | `isTrusted`, and the bond held now is at least `minBond`. It can only ask for more than the minimum |
| A yes or no that refuses a stale score | `reader.isTrustedFresh(agent, minScore, maxAgeSeconds)` | `isTrusted`, and the score was proposed no more than `maxAgeSeconds` ago. See [How old the score is](#how-old-the-score-is) |
| The standing behind it | `reader.trust(agent)`, or `trustByDid(didHash)` | One struct, described below |
| One registry fact | the interfaces in `src/interfaces/ISigvara.sol` | Keyed by didHash, from `computeDidHash(agent)` |
| An off-chain service that wants proof the caller controls the agent | `SigvaraGate` in the SDK | Challenge and response, then Active status, the bond held now against the current minimum, and the spendable score; with `maxScoreAgeSeconds`, the score's age too, and with `minBond`, a larger bond. See the [README](overview.md#refusing-work-to-an-agent-without-standing) |
| An off-chain client about to pay or hire an address | `SigvaraTrustCheck` in the SDK, or `sigvaraX402Fetch` around an x402 client | The same rule without the proof. See the [SDK README](../packages/sdk/README.md#before-paying-or-hiring-sigvaratrustcheck) |

## Getting the interfaces

`src/interfaces/ISigvara.sol` imports nothing and is MIT licensed, so either copy that one
file into your project or install this repository as a dependency:

```bash
forge install RunTimeAdmin/Sigvara
# remappings.txt
sigvara/=lib/Sigvara/
```

It declares `ISigvaraIdentity`, `ISigvaraReputation`, `ISigvaraStaking` and `ISigvaraReader`.
Point them at the registry proxy addresses in `deployments/<chainId>.json`. The proxies do not
move, though the code behind them does.

## What `isTrusted` checks

1. The agent is registered and its status is Active. An agent becomes Active when its bond
   reaches `minimumStake`. It stops being Active when its operator suspends it, when a slash
   proposal is opened against it, or when it is slashed.
2. The bond it holds now meets the staking contract's current `minimumStake`.
3. Its spendable score is at least `minScore`.

It does not ask for more stake than that minimum. If a job is worth more than you would trust the minimum
stake for, `isTrusted(agent, minScore, minBond)` adds a floor of your own, in the stake token's
units: USDC's 6 decimals on mainnet and on the current testnet contracts ([what the stake is for](token.md#why-the-stake-and-the-bond-are-in-usdc)). A `minBond` under the current minimum still needs the minimum, and an amount queued for
withdrawal does not count toward it. The status is stored, so an agent that was Active when
governance raised `minimumStake` stays Active until something else changes its status;
the second check is what makes `isTrusted` false for it until it tops up, and the oracle
cannot write a new score for an agent that sits below the minimum.

### Why not call `meetsThreshold` directly

`SigvaraReputation.meetsThreshold(didHash, n)` compares the spendable score with `n` and
nothing else. A suspended agent keeps its score, so it passes. At `n = 0` every address
passes, including ones that were never registered. An agent that holds less than a raised
minimum stake passes too, because the score does not move when the minimum does. `isTrusted`
adds the status check and the current bond.

## The `Trust` struct

`reader.trust(agent)` never reverts for an unknown address.

| Field | Meaning |
|---|---|
| `registered` | False if the address was never registered. Every other field is then zero. |
| `status` | `Active`, `Suspended`, `Slashed` or `PendingBond`. Meaningful only when `registered`. `Active` is the zero value, which is why `registered` exists. |
| `active` | `status == Active`. |
| `score` | The spendable score, 0 to 100. This is what thresholds compare. |
| `earned` | The score as computed, before maturity. `score` never exceeds it. |
| `stake` | Bond held for the agent, in the bond token's units. Excludes any amount queued for withdrawal. |
| `slash` | Where the latest slash proposal stands: `None`, `Pending`, `Disputed`, `Executed` or `Cancelled`. |
| `collateralized` | The bond held now meets the staking contract's current minimum. `active` is a stored status and does not change when the minimum is raised, so an `Active` agent can hold less than the minimum asks. `isTrusted` requires this. |
| `scoreUpdatedAt` | When the oracle proposed the score now in force, or zero if there has never been one. Nothing decays a score on chain, so one left over from an oracle outage keeps its old time here. See [How old the score is](#how-old-the-score-is). |

### Spendable and earned score

A new score is not spendable at once. A rise is released at `maturityRatePerDay` points a day,
a fall applies immediately, and a handover to a new operator restarts the release. So `score`
can sit below `earned` for a while after an increase. Gate on `score`. Show both if you want
people to see that an agent is rising.

The score also moves with time alone, so no event announces some changes. Poll `trust()` for
the current number and use events to learn when to look again.

## How old the score is

Nothing on chain ages a score. The oracle writes one each epoch it changes, and an unchanged one again once its last write is 12 hours old; if it stops, or proposals are
paused (ADR 0005), the last score stays as it was and `isTrusted` keeps answering from it. For a
gate that is the difference between "this agent is in good standing" and "this agent was in good
standing the last time anyone looked". `trust(agent).scoreUpdatedAt` is when the oracle proposed the
score now in force, and `isTrustedFresh(agent, minScore, maxAgeSeconds)` is `isTrusted` plus a limit on
that age. It fails closed: an agent that has never been scored is not fresh at any age, and a score older
than the limit is refused with no other change. It counts from the proposal and not the finalize
because anyone can finalize at any time after the window, so a score left behind by an oracle that
stopped cannot be made to read as new by finalizing it late.

Choose the age against how often a live oracle writes. A proposal goes live when the next one is
made, so a healthy agent's score is two proposals' spacing old just before the next one lands. On
mainnet the primary proposes once a day and a proposal finalizes after the 6 hour score challenge
window, so that is about two days, and older when an epoch runs late. Three days tolerates one late
epoch; a shorter limit shows a missed one sooner and turns a late one into refusals; a much longer
one is the stale read this replaces. On Arc testnet the oracle runs hourly and the window is also 6
hours, so a score that keeps changing is proposed 6.4 to 7.4 hours apart (measured 5 November 2026) and reaches about 15
hours old, and one that does not is proposed again once its last write is 12 hours old (`SCORE_REFRESH_HOURS`, half a day) and reaches about 20. A day is a sensible limit. If you read `trust()` and apply your
own limit, compare `scoreUpdatedAt` with `block.timestamp`. A score that is current still moves
with maturity, so freshness answers when it was proposed, not whether it is still rising.

## What can change under you

A consumer of the Reader trusts the parties that govern the registries, and should know which of their powers move an answer without warning. The detail is in [ADR 0005](adr/0005-governance-and-emergency-powers.md).

This is the mainnet design. On Arc testnet today one deployer key holds both the admin and the upgrader role, with no Safe and no timelock, so a parameter change or an upgrade there comes with no notice.

- **Parameters, at once.** The admin Safe sets the minimum stake, the challenge and unbonding periods, the score window and the maturity rate. All but the minimum stake sit between a floor and a ceiling; the minimum stake only has to be above zero. A raised minimum stake makes `isTrusted` false for an agent that holds less, immediately.
- **Standing, through a slash.** The committee files a slash. It executes after the challenge period unless the operator disputes it, in which case the admin Safe rules, or the admin Safe vetoes it. A slashed agent is terminal: `isTrusted` is false for good.
- **Code, after 48 hours.** Upgrades and the wiring between registries go through a timelock, and its delay is the public notice. Watch the timelock if you cannot accept a change in behaviour.
- **Inflows, for up to three days.** A guardian can pause registrations, stake deposits, score proposals and bond deposits. Reads, exits, slashes and finalization carry on, so a pause shows up as a score that stops moving, which `isTrustedFresh` catches.
- **Scores, from an oracle the project runs today.** A proposal waits out a challenge window the committee can use to reject it, and a second operator re-scores each one and logs a divergence. Both are run by the same party, so that is a check on mistakes and not an independent source.

## Patterns

- **Gate at entry.** `isTrusted` at the point where the agent asks for something. The example
  in [`examples/gated-marketplace`](../examples/gated-marketplace/GatedMarketplace.sol) does
  this in `list`.
- **Keep the gate honest.** Standing changes after entry. Offer a way to re-check or remove
  anyone who no longer qualifies, as `delistIfUntrusted` does there, instead of trusting what
  was true when they arrived.
- **Soft signal.** Rank by `score` and show `stake`. More bond means more to lose, which is not
  the same as more trustworthy.
- **Slash proceedings.** `Pending` or `Disputed` means the committee has accused the agent and
  the proceeding is open. It is an allegation and not a verdict, and the agent is suspended
  meanwhile. `Executed` is final. `Cancelled` records a proposal that was dropped.
- **Exits.** An operator can queue a withdrawal while the agent stays Active. The queued amount
  stays slashable until it is claimed, but the agent is leaving. `getPendingWithdrawal` on the
  staking registry reports it.
- **Handovers.** `operatorTransferCount` and `operatorChangedAt` on the identity registry show
  whether an agent has changed hands. It is reported and not scored, so what a frequently traded
  identity is worth is your call.

## Showing it to people

Show the facts and the date they were read:

> Score 47 of 100, rising to 62 · Bond 10,000 · No slash proceedings · Read at block 1,234,567

Avoid wording that claims more than the data does: "Trusted by Sigvara", "Verified safe",
"Audited", "Insured", "Guaranteed". Next to the score, one line is enough:

> An oracle computes the score from payments verified on chain, outcomes reported for those payments
> and the other signals in the reputation model. A bond stands behind it that a committee can
> slash. It is not an audit, insurance or a guarantee.

Some factors read zero until an agent has linked an ERC-8004 identity
([below](#linking-an-erc-8004-identity)), so check the current reachable maximum in the [reputation model](reputation-model.md) before you pick a threshold.
The protocol's current status, including what has and has not been audited, is in the README
under "Where it stands".

## Linking an ERC-8004 identity

External Trust, 25 of the 100 points, is read from the feedback on an agent's ERC-8004
identity, and is zero until the two are linked. The agent links them on chain, with no
credential and nothing sent to an oracle. From the wallet that owns the ERC-8004 agent, which
must be the Sigvara agent's operator, set its `sigvara` metadata key to the agent's didHash:

```bash
cast send <ERC-8004 identity registry> "setMetadata(uint256,string,bytes)" <8004 agent id> sigvara <didHash> --rpc-url <rpc> --account <operator>
```

The didHash is `computeDidHash(agent)` on Sigvara's identity registry. On Arc testnet the
ERC-8004 identity registry is `0x8004A818BFB912233c491871b3d84c89A494BD9e` and Sigvara's is
`0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd` ([deployments/5042002.json](../deployments/5042002.json)).

Two things make the claim count. The Sigvara agent must already have bonded when the key is set
(its first bond, the block it became `Active`), and its operator must have owned the 8004 agent
since a block before the one the key is set in. So set the key after the agent's first bond, in a
transaction of its own after the 8004 agent is minted, not in the `register` call that mints it. A claim that fails either test is never read again; setting the
key once more, correctly, makes a new one.

An oracle finds the link at its next epoch if it has `EXTERNAL_LINK_FROM_BLOCK` set and its
ERC-8004 registry is on the chain it scores, and the link applies from the next daily snapshot,
the start of the next UTC day. `GET /score/:didHash` then
returns the 8004 agent id as `erc8004AgentId`. The link lasts while the key still holds the
didHash and the operator still owns the 8004 agent: setting the key to anything else, or
transferring the NFT, ends it from the next snapshot. Linking makes the feedback readable, not
countable: it counts only from the reviewers the
[reputation model](reputation-model.md#external-trust-25-pts) accepts.

## The score in the ERC-8004 Validation Registry

A linked agent can also have its score answered in the ERC-8004 Validation Registry, where a
contract or a client that reads ERC-8004 already looks
([ADR 0014](adr/0014-answer-erc8004-validation-requests.md)). From the wallet that owns the 8004
agent, or an operator it approved, open one request naming SigvaraValidator:

```typescript
import { requestValidation, ARC_TESTNET_VALIDATION } from '@sigvara/protocol-sdk';

const { requestHash } = await requestValidation(ownerWallet, agentId, ARC_TESTNET_VALIDATION);
```

Sigvara answers the first request an agent opens naming SigvaraValidator, with the spendable
score of the Sigvara agent it is linked to, tagged `sigvara`. It keeps the answer current: a
changed score at most once a UTC day, a slash's zero at once, and an unchanged score again every
7 days. An agent that is not linked yet is answered once it links. When the link ends, or moves
to a newer 8004 agent of the same operator, the answer is retired: 0, tagged `sigvara-unlinked`.
A second request would never be answered, so `requestValidation` refuses when the agent has
asked already. Without the SDK, `validationRequestFile(agentId, deployment)` gives the
`requestURI` and `requestHash` for `validationRequest(validator, agentId, requestURI, requestHash)`.

To read the answer, `readValidation(provider, agentId, ARC_TESTNET_VALIDATION)` returns
`answered` with the score and its `lastUpdate`, `retired`, or `none`. From a contract, read
`keptRequest(agentId)` on SigvaraValidator, then `getValidationStatus` of that request on the
registry, which costs the same however many requests the agent has opened. Check that the
request is not zero, that the status names the agent, SigvaraValidator and the tag `sigvara`,
and that `lastUpdate` is recent enough for you, such as within 8 days.
`getSummary(agentId, [validator], "sigvara")` returns a count of 1 and the same score, but it reads
every request the agent has opened.

On Arc testnet the Validation Registry is `0x8004Cb1BF31DAf7788923b405b754f57acEB4272` and
SigvaraValidator is `0x66A2F051C32CD897082840fe3bae59Df3833c263`
([deployments/5042002.json](../deployments/5042002.json)). Sigvara's own ERC-8004 registration,
agent 897764, names the validator under the metadata key `sigvaraValidator`.

## Events

Re-read an agent's standing when one of these fires for its didHash.

| Registry | Event | What changed |
|---|---|---|
| Reputation | `ReputationUpdated(didHash, totalScore, timestamp, evidenceRoot)` | A new score was finalized |
| Reputation | `ReputationZeroed(didHash)` | The agent was slashed and its score cleared |
| Reputation | `ScoreProposed`, `ScoreRejected` | A score entered its challenge window, or was rejected. The live score is unchanged until `ReputationUpdated`. |
| Identity | `AgentStatusUpdated(didHash, newStatus)` | The agent became Active, Suspended or Slashed |
| Identity | `OperatorTransferred(didHash, from, to)` | The agent changed hands, and score release restarts |
| Staking | `StakeDeposited`, `WithdrawalInitiated`, `WithdrawalClaimed` | The bond changed |
| Staking | `SlashInitiated`, `SlashDisputed`, `SlashCancelled`, `SlashExecuted` | A slash proceeding opened, moved on, was dropped, or settled |

## Parameters worth showing

So people can see the rules and not only the result:

| Getter | Registry | Meaning |
|---|---|---|
| `minimumStake()` | Staking | Bond an agent needs to become Active |
| `challengePeriod()` | Staking | Seconds an operator has to dispute a slash |
| `unbondingPeriod()` | Staking | Seconds a withdrawal queued from now waits. A withdrawal already queued keeps the period it was queued under: `getPendingWithdrawal(didHash)` returns its fixed claim time |
| `maturityRatePerDay()` | Reputation | Points of earned score released per day |
| `challengeWindow()` | Reputation | Seconds a proposed score stays open to challenge |

## Deploying a reader

`SigvaraReader` has no proxy, no roles and nothing to initialize. Its constructor takes the
identity, reputation and staking proxy addresses and keeps them as immutables. Nothing in the
protocol reads from it, so deploying or replacing one carries no protocol risk. Arc testnet
already has one, at `0xE7FA0d55f5792E9E552419aFA374dE2FB2Eef0A1`. To point at different registries, deploy another.

```bash
DEPLOYER_PRIVATE_KEY=... IDENTITY_ADDRESS=... REPUTATION_ADDRESS=... STAKING_ADDRESS=... \
SMOKE_AGENT=<a registered agent> \
forge script script/DeployReader.s.sol --rpc-url $RPC --broadcast -vvvv
```

`SMOKE_AGENT` is optional. When set, the script reads that agent's standing through the new
reader and fails if it cannot, which exercises every registry call and would expose a proxy
running older code than the interfaces expect. Registry addresses, and the reader's, are in
`deployments/<chainId>.json`. If a registry upgrade ever changes
a function the reader calls, deploy a new reader.

A reader built from the current source reads the slash state with staking's `slashState`, which
copies one field where `getSlashProposal` copied the whole proposal and its evidence. A staking
proxy running code from before that view cannot answer it, and every `trust` call for a
registered agent would revert, so deploy such a reader only after staking is upgraded, with
`SMOKE_AGENT` set. The two earlier Arc testnet readers, `0x99B15D0a2cdaf8610D3fBa6C7c0ed2D48b34fa17` and `0x2921b4eE879CdF5793FA273BbDc4E7dF01ABcef8`, still answer, but they read the stake and slash state from the SVR staking contract retired on 12 December 2026 and the status and score from the live registries, so they can call an agent trusted that has not bonded again in USDC. Use the current reader.

## Example

[`examples/gated-marketplace/GatedMarketplace.sol`](../examples/gated-marketplace/GatedMarketplace.sol)
lists only trusted agents, lets anyone remove one that stops qualifying, and exposes the live
`Trust` struct for a frontend. It is illustrative and unaudited.
[`test/GatedMarketplace.t.sol`](../test/GatedMarketplace.t.sol) runs it against the real
registries.
