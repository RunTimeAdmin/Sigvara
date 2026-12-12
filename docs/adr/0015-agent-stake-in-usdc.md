# ADR 0015: Hold the agent stake in USDC

**Status:** Accepted · 2026-12-01. It amends decision 11 of
[ADR 0005](0005-governance-and-emergency-powers.md), A3 and the repayment paragraph of
[ADR 0010](0010-what-can-be-slashed.md), and in the [treasury policy](../token.md#treasury-policy) the fifth use
and the rule that holds treasury USDC. Step 1 of section 7 lands with it in the repository, and in the wiki
after the merge. Decisions 6 to 8 and section 5 are amended by [ADR 0016](0016-operator-bond-in-usdc.md), which
moved the operator bond to USDC too. It changes no contract. Code
references are to main at `ee81e9d`. Step 4 of section 7 was done on Arc testnet on 12 December 2026.

## 1. Context

`SigvaraStaking` holds the stake bonded for each agent. Its token is a plain `IERC20` fixed at `initialize`, with no
setter (`src/SigvaraStaking.sol:120`, `:278`). The mainnet scripts would initialize it with SVR, at a minimum of
10,000 SVR ([token.md](../token.md#mainnet-parameters), decision 11 of ADR 0005). The registries are not yet
deployed on Arc mainnet, so the token is still a choice.

The stake does three jobs, and each is measured in dollars:

1. **It is the price of being scored.** An agent becomes Active only with a stake that meets `minimumStake`
   (`src/SigvaraIdentity.sol:386`), and its evidence starts at its first bond
   ([ADR 0013](0013-evidence-starts-at-the-first-bond.md)). So `minimumStake` is what each identity in the scored
   set must lock, and what a flood of identities must lock between them.
2. **It is what a slash takes.** A slash credits 25% of the stake to the victim it names and sends the rest to
   `0xdead` (`src/SigvaraStaking.sol:785-797`, [ADR 0007](0007-no-slash-share-for-the-committee.md)), and
   [ADR 0010](0010-what-can-be-slashed.md) lists what can be slashed. The victim's loss is in USDC.
3. **It is the floor a consumer asks for.** `isTrusted(agent, minScore, minBond)` compares `minBond` with the
   agent's active stake (`src/SigvaraReader.sol:82-84`), and the consumer picks `minBond` by comparing it with the
   job ([token.md](../token.md#why-the-stake-and-the-bond-are-in-usdc)).

In SVR, each of these is the stake times SVR's price, and nothing ties that price to how agents behave or to the
size of their jobs. When SVR falls, an agent that cheats risks less, a victim recovers less and a flood of
identities locks less. When it rises, the same minimum asks more of every small operator. Each comparison also
needs a price: A3 values the stake at SVR's 30-day average to compare it with a loss, and a consumer needs a price
off chain to set `minBond`. No Sigvara contract reads one.

There is also a ceiling. A floor of D dollars for each of N agents needs SVR's whole supply to be worth at least
N times D, whatever the jobs are worth.

[token.md at `ee81e9d`](https://github.com/RunTimeAdmin/Sigvara/blob/ee81e9d/docs/token.md#why-these-are-denominated-in-svr-not-dollars)
already said the case for SVR was the operator bond's, and that the stake is not cover for a payer's loss. It
also [fixed a review](https://github.com/RunTimeAdmin/Sigvara/blob/ee81e9d/docs/token.md#when-these-get-revisited)
of both figures before the mainnet registries are deployed. This ADR is that review for the stake.

An agent's operator deposits its stake and pays its gas (`src/SigvaraStaking.sol:331`), and on Arc gas is paid in
USDC, so operators already hold it. Arc's USDC has an ERC-20 interface at
`0x3600000000000000000000000000000000000000` with 6 decimals. [docs/arc.md](../arc.md#checklist) checked it on Arc
testnet for use as a bond token, and [docs/ecosystem.md](../ecosystem.md#what-it-means-for-the-oracle) describes
how USDC transfers appear on both networks.

## 2. What any answer must keep

- **No contract reads a price.** Nothing in `src/` does, and a price read from a pool can be moved in the same
  transaction that reads it.
- **Neither the committee nor the team profits from a slash.** The committee takes no share
  ([ADR 0007](0007-no-slash-share-for-the-committee.md)), and no part of an agent's slash reaches the treasury,
  which the team controls.
- **A deposit books what arrived.** `depositStake` measures the balance change (`src/SigvaraStaking.sol:351-353`),
  and the token must not rebase ([token.md](../token.md#what-the-staking-contract-requires-of-a-bond-token)).
- **`isTrusted` counts active stake only**, so an amount queued for withdrawal never counts toward `minBond`.

## 3. Options considered

**A. Keep SVR** (decision 11 of ADR 0005). Every job in section 1 moves with SVR's price, A3 keeps its conversion,
and every consumer needs a price of its own to set `minBond`.

**B. SVR with a dollar floor.** `SigvaraStaking` would read SVR's price and ask for a dollar amount of SVR.
Rejected: it breaks the first rule in section 2.

**C. Either token.** Two balances and two minimums per agent, two burn paths, and a `minBond` that needs a unit.
Rejected: more code for a choice nobody has asked for.

**D. USDC.** Chosen. Each job in section 1 is then in the unit of the loss and of the job, no comparison needs a
price, and the staking contract already takes its token at `initialize`.

## 4. Decision

1. **Arc mainnet's `SigvaraStaking` is initialized with USDC**, `0x3600000000000000000000000000000000000000`,
   6 decimals.
2. **`minimumStake` is 5 USDC** (`5000000`). It is a gate, not cover. A thousand identities lock 5,000 USDC between
   them, and an operator that holds USDC for gas can meet it without a swap. A consumer that wants more for a job
   asks for it with `minBond`.
3. **A slash still credits 25% to the victim and sends 75% to `0xdead`.** The code does not change. No one holds
   a key to `0xdead`. Sending USDC there does not reduce USDC's supply, but nobody gets the 75% back, and that is
   deliberate: paying it to the treasury would make the team the beneficiary of slashes, and paying more to the
   victim would raise the reward for a false claim that succeeds.
4. **`minBond` is in USDC's units on mainnet.** `50000000` asks for 50 USDC. A `minBond` written for an 18-decimal
   token asks for a trillion times as much, so `isTrusted` returns false: the mistake fails closed.
5. **A3 of ADR 0010 compares a single unrefunded loss with a quarter of the agent's active stake when that payment
   settled, both in USDC.** The 30-day average no longer applies to the stake.
6. **A wrongful slash of an agent's stake is repaid in USDC.** The treasury policy's fifth use returns what a
   slash took, never more, from treasury SVR ([token.md](../token.md#treasury-policy)). A slash of a USDC stake
   takes USDC, so that repayment comes from the treasury's USDC and the cap needs no price. The policy holds
   treasury USDC unspent until a buyback schedule is published, so this repayment becomes the one exception to
   that hold. A wrongful slash of an oracle operator's bond is repaid in USDC too, since
   [ADR 0016](0016-operator-bond-in-usdc.md) moved the bond to USDC.
   The rest of the fifth use stays: it follows a published finding, it is not owed, it never goes to a
   team-operated agent or oracle operator, and it is disclosed like every other treasury movement.
7. **The operator bond stayed in SVR** here, with the review token.md fixed for it before the mainnet registries
   are deployed. That review was [ADR 0016](0016-operator-bond-in-usdc.md), which moved the bond to USDC. Epoch
   fees are not deployed at launch and are not part of this decision.
8. **The minimum stake keeps the reviews** before an operator run by another party is admitted, when active agents
   pass 250, and at least every two quarters. The settlement trigger reviews the bond only, and since ADR 0016 no
   trigger rests on SVR's price.

This decision does not rest on SVR's price, so no 30-day average is published with it.

## 5. Consequences

- **The gate keeps its value.** 5 USDC stays 5 USDC whatever SVR does, and a consumer compares `minBond` with a job
  directly.
- **One token for an agent's operator.** It bonds in the token it already pays gas in.
- **A3 needs no price** on mainnet.
- **Circle can freeze USDC.** Circle's USDC contracts refuse transfers from or to a blocklisted address. How that
  applies to Arc's native balance is not checked here. If `SigvaraStaking` were frozen, no deposit, withdrawal,
  claim or slash could move, and both `executeSlash` and an upheld dispute (`src/SigvaraStaking.sol:606`) would
  revert at the transfer to `0xdead` (`:797`). If an operator were frozen, it could not withdraw and its stake
  could still be slashed. While it can still send transactions, it could also hand the agent, its stake and any
  queued withdrawal to another operator, if the agent is bonded at the minimum and no slash is pending against it
  (`src/SigvaraIdentity.sol:412`, `:448-457`). If a victim were frozen, only its own claim would fail, since
  victims pull their share (`claimSlashProceeds`, `src/SigvaraStaking.sol:805`). SVR has no blocklist
  ([token.md](../token.md#contract)). On Arc, USDC is also the gas token, so the protocol cannot run without it in
  any case.
- **Slashed USDC stays at `0xdead`.** No one holds a key to spend it, though USDC's supply does not fall.
- **One unit on mainnet.** Since ADR 0016 stakes and operator bonds are both in USDC's 6 decimals. Anything that
  formats an amount uses the decimals of the token it came from. The staking contract keeps its names, so its
  `svrToken()` getter returns USDC's address.
- **SVR is no longer what agents bond**, and since ADR 0016 not what oracle operators bond either. The staking
  rewards programme still pays bonded agents and operators in treasury SVR ([token.md](../token.md#staking-rewards)).
- **Reversing it.** Before the mainnet registries deploy, reversing this means reverting the step 1 change in
  section 7. After, the token is fixed at `initialize`, so a change means a new staking deployment, wired as in
  step 4 but through the timelock ([ADR 0005](0005-governance-and-emergency-powers.md), decisions 1 and 8), and
  every agent bonding again.

## 6. What this does not do

- It changes no contract.
- It does not change the operator bond, the epoch fee or SVR's supply. In the treasury policy it changes only the
  fifth use and the hold on treasury USDC (section 4, item 6).
- It does not make the stake cover for a payer's loss. A slash at the minimum stake credits the victim 1.25 USDC.
  Per-job assurance stays with `minBond`.
- It does not change the staking rewards rules, which pay agents that hold at least `minimumStake` from treasury
  SVR. An agent then qualifies with 5 USDC instead of 10,000 SVR, so a rate published per agent, rather than per
  unit staked, would reward a flood of minimum stakes.
- It does not move Arc testnet before step 4 of section 7.

## 7. Rollout

1. **On acceptance, in one change.**
   - `script/Deploy.s.sol` takes the stake token from its own variable and records it under its own artifact key.
     On chain 5042 it requires USDC in place of its 18-decimal check, and a minimum stake of at least 5 USDC and
     under a ceiling, so that an amount written in 18 decimals is refused. Its tests change with it, and so do the
     mutations of its floors (`scripts/mutation/mutate-p4-floors.sh`). `script/DeployOracleBond.s.sol` keeps SVR.
     `scripts/check-mainnet.sh`, which today expects SVR in staking as in the oracle bond and the epoch fees
     (`:107`, `:156`, `:174`) and a minimum of 10,000 tokens (`:39`), checks staking against USDC and the new
     minimum, and `scripts/check-docs.mjs` reads the new unit.
   - Every description of the mainnet stake changes with it: `docs/token.md`, including the treasury policy's
     fifth use and its hold on treasury USDC, section 6 of the whitepaper, decision 11 of ADR 0005, A3 and the
     repayment paragraph of ADR 0010, the README's line on the bond token, the launch checklist, `docs/arc.md`,
     `docs/integration.md`, the overview and roadmap rows that put mainnet bonds in SVR, the site's token and
     terms pages, the SDK's note on stake units, the wiki, and any other place a search for the mainnet stake
     finds.
2. **A rehearsal.** Before mainnet, the deployment runs once on Arc testnet with testnet USDC as the stake token,
   from a separate checkout so that the live testnet artifact is not replaced, to check the 6-decimal amounts end
   to end. It states `MINIMUM_STAKE` in USDC's 6 decimals (`5000000`), since the script's default is written
   for 18. Run on 1 December 2026: [usdc-rehearsal.md](../usdc-rehearsal.md).
3. **Mainnet.** The registries deploy with USDC as the stake token, as in section 4.
4. **Arc testnet**, after the simulation run that ends on 9 December 2026. The steps are in
   [section 10 of the operations runbook](../operations-runbook.md#10-moving-the-stake-and-the-operator-bond-to-usdc).
   - Every Pending or Disputed slash on the old `SigvaraStaking` is resolved (`src/SigvaraIdentity.sol:533-537`).
   - A new `SigvaraStaking` is deployed on testnet USDC. Identity and the reputation registry grant it
     `STAKING_CORE_ROLE` (`src/SigvaraIdentity.sol:38`, `src/SigvaraReputation.sol:87`) and revoke that role from
     the old contract, and the committee's `SLASHING_COMMITTEE_ROLE` moves to the new contract, so nothing filed
     on the old one can change an agent's standing. `SigvaraIdentity.setStakeView` points at the new contract, and
     a Reader that reads it is deployed.
   - The oracle resolved the stake view once per process and read reviewers' bonds through it at past blocks. It
     now reads the view in effect at the block it asks about and follows a repointing from the identity registry's
     `StakeViewSet` log, so the operators run that version before the switch and need no restart after it.
   - The operators, keepers and SDK move to the new contract with every published address, and agents bond again.
     Every file that names the old address changes in the same step, except records of past runs: tests, compose
     files and scripts, the examples in `README.md` and `packages/sdk/README.md`, the quickstart and testnet docs,
     and the site's testnet pages and scripts, which from then on format a stake in its token's own decimals.
   - Until this step the testnet stake token is the faucet token, with 18 decimals and no price. A `minBond`
     written for mainnet asks almost nothing there, and A3 keeps only the three-payer test
     ([ADR 0010](0010-what-can-be-slashed.md)). After it, A3's single-loss test applies on testnet to a loss paid
     in USDC, such as one on Base Sepolia, and ADR 0010's sentence on testnet changes with it. A loss paid in the
     faucet token still has no price.
