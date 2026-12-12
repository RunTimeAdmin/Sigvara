# ADR 0016: Hold the oracle operator bond in USDC

**Status:** Accepted · 2026-12-01. It amends decision 11 of
[ADR 0005](0005-governance-and-emergency-powers.md) and its note that a treasury payment can be a bond top-up,
decisions 6 to 8 and the consequences of [ADR 0015](0015-agent-stake-in-usdc.md), and the repayment paragraph of
[ADR 0010](0010-what-can-be-slashed.md). In `docs/token.md` it amends the
[treasury policy](../token.md#treasury-policy)'s first and fifth uses and its hold on treasury USDC, the review
triggers, the plan for the 5,000,000 SVR held for the bonds, what it says SVR is for, and its statement that scoring
epochs will be charged in SVR. Step 1 of section 7 lands with it in the repository, and in the wiki after the
merge. It changes no contract. Code references
are to main at `703c0bf`. Step 5 of section 7 was done on Arc testnet on 12 December 2026.

## 1. Context

`SigvaraOracleBond` holds each oracle operator's bond. Its token is a plain `IERC20` fixed at `initialize`, with no
setter (`src/SigvaraOracleBond.sol:91`, `:225`). Once the reputation registry names the bond registry, it takes a
proposal only from a holder of `ORACLE_ROLE` whose record `isActiveOperator` finds Active with a bond at or above
`bondAmount` (`src/SigvaraOracleBond.sol:502-509`, `src/SigvaraReputation.sol:624-628`). A slash takes part or all
of a bond and pays it to the slash beneficiary, the treasury timelock on mainnet
(`src/SigvaraOracleBond.sol:413-441`). [ADR 0010](0010-what-can-be-slashed.md), section 3, says what an operator can
be slashed for, and gives three days' public notice before any slash.

The mainnet scripts would initialize it with SVR, at 2,500,000 SVR for each operator
([token.md](../token.md#mainnet-parameters), decision 11 of ADR 0005). [ADR 0015](0015-agent-stake-in-usdc.md) moved
the agent stake to USDC and kept the operator bond in SVR, with the review token.md
[fixes for it](../token.md#when-these-get-revisited) before the mainnet registries are deployed. This ADR is that
review.

**What the bond is for.** token.md calls it what a corrupt oracle loses. What a corrupt oracle gains is measured in
dollars: a score it inflates lets an agent pass a consumer's `isTrusted` check and be paid for jobs in USDC, and a score
it deflates costs an honest agent its paid work. So the deterrent is worth what the bond is worth in dollars.

**The case for SVR**
([token.md at `703c0bf`](https://github.com/RunTimeAdmin/Sigvara/blob/703c0bf/docs/token.md#why-the-operator-bond-is-in-svr-and-the-agent-stake-in-usdc))
was that a bond fixed in SVR scales with the payoff from attacking the protocol, because both track the same thing. That needs
SVR's price to follow what Sigvara's scores are worth to corrupt, and nothing in SVR's design makes it. It is not a
claim on revenue and not a governance token ([whitepaper](../whitepaper.md#6-the-token), section 6), no protocol fee
is charged in it at launch, since `SigvaraEpochFees` is not deployed, and after ADR 0015 no agent needs it. Its price is
set by trading in its pool. So the deterrent moves with a price that nothing ties to the payoff, and each comparison
that uses the bond's value needs that price: the first review trigger compares a settlement with "the operator bond's
market value", and no Sigvara contract reads a price.

**Whom the bond deters today.** The team runs both operators, and on mainnet a slashed bond goes to the treasury, which
the team also controls. Slashing a team operator moves the bond between the team's own accounts
([whitepaper](../whitepaper.md#51-what-you-must-trust-today), section 5.1), so the bond deters only an operator run by
another party. Such an operator joins only when the admin admits it (`src/SigvaraOracleBond.sol:384`), and token.md
fixes a second review before that happens.

**Who posts it.** The treasury policy's first use lets treasury SVR post and top up bonds, "including for operators
that are not the team". A bond the treasury posts for another party puts none of that operator's own capital at risk,
and a slash of it returns the treasury's own funds to the treasury.

Operators already hold USDC: on Arc it pays for gas. Arc's USDC has an ERC-20 interface at
`0x3600000000000000000000000000000000000000` with 6 decimals ([ADR 0015](0015-agent-stake-in-usdc.md), section 1).

## 2. What any answer must keep

- **No contract reads a price** (ADR 0015, section 2).
- **A deposit books what arrived.** `depositBond` measures the balance change (`src/SigvaraOracleBond.sol:256-258`).
- **The bond is read live.** `isActiveOperator` compares the bond with the current `bondAmount`, so an operator below a
  raised figure stops being able to propose at its next epoch ([token.md](../token.md#when-these-get-revisited)).
- **A slash is announced first.** Three days' notice, and the bond stays slashable through the unbonding period, seven
  days at launch. That outlasts the notice only while the period is longer than three days (ADR 0010, section 3).

## 3. Options considered

**A. Keep SVR at 2,500,000 per operator** (decision 11 of ADR 0005). The deterrent, the first review trigger and what
an outside operator pays to join all follow SVR's pool.

**B. SVR at another figure.** Any figure of SVR has the same dependence on its price. Rejected.

**C. USDC.** Chosen. The deterrent is in the unit of the payoff, the first trigger compares two dollar amounts, and the
token is the one operators already hold. The bond registry already takes its token at `initialize`.

**D. Decide when an outside operator is admitted.** The bond would go live on SVR and be reviewed later. Rejected: the
token is fixed at `initialize`, so a later change means either a new bond registry, which `setOperatorBond` on the
reputation registry then points at, or an upgrade that migrates every bond, and both go through the timelock
(`src/SigvaraReputation.sol:689`, decision 1 of ADR 0005). Deciding now costs nothing of that.

## 4. Decision

1. **Arc mainnet's `SigvaraOracleBond` is initialized with USDC**, `0x3600000000000000000000000000000000000000`,
   6 decimals.
2. **`bondAmount` is 1,000 USDC** (`1000000000`) for each operator. It is real money to a small operator, and under the
   first review trigger it leaves room for a single settlement of up to 200 USDC before a review. While the team runs
   every operator the figure deters nothing, as section 1 says, and the review before an outside operator is admitted
   sets the figure such an operator must post.
3. **Operators post their own bonds.** The treasury policy's first use is withdrawn, and its number is kept so the other
   uses keep theirs. Treasury SVR cannot post a USDC bond, and a bond the treasury posts puts none of the operator's
   capital at risk. The team posts its two operators' bonds from its own funds.
4. **Slashing is unchanged.** ADR 0010's grounds take part or all of the bond, now in USDC, and pay it to the treasury
   timelock. A wrongful slash of a bond is repaid in USDC from the treasury's USDC, as a wrongful slash of an agent's
   stake is (ADR 0015, decision 6, whose SVR branch goes). The fifth use then repays every wrongful slash in USDC, and
   the exception to the hold on treasury USDC covers both.
5. **The review triggers.** The first compares a single settlement with the bond, both in USDC, and reviews the bond
   only, as before. The trigger on SVR's 30-day average goes, so no review rests on SVR's price. Decision 8 of
   ADR 0015 then says only that the minimum stake keeps the reviews every two quarters, when active agents pass 250
   and before an operator run by another party is admitted, which the bond keeps too.
6. **The 5,000,000 SVR held for the two bonds is no longer held for them.** It moves to the treasury timelock, where the
   treasury policy governs it like any treasury SVR: it is spent only on the policy's uses, each payment scheduled by
   the admin Safe and executed 48 hours later at the earliest (decision 13 of ADR 0005). The transfer is published in
   token.md the same day, and the acquisitions table says what the SVR is held for from then.
7. **Epoch fees are not part of this decision.** `SigvaraEpochFees` takes its token at `initialize`
   (`src/SigvaraEpochFees.sol:176`), and its deploy script would give it SVR. It is not deployed at launch, and its
   token is decided when it is. token.md says today that scoring epochs will be charged in SVR once the module is
   deployed, and from now on says that this is decided with the module.
8. **token.md says what SVR is for.** Its introduction, "When the utility starts" and "Not a promise" say that no launch
   registry holds SVR and that SVR is what the treasury pays staking rewards, operator incentives and the slashing
   committee's costs in, and its introduction says that whether epoch fees are charged in it is decided with that
   module (decision 7).

This decision does not rest on SVR's price, so no 30-day average is published with it.

## 5. Consequences

- **The deterrent keeps its dollar value**, and the first trigger needs no price.
- **No launch registry holds SVR.** The agent stake (ADR 0015) and the operator bond are in USDC, and `SigvaraEpochFees`
  is not deployed. SVR stays in the treasury, the treasury's lock and its holders' wallets, and the treasury pays it out
  only on the policy's uses.
- **The 5,000,000 SVR becomes treasury SVR at once.** Unlike the treasury's share of the first buy, which stays
  locked until 9 May 2027 ([token.md](../token.md#locked)), it can be spent on the policy's uses from the day it
  arrives, and it raises the balance the staking rewards cap, at most 5% a quarter, is measured against.
- **The team locks 2,000 USDC** in its two operators' bonds. Each comes back once its operator has left and the
  unbonding period has passed.
- **Circle can freeze USDC.** How that applies to Arc's native balance is not checked here (ADR 0015, section 5). If
  the bond registry were frozen, no deposit, withdrawal or slash could move. If an operator were frozen, it could not
  withdraw, and its bond could still be slashed. If the treasury timelock were frozen, every slash would revert at its
  transfer (`src/SigvaraOracleBond.sol:440`).
- **One unit for every stake and bond on mainnet**, USDC's 6 decimals, where ADR 0015 had two. The bond registry keeps
  its names, so its `svr()` getter returns USDC's address, as the staking contract's `svrToken()` does.
- **Reversing it.** Before the mainnet registries deploy, reversing this means reverting the step 1 change in section 7,
  and, once step 2 has run, restoring the first use, since the 5,000,000 SVR is then treasury SVR. After, it also means
  a new bond registry, with `setOperatorBond` through the timelock and every operator bonding again, or an upgrade
  through the timelock that migrates every bond.

## 6. What this does not do

- It changes no contract.
- It does not change the grounds for slashing an operator, the notice, the unbonding period or where a slashed bond
  goes.
- It does not change the agent stake (ADR 0015), SVR's supply or the staking rewards rules.
- It does not decide the token of `SigvaraEpochFees`.
- It does not move Arc testnet's bonds before step 5 of section 7.

## 7. Rollout

1. **On acceptance, in one change.**
   - `script/DeployOracleBond.s.sol` takes the bond token from its own variable. On chain 5042 it requires Arc's USDC
     at 6 decimals, and a bond of at least 1,000 USDC under a ceiling that a figure written in 18 decimals exceeds, as
     `script/Deploy.s.sol` does for the stake. Its tests change with it. `scripts/mutation/mutate-p4-floors.sh` moves
     D6 to the new figure and gains breaks of the token check and the ceiling, and its count in
     `scripts/mutation/README.md` follows. `scripts/check-mainnet.sh` checks the bond registry's token against USDC
     and its `bondAmount` against the new figure, `scripts/check-docs.mjs` reads the new unit, and
     `oracle/.env.mainnet.checker.example` names the new figure.
   - Every description of the mainnet bond and of what SVR is for changes with it. In `docs/token.md`: the
     introduction and its statement on epoch fees, the contract paragraph, what the treasury holds, the count of
     permitted purposes and the acquisitions table's purposes, the paragraphs on the 5,000,000 SVR, the treasury
     policy's first and fifth uses and its hold on treasury USDC, the mainnet parameters, why the bond is in USDC,
     the review triggers and the definition of SVR's 30-day average, what the numbers are not, "When the utility
     starts" and "Not a promise". Elsewhere: sections 5.1 and 6 of the whitepaper, decision 11 of ADR 0005 and its
     note on bond top-ups, decisions 6 to 8 and section 5 of ADR 0015, the note on the bonds in
     `script/LockTreasurySvr.s.sol`, the repayment paragraph of ADR 0010, the launch checklist, `docs/arc.md`, the
     overview's token row and the overview and roadmap rows that put oracle bonds in SVR,
     `docs/token-creation-venue.md`, the readiness review's note on the bond assets, the site's token and terms
     pages, the wiki, every link to a token.md heading that changes, and any other place a search for the mainnet
     bond finds.
2. **The 5,000,000 SVR.** The deployer sends it to the treasury timelock, and token.md publishes the transfer.
3. **A rehearsal.** The Arc testnet rehearsal in step 2 of ADR 0015's rollout deploys the bond registry on testnet
   USDC too. It states `ORACLE_BOND_AMOUNT` in USDC's 6 decimals, since the script's default is written for 18
   (`script/DeployOracleBond.s.sol:50`). Run on 1 December 2026: [usdc-rehearsal.md](../usdc-rehearsal.md).
4. **Mainnet.** The bond registry deploys with USDC, as in section 4.
5. **Arc testnet**, with step 4 of ADR 0015's rollout. The steps are in [section 10 of the
   operations runbook](../operations-runbook.md#10-moving-the-stake-and-the-operator-bond-to-usdc).
   - A new `SigvaraOracleBond` is deployed on testnet USDC with the old registry's slasher, slash beneficiary and
     guardian, which the script takes only when they are stated (`script/DeployOracleBond.s.sol:97-98`, `:106`), and
     with a testnet figure set, as the 25,000 was, above what one faucet claim gives (`oracle/README.md:866-869`).
   - Each operator deposits its bond and keeps its wallet's gas floor, since on Arc the bond and the gas come from one
     USDC balance ([docs/arc.md](../arc.md#what-is-different-about-arc)). The admin then admits it, since `admit`
     takes only a record already bonded at the figure (`src/SigvaraOracleBond.sol:384-387`). An operator that uses a
     signer names it after that with `setSigner`, which only an Active operator can call (`:331-333`).
   - `setOperatorBond` on the reputation registry then points at the new registry.
   - Only after that do the operators leave the old one. `initiateUnbond` makes a record Exiting at once
     (`src/SigvaraOracleBond.sol:277-284`). An operator the current registry does not count as active cannot
     propose (`src/SigvaraReputation.sol:624-628`), and its pending proposals cannot be finalized (`:478`,
     `:637-642`).
   - The oracle reads the registry from the reputation registry (`oracle/chain.js:508-518`) and needs no change.
   - The site's operator and slash pages format a bond in its token's own decimals from then on
     (`site/assets/explorer.js:139-145`).
   - Every file that names the old registry's address changes in the same step, and so does every description of
     the testnet bond and its token, except dated records.
