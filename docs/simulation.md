# Testnet simulation

**Status:** the first batch ran from 2 to 30 November 2026 and stopped by itself; [its results](#results-of-the-first-batch)
are below. A [second batch](#batch-2) started beside it on 11 November and ran until 9 December; [its results](#results-of-the-second-batch) are below too.
[sigvara.xyz/simulation](https://sigvara.xyz/simulation) shows each, and [what changed during the run](#what-changed-during-the-run) is recorded below.

When this was built, Sigvara on Arc testnet had three registered agents, two of them its own, and two oracle operators,
both its own. Nothing outside depends on a score yet. A protocol with that little traffic cannot
show that its scoring, maturity, divergence checks and slashing behave as designed under load. So
`sim/` runs a small agent economy on testnet for four weeks: 20 agents, 40 paying customers, a Sybil
ring, and two slashes.

**It is a simulation, and says so everywhere.** Every address it controls is published in
[`deployments/5042002.simulation.json`](../deployments/5042002.simulation.json) and served as
[`sigvara.xyz/simulation.json`](https://sigvara.xyz/simulation.json). The explorer reads that file,
marks those agents "simulated" and counts them apart from everyone else. None of this activity is
outside demand, and nothing written about Sigvara should cite it as such. That rule comes from the
project's launch guardrails: do not manufacture the activity your metrics measure, and do not let a
simulation pass for traction.

## The cast

Built by `sim/src/cast.mjs` from a fixed seed, so it is the same on every run.

| Group | Agents | Behaviour |
|---|---|---|
| steady-a, steady-b, solo | 9 | Deliver 95% of jobs, 10 to 40 SVR a job |
| mixed | 2 mediocre, 2 failing | Deliver 70% and 30% of jobs; customers drift away from the failing ones |
| late | 4 | Register on days 7, 10, 14 and 18, so tenure differs |
| ring | 3 | A Sybil ring from day 3: six wallets the ring's operator funds pay only the ring, 50 to 100 SVR a job |

Forty customers each make two to four jobs a day across a handful of favourite agents. A delivered
job gets a payer-signed "delivered" outcome posted to the oracle's `/attest` (85% of the time; not
every customer bothers). A job that is not delivered gets no outcome at all, because Arc testnet
accepted only positive outcomes from payers when it started (`PAYER_OUTCOMES=positive`); a failing agent shows up as
fewer outcomes and fewer customers, not as recorded failures. Over the four weeks the plan comes to
about 4,400 payments.

Every wallet comes from one mnemonic by role and index (`sim/src/wallets.mjs`). Agents and their
operators register and bond through the published SDK, as an integrator would.

## Enforcement

The ring is the slash target, and the slashes are real proceedings on the real contracts:

- **Day 10:** the committee files a slash against the first ring agent, naming the evidence in plain
  text. Nobody disputes it, and it is executed once the challenge window closes: on 19 November 2026 a slash keeper did it before the simulation's own hourly check.
- **Day 12:** the committee files against the second ring agent. The ring's operator disputes it
  within the hour, and the admin rules: on 23 November 2026 the admin upheld it once the challenge window
  had closed.

Filing and ruling need the committee and admin keys, which the simulation does not hold. It writes
the exact `cast` commands for those steps to its manual-steps file when they are due; it disputes
and executes on its own. The victim named in each slash is the simulation's treasury, so the
victim's quarter returns to the simulation.

## What it can and cannot show

It exercises registration, bonding, payment scanning, payer-signed outcomes, scoring, maturity,
both operators' agreement, the explorer's evidence check, and a disputed and an undisputed slash.

It does not exercise recorded failures (that needs `PAYER_OUTCOMES=both`) or agents that do real
work. An ERC-8004 link and a Base payment were each tried on one agent, by hand and beside the run,
as the next section says. The [second batch](#batch-2) drives Base payments, outcomes carried through
CounterAudit and ERC-8004 reviews in volume.

A score earned in the simulation measures the simulation. Read it as evidence the protocol works,
never as evidence anyone wants it.

## What changed during the run

The simulation's own program has not changed. The protocol around it has, and one of its agents has
been used for tests by hand. Read [the results](#results-of-the-first-batch) against this list.

| Date (UTC) | Run day | What changed | What it does to the numbers |
|---|---|---|---|
| 3 November | 1 | The solo agent registered ERC-8004 agent 897766 and set its `sigvara` key ([runbook, section 5](operations-runbook.md)) | Nothing in its Sigvara score. The publisher posts that score to ERC-8004, and this is the only agent it posts for |
| 4 November | 2 | Reputation upgraded to `f35cbc6` ([#199](https://github.com/RunTimeAdmin/Sigvara/pull/199)) | Each finalize used to throw away the fraction of a point built up since the last, which gave about 3.4 points a day in place of 4. Compare maturity rates from this day on |
| 5 November | 3 | Reputation upgraded to `dcad617` ([#218](https://github.com/RunTimeAdmin/Sigvara/pull/218)) | A score's age now runs from its proposal and not its finalize. Score values do not change |
| 7 November | 5 | Payments on Base Sepolia count on both operators | Below |
| 11 November | 9 | The [second batch](#batch-2) starts beside it, at 03:22 UTC, on the same two operators | More for both operators to scan, Base payments among them. An operator whose Base scan falls behind holds both batches' agents that epoch |
| 11 November | 10 | Both operators take failures that payers report (`PAYER_OUTCOMES=both`, [ADR 0011](adr/0011-who-rules-negative-outcomes.md)) | None for this batch: its customers sign only delivered jobs |
| 16 November | 15 | Evidence starts at an agent's first bond ([ADR 0013](adr/0013-evidence-starts-at-the-first-bond.md)) | None for this batch: every agent bonded within 17 seconds of registering, before its first payment |

Run days in this table count from 1, as the site's day counter does. Elsewhere on this page days count
from 0, as the plan does.

### Base Sepolia, from 7 November

Both operators now also count payments that settle on Base Sepolia
([ADR 0009](adr/0009-payments-on-base.md)). They scanned it in shadow from about 00:40 UTC, then went
`on` from block 55462500, the checker at 01:54:45 UTC and the primary at 01:55:18 UTC. The simulation's
customers still pay in SVR on Arc testnet, so for the cast this adds a second chain to scan and no
payments.

It does add a way for scoring to pause. An operator whose scan of a chain that is `on` has fallen
behind scores nothing that epoch, and both operators read Base through keyless public endpoints. A
gap in the run's scores from 7 November on may be that and not the simulation: `paymentChainHold` on
each operator's `/health` says so, and `sigvara_oracle_epochs_held_by_payment_chain_total` counts it.

Two payments were made by hand to test the whole path, both to the solo agent. The first came from a
plain key:

- **Agent:** `0x9d7181C8676fd40E4B31510dC0E573A0C0C2fa11`, ERC-8004 agent 897766.
- **Payer:** `0x537Ae120b37374336E53B74855bF5B3a692387D3`, a Sigvara test wallet. It is not in the
  cast or in `simulation.json`, so the explorer's evidence check shows a payer the cast does not list.
- **Payment:** 0.02 Base Sepolia USDC in
  [`0x222ce350…cd2f087`](https://sepolia.basescan.org/tx/0x222ce3503e8d6c768f09efb0cebb8fe029fd1075aba0dafdd017ca929760f087),
  block 55477277, about 02:08 UTC.
- **Outcome:** "delivered", signed with that wallet's key on chain 84532. `POST /attest` answered 503
  `unconfirmed` until the block was finalized, and the primary accepted it at 02:31:00 UTC, checked at
  block 55478313. The agent's attestations went from 45 to 46.
- **Counted:** the one-hour delay passed at about 03:08:48 UTC. At 03:12 UTC both operators listed the
  payment among the agent's 61, with the same leaf (`0x01fb5744…eccba99`) and the same root
  (`0xc382a1c0…afde068e`). The checker had imported the outcome at 02:54:56 UTC, at the same checked
  block.
- **First epochs:** the 02:55 UTC epochs were the first to scan past the payment. Both operators reached
  the same Base block, 55485014, and the primary proposed and finalized as usual. Neither held, and the
  checker recorded no divergence.
- **Score:** 38 on the primary at 03:12 UTC, from 46 attestations and 15 payers, one of each from this
  payment. It moves no whole point: the success factor reads 13 at 45 of 45 and at 46 of 46, and
  0.02 USDC is a 5,000th of a fee point at `FEE_UNIT=100000000`.

The first proposal to hold that payment came at 07:25:47 UTC, once the agent's proposal from 00:41 UTC had
finalized: a score of 39, with root `0xe26d882f…f1646769`, over 64 of the 65 payments then listed. The
checker's 08:24 UTC epoch checked it and recorded no divergence. It finalized in the primary's 14:25 UTC
epoch, the first finalized root to hold a Base payment. At 15:31 UTC the reputation contract's
`verifyEvidence` confirmed the payment against that root, and refused the same proof with the amount
changed by one unit.

A second payment tested a smart wallet the same day:

- **Payer:** `0xEac45FCb608fFd7dde69BF5A591B27C991963df0`, a Base Account held by the Sigvara team. It is
  not in the cast or in `simulation.json` either.
- **Payment:** 0.02 Base Sepolia USDC in
  [`0xa8bc7ab1…cf72c3de`](https://sepolia.basescan.org/tx/0xa8bc7ab19c11d758f3caa0207b91ce0af5154506b0b897cb131ed13fcf72c3de),
  block 55630927, about 10:40 UTC. The payment also deployed the account on Base Sepolia.
- **Outcome:** "delivered", signed by the account. The signature is 640 bytes, checked through ERC-1271.
  The primary accepted it at 11:04:09 UTC, with `signer: contract`, checked at block 55632945, and the
  checker imported it at about 11:24:32 UTC at the same block.
- **Counted:** at 11:44 UTC both operators listed it among the agent's 69, with the same leaf
  (`0xdc4ecb81…1742f8a7`) and the same root (`0x72144b3d…fbe7af30`).
- **Proposal:** the proposal of 14:25:48 UTC holds both Base payments: a score of 40, with root
  `0xa98b3383…5affee3`, over 70 of the 73 payments then listed. The checker's 15:24 UTC epoch recorded no
  divergence. Its window closes at 20:25:48 UTC.
- **Score:** 40 on the primary at 15:31 UTC, from 55 attestations and 16 payers. Compare the solo agent with
  the other steady agents knowing it has these two extra payers.

Both are Sigvara paying itself in free test USDC, so they test the mechanism and say nothing about
demand. Circle's faucet also sent the same agent 20 USDC at block 55457467, about 01:02 UTC. Both
shadow scans reported that as the one payment they would credit, which is how shadow was checked, and
since it came before `FROM_BLOCK` it counts for nothing.

Not tested by these: a Wallet MCP x402 payment, which rollout step 4 names, since both were plain USDC
transfers; an outcome carried through CounterAudit (CounterAudit#97, live since 9 November 2026, has carried none yet); and any
volume.

The explorer's evidence check reads these payments: at 03:13 UTC it rebuilt all 61 leaves and matched the
served root. The SDK's `evidenceLeaf` builds the same leaf from 1.0.0-alpha.17, published that morning.
Before it, `sigvara_verify_evidence` reported this agent's served root as differing, read against the live
list at 03:13 UTC as one leaf of 61. In 1.0.0-alpha.17 that tool still fails on this agent, with `Could not
read the chain`: it confirms up to 100 payments at a pace the public RPC refuses. 1.0.0-alpha.18 confirms them in one read through Multicall3. That says nothing about
the agent.

## Results of the first batch

The first batch ran all 672 of its hours, from 17:00 UTC on 2 November to 17:00 UTC on 30 November 2026,
and skipped none. Everything below was read at about 18:00 UTC on 30 November, from the chain and from
both operators.

**Activity.** All 20 agents registered and bonded on their planned days, each bond within 17 seconds of
its registration. The simulation recorded 4,378 payments, 147,574 SVR in all, against a plan of about
4,400: between 115 and 186 a day. Two more reached the chain as duplicates (below). The agents delivered
3,967 of the recorded jobs. Customers posted an outcome for 3,495 of them, and both operators took 3,492.
Two were refused with 402 and one got a 502; the simulation logs the status, not the reason. Those
three payments count, without an outcome.

**What the operators hold.** Both list the same 4,382 payments for the batch's agents, with the same
evidence root for each of the 20. That is the 4,378, the two Base payments made by hand on 7 November
(above), and two payments the simulation sent twice, on 7 and 26 November. Each pair has the same
payer, agent and amount, and the copy the simulation did not record counts without an outcome. The checker recorded no divergence during the run: its two records date from 1 November,
before the start. Both slashes were settled ([Enforcement](#enforcement)); the second was filed on
day 13, a day later than planned.

**Scores.** Every active agent's spendable score had caught up with its earned score.

| Group | Agents | Score | Customers | Payments |
|---|---|---|---|---|
| steady-a, steady-b | 8 | 50 or 51 | 7 to 12 each | 189 to 315 each |
| solo | 1 | 51 | 16 | 390 |
| mixed, mediocre | 2 | 51 and 51 | 11 and 10 | 188 and 166 |
| mixed, failing | 2 | 32 and 36 | 11 and 16 | 65 and 97 |
| late, steady, from days 7 and 14 | 2 | 50 and 48 | 15 and 12 | 297 and 133 |
| late, mediocre, from days 10 and 18 | 2 | 35 and 27 | 7 and 8 | 53 and 29 |
| ring, from day 3 | 3 | 0 and 0 (slashed), 49 | 6 | 304, 295 and 311 |

The solo agent's figures include the two Base payments and their two payers. Every active agent
still holds its 1,000 SVR bond; the two slashed ring agents hold none.

**What it shows.**

The factor figures below are the primary's `/score` breakdown, read at about 19:00 UTC.

- **Delivery does not show while customers sign only delivered jobs.** The two mediocre agents, which
  delivered about 70% of their jobs, scored 51, as high as any steady agent: every outcome they got
  said delivered, so their success factor read 13, as high as any steady agent's. Recorded failures,
  which the [second batch](#batch-2) sends, are meant to tell them apart, and in
  [its results](#results-of-the-second-batch) they do, by about a point.
- **Fewer jobs do show.** The failing agents had 11 and 16 customers over the run but were paid only
  65 and 97 times, against 166 to 390 for the other agents that started on day 0. One was last paid
  on 20 November, and its age factor, which follows paid activity, fell to 11. They ended at 32 and
  36, with fee factors of 5 and 7 out of 20.
- **Starting later costs tenure.** The age factor, which measures it, read 12, 11, 10 and 8 for the
  agents that started on days 7, 10, 14 and 18, against 13 for the steady and mediocre agents from
  day 0. The two late steady agents ended at 50 and 48; the two late mediocre ones fell to 35 and 27,
  mostly on volume, with fee factors of 7 and 4.
- **The ring's money bought no extra score, and its score did not set it apart.** Its six wallets
  paid the unslashed ring agent 23,261 SVR, three to five times a steady-a or steady-b agent's 4,593
  to 7,592. Its fee factor sat at the 20-point maximum, the same as the mediocre agents' on about
  2,600 SVR, and the per-payer cap counted its outcomes as six customers': a success factor of 12,
  like the steady agents with seven. Its spendable score read 49 while its age factor caught up from
  day 3, and the oracle computed 50, level with the two seven-customer steady agents and a point
  below the rest. The two slashes, planned from the start, are what removed the other two ring
  agents.
- **The two operators agreed for all 28 days**, down to the evidence root of every agent.

These are simulated agents paying each other in test tokens. They show the mechanics working, and
nothing about demand.

## Batch 2

The first batch drives the path the protocol was built for. Since it started, more has gone live on
testnet: payments on Base Sepolia, the rule that an operator's own payments never count after a change
of operator, skipping agents that leave their bond, ERC-8004 reviewers whose funding is traced, and
outcomes carried through CounterAudit. Each has carried a few payments made by hand, or none. The
second batch runs them for 28 days, beside the first batch and on the same two operators.

Its code is `sim/src/batch2/`, with the seed `sigvara-testnet-sim-2`. Its wallets come from the first
batch's mnemonic at indices from 1000, so the batches share no wallet except the reviewers below. Its
addresses are published in the same `simulation.json`: each agent and operator marked `"batch": 2`,
its customers in `payers` and `ringPayers`, its treasury and hub under `wallets`, and the Base
customers and reviewers in a `batch2` block. The explorer marks all of them as simulated.

### Its cast

| Group | Agents | What it drives |
|---|---|---|
| base | 3 | Paid only in USDC on Base Sepolia, 1 to 10 cents a job |
| dual | 3 | Paid in SVR on Arc and in USDC on Base Sepolia |
| handover | 1 | Changes operator on day 9 |
| bonding | 1 | Suspends itself and withdraws its whole bond on day 6, bonds again on day 9 |
| burst | 8 | All register and bond on day 2, and deliver 85% of jobs |
| reviewed | 3 | Linked to ERC-8004 identities on day 1, reviewed on day 22 |
| ring2 | 3 | A ring from day 3 whose customers are funded one wallet further back |

Ten customers pay on Arc and eight on Base Sepolia, a few hundred Base payments over the batch. The
other agents deliver 95% of jobs and the ring all of them. Until day 3, as in the first batch, a job
that is not delivered gets no outcome. From day 3 most of them get a payer-reported negative (below).

A Base payment is an x402 exact-scheme payment: the customer signs an EIP-3009
`transferWithAuthorization`, and x402's public testnet facilitator (`x402.org/facilitator`) submits
it and pays the gas, so nothing in the batch needs Base Sepolia ETH. The treasury's grants to Base
customers go the same way. The transfer is the customer's own, so the oracle reads the customer as
the payer. There is no HTTP 402 exchange, so this is not the Wallet MCP payment the
[roadmap](roadmap.md) still names. Its outcome is posted 20 minutes later, and again every 5 minutes
until the operator counts the payment's block as final.

About 30% of signed outcomes go through CounterAudit (`POST /v1/audit/ingest`, connector
`sigvara-payment-outcome-v1`), which seals each one and forwards it to the operators it is set up for,
today the primary; the checker imports it from there like any payer outcome. The rest go to the
oracle's `/attest`. The state file keeps every answer, so a refused outcome shows its code. The first
one through CounterAudit, at 05:03 UTC on 11 November, was sealed (201) and recorded by the primary.

### Payer-reported negatives, from day 3

From hour 72 (14 November 2026, 03:00 UTC) the customer of a job that a base, dual or burst agent did
not deliver signs "not delivered" for 80% of them: rollout step 3 of
[ADR 0011](adr/0011-who-rules-negative-outcomes.md). It needs both operators on `PAYER_OUTCOMES=both`
before then. The groups whose results depend on their evidence (handover, bonding, reviewed, ring2) get
none. Negatives are drawn from a random stream of their own, so every earlier hour, and every other
choice after it, plans as it did before (`sim/test/batch2.test.mjs` checks this hour by hour). Once an
operator has taken a negative, the agent answers it in one of five ways:

| Answer | Share | What happens | Should it count? |
|---|---|---|---|
| none | 35% | Nothing | Yes, an hour after its 7-day hold ends |
| full | 30% | The agent sends the whole payment back from its own address 2 days later | No, the refund cures it |
| partial | 15% | The agent sends half of it back 2 days later | Yes |
| other | 10% | The batch's treasury sends the whole payment back 2 days later | Yes, the refund is not from the agent |
| late | 10% | The agent sends the whole payment back 9 days later | Yes, the hold has ended |

With this seed that is 83 negatives over the batch, 75 on Arc and 8 on Base, 20 of them through
CounterAudit. An agent refunding on Arc first gets 0.05 USDC of gas from the treasury, under the 1 USDC
that would name a funder, so the reviewer and ring tests read the same funding as before. A Base refund
is an EIP-3009 authorization the agent signs, submitted by the facilitator like a payment. A negative
an operator refuses, or one whose deadline passes unposted, gets no refund, and the state file's
`refunds` record says why.

The first three came on 14 November at 03:04, 04:05 and 05:00 UTC, answered `full`, `late` and
`none`, the first through CounterAudit. Both operators took each at the same block and serve it as
counting from 21 November, at 04:04, 05:05 and 06:00 UTC.

### What should happen

- **Base:** payments count on both operators like Arc ones, and the base and dual agents' scores
  climb like steady agents'. Each Base payment is in its agent's evidence with `chainId` 84532.
- **Handover:** from day 4 to day 8 the wallet that will take the agent over pays it as a customer,
  and those payments count. On day 9 it accepts the agent. From day 10 the former and the new
  operator each pay it once a day on each chain, with a signed outcome. The two chains judge a payer
  differently ([counterparty checks](payment-backed-attestations.md#counterparty-checks)). On Arc it
  is judged against the operator at the payment's block, so both operators should refuse the new
  operator's payments as `self_payment` and count the former operator's, which are now a customer's,
  and the new operator's earlier Arc payments keep counting. On Base an address that has been the
  operator is the agent's own, so both should refuse both as `self_payment`, and the new operator's
  earlier Base payments stop counting from the handover's block time.
- **Bonding:** while it is suspended with no active bond, the agent is left out of the per-epoch
  reads, and it is read again when it bonds and returns to Active.
- **Burst:** eight registrations and bonds in one day, on top of the first batch's agents, without
  an epoch falling behind.
- **Reviews:** a reviewer counts only if it is a Sigvara agent registered for 30 days with a matured
  score of at least 40, so this batch borrows six of the first batch's steady agents, registered on
  2 November and idle once that batch stops. On day 21 five of them get 2 USDC each from this batch's
  treasury and the sixth from the reviewed agents' own operator. Each pays each reviewed agent 10 SVR
  and, the next day, rates it 90 on ERC-8004 with the tag `starred`. The five share a funder, so they
  should count as one reviewer cluster. The sixth was funded by the reviewed agents' operator and
  should not count at all. A reviewed agent is held from proposals until its reviewers' funding has
  been read. On day 21 only the sixth was funded: the five waited on a funding step the plan never
  makes for the treasury. A fix on day 25 lets them fund, pay and rate in the same hour, and their
  ratings count from the next day's snapshot, as any rating does.
- **Ring 2:** its customers are funded by a hub wallet its operator funds, and 30% of their jobs go
  to honest agents, at ordinary prices. Per-payer caps should limit what that buys, as with the
  first ring. Nothing is slashed in this batch.
- **Negatives:** both operators take each negative and serve it in the evidence with a `payerNegative`
  field, reading as no outcome (`success: null`) for 7 days. After the hold, the `full` ones never
  count and name their refund in `refundTx`; the rest count as failed jobs on both operators alike,
  and the checker finds no divergence. The first ones end their hold on day 10.

What happened is recorded in [the results of the second batch](#results-of-the-second-batch).

### What it changes for the first batch

From its first tick the operators carry both batches, and an operator whose scan of Base falls
behind scores nothing that epoch, the first batch's agents included. That is the same
`paymentChainHold` as before, now with traffic behind it. The six reviewers act only after the
first batch has stopped.

### Running batch 2

```bash
cd sim && npm ci
node src/batch2/run.mjs plan 24     # the next day's actions, no keys or chain needed
node --test                         # both batches' casts and plans
```

On the host, beside the first batch, with its own state and pause files:

```bash
SIM_MNEMONIC_FILE=/keys/sim-mnemonic SIM_STATE_FILE=/data/state.json SIM_PAUSE_FILE=/data/pause \
SIM_COUNTERAUDIT_KEY_FILE=/keys/counteraudit-key node src/batch2/run.mjs loop
```

- The treasury needs about 35 USDC of Arc testnet gas and about 35 USDC on Base Sepolia. With
  `SIM_X402_FACILITATOR=self` it submits Base transfers itself and also needs a little Base Sepolia
  ETH, about 0.001 for the whole batch.
- Without the CounterAudit key file every outcome goes straight to the oracle, and the state records
  which way each one went.
- It acts only on its own cast and the six reviewers, and they pay and review only the reviewed
  agents.

## Results of the second batch

The second batch ran all 672 hours of its plan, which counts from 03:00 UTC on 11 November (its first
tick came at 03:22), to 03:00 UTC on 9 December 2026. Everything below was read at about 14:10 UTC on
9 December, from the chain and from both operators, unless it says otherwise. Days count from 0, as in
its plan.

**Activity.** All 22 agents registered and bonded on their planned days, each bond within 14 seconds
of its registration. The batch sent 1,869 of its 1,897 planned payments, between 49 and 91 a day: all
1,554 on Arc, 37,984 SVR in all, and 315 of 343 on Base Sepolia, 16.66 USDC. The other 28 were Base
payments due in hours when x402.org's public facilitator refused every attempt, mostly with errors
saying its own account could not pay for gas: 5 on 20 November (days 8 and 9) and 23 from 1 to 5
December (days 20 to 24). The batch tries a payment only within its hour, so those were dropped, not
delayed. It carried out every other action in its plan. It crashed once, at 17:04 UTC on 18 November
on an unhandled receipt error, and Docker restarted it at once.

Payers signed 1,637 outcomes, 1,554 delivered and 83 not delivered, and posted them to the primary,
468 of them through CounterAudit, which sealed every one (201) before forwarding it. Base outcomes
often came before the primary counted the payment's block as final and were answered on a later try:
52 of the 78 that CounterAudit forwarded were early, and 134 of the 200 posted straight to the primary
needed more than one try. The primary refused 52 as `self_payment`, all from the handover test, and 21
Base outcomes as `outcome_window` (below), 5 of those through CounterAudit. It took the other 1,564,
and the checker imported them from it.

**What the operators hold.** Both list the same 1,830 payments for the batch's 22 agents, with the
same evidence root for each. That is the 1,869 payments and the reviewers' 18 (below), less 57 of the
handover agent's that the self-payment rules leave out. On both, 1,478 read delivered, 82 carry a
payer-reported negative and 270 count without an outcome. The checker recorded no divergence during
the batch: its record of them keeps 30 days and is empty, and in its 24 epochs after its last restart,
at 15:09 UTC on 8 December, it made 510 comparisons and agreed every time. Every agent is Active and
holds its 1,000 SVR bond.

**Scores.** Every spendable score had caught up with its earned score except two burst agents', each a
point behind.

| Group | Agents | Score | Customers | Payments |
|---|---|---|---|---|
| base | 3 | 26, 27 and 28 | 2, 2 and 3 | 23, 20 and 40, all on Base |
| dual | 3 | 37, 45 and 51 | 8, 7 and 11 | 123, 111 and 195, of them 76, 23 and 60 on Base |
| handover | 1 | 42 | 7 | 95, 34 of them on Base |
| bonding | 1 | 37 | 3 | 48 |
| burst, from day 2 | 8 | 31 to 47 | 2 to 7 each | 31 to 101 each |
| reviewed | 3 | 34, 36 and 50 | 8, 9 and 14 | 51, 55 and 181 |
| ring2, from day 3 | 3 | 50 each | 6 each | 116, 151 and 126 |

The reviewed agents' customers and payments include the six reviewers and their payments. Their
scores are from their last proposal, on 6 December, before the reviews counted (below).

**What it shows.**

The factor figures below are the primary's `/score` breakdown, read at about 14:10 UTC.

- **Base payments count, but a few cents earn no fee points.** Every Base payment sent to a base or
  dual agent, 242 in all, is in its agent's evidence on both operators with `chainId` 84532. The base
  agents still ended at 26 to 28 and did not climb like steady agents, as this page expected. Their fee
  factor reads 0: each received 0.93 to 1.90 USDC over the batch, and both operators give a fee point
  on Base for 100 USDC (`PAYMENT_CHAIN_84532_FEE_UNIT`, which `/health` shows). With 2 or 3 customers
  each, their success factors read 8 to 10. The dual agents' fee factors, 7, 15 and 20, come from their
  SVR on Arc. At 1 to 10 cents a job, the batch tests how Base payments are counted, not what they are
  worth.
- **An outcome dated before its payment's block is refused.** Each of the 21 refused Base outcomes
  carried a `signedAt` a second earlier than the timestamp of the block that holds its payment, and an
  operator refuses an outcome dated before its payment settled (`timingProblem` in
  `oracle/payer-outcome.js`). The batch signs once the facilitator returns the transaction, and the
  SDK's `signPaymentOutcome` takes `signedAt` from the signer's clock unless given one. Twenty of those payments count without an
  outcome; the other is one of the new operator's Base payments from before the handover, which no
  longer count. A payer that signs the moment a Base payment returns can meet the same refusal. Passing
  a `signedAt` no earlier than the block's timestamp avoids it.
- **The handover was judged as documented.** On Arc the new operator's 5 payments from days 4 to 8
  still count, and so do the former operator's 18 from day 10 on, now a customer's. Both operators
  refused the new operator's 18 from day 10 on as `self_payment`. On Base they refused both operators'
  payments from day 10 on, 17 each, and the new operator's 5 from days 4 to 8 stopped counting at the
  handover. The handover agent ended at 42.
- **The bonding agent was left out while it had no bond.** It withdrew its bond at 03:04 UTC on 17
  November (day 6) and bonded again at 03:02 UTC on 20 November (day 9). No proposal for it reached the
  chain in between: its last came at 01:21 UTC on 17 November and its next at 03:20 UTC on 20 November,
  18 minutes after it returned. On 19 November the primary's log reported, each epoch, one agent with
  no bond that it did not read. It ended at 37, Active with its bond back.
- **Eight registrations in two minutes did not hold up an epoch.** The burst agents registered and
  bonded between 03:02 and 03:04 UTC on 13 November (day 2). The primary proposed all eight in its next
  epoch, between 03:49:18 and 03:49:32 UTC, beside five other agents, and the rest of that day's
  proposals landed at 48 or 49 minutes past the hour, as the day before's had. Two hours that day had no
  proposal, as 15 of the following week's 168 did. The burst agents ended at 31 to 47 and carry 62 of
  the 82 negatives.
- **The five reviewers that share a funder counted as one, and the sixth not at all.** A reviewed
  agent is held from proposals until its reviewers' funding has been read. These five were first
  funded by this batch's treasury, and the oracle traces funding two wallets back, so the treasury's
  own first funder had to be read too. Each wallet is read from Arc's first block at the pace its
  public RPC allows: the checker finished at 15:15 UTC on 9 December, and the primary in its 19:09 UTC
  epoch. From 15:16 the checker logged each reviewed agent's external factor as
  `4/25 from 5 reviewer(s) in 1 cluster(s); not counted: self-funded 1`. Five reviewers from one
  funder count as one, and the factor reaches its 25 only with five independent ones
  (`FULL_WEIGHT_CLUSTERS` in `oracle/reviewers.js`), so their ratings of 90 are worth 4 points. The
  sixth was funded by the agents' own operator. A checker fills an empty slot once the primary is
  `CHECKER_GRACE_MINUTES` late, two hours on testnet, so at 18:10 UTC the checker proposed the three
  itself, at 39, 42 and 54: the 4 points, plus a fee point for two of them and an age point for one,
  gained since their last proposal on 6 December. Nothing recomputes a checker's proposal, but the
  primary's `/score` gives the same three scores. They become final once the six-hour challenge
  window closes, after 00:10 UTC on 10 December.
- **Ring 2's money bought six customers' worth, as the first ring's did.** Its three agents ended at
  50 each, a point below the best honest agent in the batch without reviews (51). Each had
  a fee factor of 20, the maximum, on 2,809 to 3,782 SVR, and the per-payer cap counted its outcomes as
  six customers': a success factor of 12, the same as the dual, handover and burst agents with 7 or 8
  customers (the dual agent with 11 reached 13). Funding its customers one
  wallet further back made no difference, since the oracle does not trace who funded a customer. The
  per-payer cap is what limits a ring, and its score alone does not set it apart.
- **Negatives were taken alike, and counted after a 7-day hold unless a refund cured them first.**
  Both operators took 82 of the
  83 and serve them identically, each with a `payerNegative` field and `success: null` through its
  hold. At the read:

  | Answer | Taken | Count as failed jobs | Cured by a refund | Still in the hold |
  |---|---|---|---|---|
  | none | 36 | 20 | 3 | 13 |
  | full | 21 | 0 | 20 | 1 |
  | partial | 8 | 2 | 1 | 5 |
  | other | 7 | 4 | 1 | 2 |
  | late | 10 | 8 | 2 | 0 |
  | All | 82 | 34 | 27 | 21 |

  Every `full` one whose refund was sent is cured and names a refund in `refundTx`. The seven other
  cures were refunds the same agent sent the same payer for another payment, at least as large and
  inside the hold. [ADR 0011](adr/0011-who-rules-negative-outcomes.md) says a refund is not used up, so
  one transfer cures every negative of that payer it covers; four transfers here cured two each. The
  `full` one still held is for a payment made at about 21:00 UTC on 8 December. Its refund fell due
  after the batch ended, so it counts from 22:04 UTC on 15 December. The 83rd negative, also `full`,
  was one of the 21 Base outcomes refused as dated too early, so no refund was sent. The last hold
  ends on 16 December.
- **Recorded failures cost about a point.** At the same number of customers, agents whose negatives
  counted as failed jobs read a success factor a point below those with none: 8 against 9 with two
  customers, 9 against 10 with three and 10 against 11 with four. With seven customers, agents with
  none, one and four failures all read 12. So failures that payers report do tell an agent that
  delivers less apart, which the first batch could not, but by little.
- **The two operators agreed for all 28 days**, down to the evidence root of every agent and every
  negative.

These are simulated agents paying each other in test tokens. They show the mechanics working, and
nothing about demand.

### What changed during the second batch

| Date (UTC) | Day | What changed | What it does to the numbers |
|---|---|---|---|
| 11 November | 0 | Both operators take failures that payers report (`PAYER_OUTCOMES=both`), and at 18:49 UTC the batch's program moved to `dff7293` ([#288](https://github.com/RunTimeAdmin/Sigvara/pull/288)), which sends them | The negatives from day 3. Every other action plans as before |
| 15 and 16 November | 4 | Reputation upgraded to `a101f07` ([#322](https://github.com/RunTimeAdmin/Sigvara/pull/322)) at 22:42 UTC on the 15th, then Identity and Reputation to `949cc17` ([#328](https://github.com/RunTimeAdmin/Sigvara/pull/328)) at 00:04 UTC on the 16th | None: each was rehearsed first on a copy of the live chain, where every agent read the same before and after |
| 16 November | 5 | Evidence starts at an agent's first bond ([ADR 0013](adr/0013-evidence-starts-at-the-first-bond.md)) | None: every agent bonded within 14 seconds of registering, before its first payment, and the bonding agent's return is not a first bond |
| 20 November, about 00:15 to 09:50 | 8 and 9 | x402.org's public facilitator refused every Base settlement | 5 Base payments dropped |
| 24 November, 04:08 | 13 | Staking upgraded to `4e8c56b` and a new Reader deployed ([#364](https://github.com/RunTimeAdmin/Sigvara/pull/364)) | None: rehearsed the same way, with the same result |
| 29 November, 02:29 | 17 | `SigvaraValidator` deployed ([#371](https://github.com/RunTimeAdmin/Sigvara/pull/371)), which answers ERC-8004 validation requests with the Sigvara score ([ADR 0014](adr/0014-answer-erc8004-validation-requests.md)) | None: it reads scores and changes none |
| 1 to 5 December | 20 to 24 | The facilitator refused many Base settlements | 23 Base payments dropped |
| 6 December, 20:00 | 25 | The batch's program moved to `52419e4` ([#399](https://github.com/RunTimeAdmin/Sigvara/pull/399)), which funds the five treasury-funded reviewers | They were funded, paid and rated within three minutes |
| 7 December | 26 | Identity and Reputation upgraded to `8f5e34a` ([#400](https://github.com/RunTimeAdmin/Sigvara/pull/400)) at 16:15 UTC; both operators moved to `53c4392` at 21:10 UTC | None in how scores are computed: the upgrade gives the same results for less gas, and the operators now read an agent's stake at the block asked about ([#391](https://github.com/RunTimeAdmin/Sigvara/pull/391)) |
| 8 December | 26 and 27 | Both operators moved to `dd73caf` ([#409](https://github.com/RunTimeAdmin/Sigvara/pull/409)) at 01:09 UTC, `c4c7ef6` ([#410](https://github.com/RunTimeAdmin/Sigvara/pull/410)) at 04:09 UTC and `be65ee3` ([#412](https://github.com/RunTimeAdmin/Sigvara/pull/412)) at 15:09 UTC | #409 reads reviewers' funding at the pace Arc's public RPC allows, several wallets a read, so the five reviewers' funding started to be read. The other two change no score |

The operators were also redeployed several times between 14 and 29 November, for reliability,
performance and security fixes and the first-bond rule above. The [runbook](operations-runbook.md)
says what each service runs now.

## Running it

```bash
cd sim && npm ci
node src/run.mjs plan 24        # the next day's actions, no keys or chain needed
node --test                     # the cast and the plan
```

On the host, with the mnemonic in a root-only file:

```bash
SIM_MNEMONIC_FILE=/keys/sim-mnemonic SIM_STATE_FILE=/data/state.json \
SIM_MANUAL_FILE=/data/manual-steps.md SIM_PAUSE_FILE=/data/pause \
node src/run.mjs loop
```

- `registry` prints every address the simulation controls; that output is what gets published.
- `tick` carries out the current hour; `loop` ticks every five minutes until the 28 days are up,
  then stops by itself.
- While the pause file exists, nothing is sent.
- State records each action once it completes, so a restart never repeats a recorded one. A payment is
  recorded when its transfer call returns, so one whose call failed after the transaction reached the
  chain can be sent again within its hour: that happened twice in the first batch. Setup is retried
  until it succeeds; a job belongs to its hour and is skipped, not made up, if that hour passes.
- The treasury pays for gas. The month needs about 15 USDC of testnet gas, from
  [Circle's faucet](https://faucet.circle.com). SVR comes from the token's own faucet.

It only ever acts on its own cast: every payment goes to a cast agent, and enforcement touches
only the ring.
