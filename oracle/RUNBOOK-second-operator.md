# Runbook: bringing up a second bonded oracle operator

Stands up a checking operator alongside the primary. Read
"Running a second operator" in [README.md](./README.md) first for why a checker audits
instead of competing; this file is the sequence, not the reasoning.

Nothing here is reversible in under a week: `initiateUnbond` starts a 7-day cooldown.
Read step 10 before you start step 3.

> **On the placeholders below.** `<THING>` marks a value you substitute. In bash the
> angle brackets are redirect operators, so pasting a line with them intact fails with
> `syntax error near unexpected token` before anything runs, including any `export` on
> the same line. For keys, read them into a variable instead of editing them into the
> command, which also keeps them out of your shell history:
>
> ```bash
> read -rs -p "key: " KEY; echo
> cast send ... --private-key "$KEY"
> ```
>
> `--private-key` still puts the key in the command's arguments, which `ps` shows for as long as
> the command runs. Prefer a keystore: import the key once with
> `cast wallet import <name> --interactive` and pass `--account <name>` instead. Keep every `.env`
> at mode 600 (`chmod 600 .env`): it holds the signing key.
## Addresses and parameters

Arc testnet, chain ID `5042002`. The bond contract, token and amount are those since 12 December 2026; the other rows were read off chain on 20 September 2026.

| | |
|---|---|
| `SigvaraReputation` | `0x6603C96275e85F724Cdf74666b399365e4cA29ed` |
| `SigvaraOracleBond` | `0xEd927B469a4082348bA436FC24Ec962A47f216a5` |
| `SigvaraIdentity` | `0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd` |
| Bond token (USDC) | `0x3600000000000000000000000000000000000000` |
| `bondAmount()` | 50 USDC (`50000000`) |
| `unbondingPeriod()` | 604800 s (7 days) |
| `challengeWindow()` | 21600 s (6 hours) |
| `activeCount()` before this runbook | 1 (still 1 as of 20 Sep 2026; the primary `0x6352B8FF…` is bonded at exactly 25,000 and Active) |
| `ORACLE_ROLE` | `0x68e79a7bf1e0bc45d0a330c573bc367f9cf464fd326078812f301165fbda4ef1` |
| `DEFAULT_ADMIN_ROLE` | `0x00…00` |

Re-read them before acting rather than trusting this table:

```bash
cast call 0xEd927B469a4082348bA436FC24Ec962A47f216a5 "bondAmount()(uint256)" --rpc-url https://rpc.testnet.arc.io
```

## Before you start

- **Separate hardware from the primary.** A checker on the same box shares its failure
  modes with the thing it is checking.
- **A different RPC provider, but only one of them actually works.** Arc testnet has
  four endpoints and they are *not* interchangeable. Measured 20 Sep 2026:

  | Provider | `eth_getTransactionReceipt` horizon | `eth_getLogs` max range | Usable |
  |---|---|---|---|
  | `rpc.testnet.arc.io` (Circle) | **~6.3 days** | 10,000 | yes, but it is the primary's |
  | `rpc.quicknode.testnet.arc.io` | **~12.9 days** | 10,000 | **yes** |
  | `rpc.blockdaemon.testnet.arc.io` | **immediate null** | 10,000 | no |
  | `rpc.drpc.testnet.arc.io` | not re-measured | **~100** | no |

  **Every endpoint prunes the transaction index; they differ only in how long.** This column
  said "yes" for the top two until it was measured properly on 3 Oct 2026, by bisecting
  block depth until receipts stopped resolving. Circle's gives up at about 1,206,000 blocks
  and QuickNode's at about 2,443,000, which at roughly 190,000 blocks a day is 6.3 and 12.9
  days. Blocks and logs keep resolving far past both: it is specifically the hash-to-receipt
  index that ages out. Blockdaemon is the same failure with a horizon short enough to notice.

  Two things follow, and the second is the uncomfortable one.

  `/attest` has an age limit nobody wrote down. `verifyPayment` fetches the receipt to read
  the transfer log, so a settlement older than the horizon is refused `not_found` even
  though the money genuinely moved. On the primary that is about six days.

  And the two operators disagree about history by a factor of two. A payment between 6.3 and
  12.9 days old is verifiable by the checker and invisible to the primary. ADR 0003 exists
  to remove asymmetry in what each operator can see, and provider retention reintroduces it
  below the code. It does not bite the pull path, which reads logs rather than receipts, and
  logs retain longer. It bites the attested path and anything that re-verifies old
  settlements, which is why payment events now store their own `blockNumber`.

  The max range read 9,999 here until it was measured again on 3 Oct 2026. It is 10,000
  *inclusive*: a span of 10,000 blocks is accepted and 10,001 returns `-32012 requested
  range too large`. The difference matters because `LOG_CHUNK_SIZE=10000` asks for exactly
  10,000 and therefore sits on the ceiling rather than one block over it. Nothing to fix,
  but the off-by-one in the old figure looked like a live misconfiguration.

  **Blockdaemon serves blocks and logs but has a truncated transaction index.** Old
  transactions resolve to `null` by hash and by receipt while their blocks resolve fine.
  Payment verification fetches the settlement transaction to read its transfer log, so a
  checker on Blockdaemon finds every agent and verifies no payment, then diverges on
  every agent for a reason that has nothing to do with the primary.

  **dRPC's free plan rejects `eth_getLogs` ranges of 1,000 blocks** while its error text
  says the limit is 10,000. 100 blocks is accepted. Scanning from `FROM_BLOCK` would take
  thousands of requests.

  So: **QuickNode**. It is the only endpoint that both serves historical receipts and
  accepts useful log ranges without being the one the primary already uses.

  **Both providers throttle sustained `eth_getLogs` bursts, and neither is worse than the
  other.** Measured 3 Oct 2026 by issuing thirty 10,000-block scans back to back: QuickNode
  refused 19 of 30 with `-32005`, Circle's endpoint refused 20 of 30. Individual calls are
  cheap, about 120ms for a 10,000-block window, so the limit is on request *rate* and not
  on per-call cost. The scanner used to have no pacing between chunks, which made a long
  catch-up fragile: `scanRange` wrapped each call in `readWithBackoff` with four attempts, so
  a few hundred consecutive chunks would probably exhaust one of them, throw, and leave the
  checkpoint unadvanced for a full retry next epoch.

  Two consequences worth knowing before debugging from error codes. A range of 20,000
  returns `-32005 rate limit exceeded` rather than a range error, so that code does not
  reliably mean throttling. And the checker's extra read noise is checker mode doing more
  work per epoch, not a worse endpoint, which is where this runbook previously pointed.

  **It throttles this operator in normal running, and that is visible rather than fatal.**
  Nearly every epoch logs `getPendingScore failed (CALL_EXCEPTION), retrying in 500ms` and
  recovers; `readWithBackoff` treats a no-data `CALL_EXCEPTION` as transport rather than a
  revert, which is exactly this case. Occasionally a write is refused with `-32005 rate
  limit exceeded`, and that one costs the epoch's work for that agent.

  Writes are **not** retried, deliberately: proposing and finalizing race other parties for
  one slot, and resending something that may already be in the mempool is how you pay twice.
  A throttled write is counted as `sigvara_oracle_propose_throttled_total` or
  `sigvara_oracle_finalize_throttled_total`, apart from `sigvara_oracle_propose_total{result="error"}`
  and `sigvara_oracle_finalize_total{result="error"}`, which should keep meaning that this operator could not do its job. The
  next epoch retries on its own, so the cost is up to an hour of delay, against a six-hour
  challenge window. A scoring read still refused once its retries run out costs that agent's epoch the
  same way, before its proposal is sent. It is logged as `RPC throttled one of its reads` and counted as
  `sigvara_oracle_agents_held_by_throttled_read_total`, not as a throttled proposal.

  If those counters climb, **do not lower `LOG_CHUNK_SIZE`.** An earlier version of this
  runbook said to, on the theory that a wide `eth_getLogs` spends the budget. Measurement
  on 3 Oct 2026 says the opposite: a 10,000-block window costs about 120ms and the limit is
  on request rate, so a smaller chunk means more calls over the same span and makes
  throttling worse rather than better. 10,000 is also the provider ceiling, so there is no
  headroom upward either.

  What helps is pacing, and `scanRange` now does it: `PAYMENT_SCAN_PACE_MS`, default 500ms
  between `getLogs` calls, which is the measured sustainable rate rather than a guess. The
  limiter is a bucket of roughly 60 requests, so 250ms clears the first 60 calls and then
  fails every one after it, while 500ms sustained 72 of 72 on both endpoints. It costs
  nothing in steady running, where an epoch is a single call, and it is what makes a long
  catch-up a two-minute wait instead of a coin flip.

  Beyond that: raise the plan, or accept it, since reads recover through backoff and a
  throttled write costs at most an hour's delay against a six-hour challenge window. The
  primary is on a different provider and throttles the same way under burst, so this is not
  something a change of endpoint fixes.

  The check that matters is not "do they agree on `getTotalScore`". That is an
  `eth_call` at head and all four pass it, which is exactly how Blockdaemon got
  recommended here in the first place. Test the two calls payment verification actually
  depends on:

  ```bash
  # a settlement transaction old enough to be outside any recency window
  curl -s -X POST $RPC -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_getTransactionReceipt","params":["<OLD_TX>"]}'
  # and a log range the size the scanner will actually request
  curl -s -X POST $RPC -H 'content-type: application/json' \
    -d '{"jsonrpc":"2.0","id":1,"method":"eth_getLogs","params":[{"fromBlock":"0x...","toBlock":"0x...","address":"<IDENTITY>"}]}'
  ```
- **50 USDC**, plus USDC for gas. USDC is both the bond token and the native gas token on
  Arc. Since 12 December 2026 the bond is USDC; the earlier 25,000 SVR figure was sized
  against the testnet faucet (`SVRToken.faucet()` mints at most 10,000 per address per day),
  and those retired contracts still hold the old bonds.
- **Access to the `DEFAULT_ADMIN_ROLE` wallet**, for steps 4 and 5. If that is a
  multisig, those two steps are proposals, not transactions, and this runbook stalls
  until they are executed.

## 0. Raise the operator bond (once, admin)

**Already done on Arc testnet**, 20 September 2026: the floor is 25,000 and the primary
is bonded at exactly that. Kept here because the sequence is the part worth reusing, and
because mainnet will need it again.

The bond was 1,000 SVR, which on this testnet bonded nothing: `SVRToken.faucet()` mints
up to 10,000 per address per day to anyone, so the bond was a tenth of one free daily
claim and an operator could sybil the set for free. 25,000 puts it two and a half days
of claims out of reach.

**Order matters, and getting it wrong stops scoring.** `isActiveOperator` is evaluated
live:

```solidity
return op.status == Status.Active && op.bond >= bondAmount;
```

There is no grandfathering. The moment `bondAmount` exceeds the *primary's* posted bond,
`_requireBondedOracle` rejects it and every `proposeReputation` reverts with
`OracleNotBonded`. The oracle keeps running and logging hourly failures while no score
is proposed, which is a quiet way to break the protocol.

So: read the primary's bond, top it up if needed, and only then raise the floor.

```bash
# 1. what the primary has posted
cast call 0x3c9c12F27DDCa7048840eE3fbF0CAa1C547D8171   "operators(address)(uint256,uint8,uint256)" <PRIMARY_ORACLE_ADDRESS>   --rpc-url https://rpc.testnet.arc.io

# 2. if the first number is below 25000e18, top it up FROM THE PRIMARY'S WALLET first
cast send 0x41De2D6D55318e197a00E8f5B496eA2790e23E6c   "approve(address,uint256)" 0x3c9c12F27DDCa7048840eE3fbF0CAa1C547D8171 25000000000000000000000   --rpc-url https://rpc.testnet.arc.io --private-key <PRIMARY_ORACLE_KEY>
cast send 0x3c9c12F27DDCa7048840eE3fbF0CAa1C547D8171   "depositBond(uint256)" <TOP_UP_AMOUNT_WEI>   --rpc-url https://rpc.testnet.arc.io --private-key <PRIMARY_ORACLE_KEY>

# 3. only now raise the floor, from the admin wallet
cast send 0x3c9c12F27DDCa7048840eE3fbF0CAa1C547D8171   "setBondAmount(uint256)" 25000000000000000000000   --rpc-url https://rpc.testnet.arc.io --private-key <ADMIN_KEY>

# 4. confirm the primary survived the raise
cast call 0x3c9c12F27DDCa7048840eE3fbF0CAa1C547D8171 "isActiveOperator(address)(bool)"   <PRIMARY_ORACLE_ADDRESS> --rpc-url https://rpc.testnet.arc.io   # must be true
```

If step 4 returns `false`, the primary is below the new floor and is no longer scoring.
Top it up; the floor does not need to be lowered again.

Mainnet is a separate decision. 25,000 of a 1,000,000,000 supply is 0.0025%, chosen here
against a faucet rather than against what corrupting a score is worth.

## 1. Generate the checker wallet

**The box needs a signing tool first.** A bare VPS has no foundry, and this is not a
one-off need: steps 3 and 10 sign `approve`, `depositBond` and `initiateUnbond` with the
checker's own key, so whatever runs the operator has to be able to sign for its bond for
as long as it holds one.

```bash
# Do not pipe an installer from the network into a shell on the box that holds the key.
# Install a specific release and check it:
#   1. Take the Foundry version your CI runs (the "forge" line of a recent CI log).
#   2. Download that tag's linux amd64 archive and its checksum from
#      https://github.com/foundry-rs/foundry/releases and compare the SHA-256.
#   3. Unpack only the binaries you need:
tar -xzf foundry_<TAG>_linux_amd64.tar.gz -C /usr/local/bin forge cast
cast --version
```

Then, on the checker box rather than on a laptop:

```bash
cast wallet new
```

Generating elsewhere and pasting the key in works and is faster, but be clear about what
it costs: the key then exists in two places and in a second shell history. The difference
is thinner than it sounds either way, because the key has to end up in `.env` on that box
regardless; generating there makes it one copy instead of two.

If you would rather not install a toolchain, the `node:24-alpine` image the oracle already
uses can generate the pair without one. It does not solve the signing problem in step 3:

```bash
docker run --rm node:24-alpine sh -c   "npm i -q ethers@6.17.0 >/dev/null 2>&1 && node -e \"const w=require('ethers').Wallet.createRandom();console.log(w.address);console.log(w.privateKey)\""
```

This key is a distinct operator. It must not be the primary's key: two processes signing
with one key share a nonce and would serialise against each other, and an operator set
where both members are the same address is a set of one wearing two hats.

Record the address. The private key goes straight into the checker's environment file (step 6: `.env` for
`deploy/docker-compose.checker.vps.yml`, `oracle/.env.checker` for `deploy/docker-compose.checker.yml`) and
nowhere else.

## 2. Fund it for gas

Send a small amount of USDC to the checker address. It pays gas for `depositBond`, for
`finalizeReputation` on scores it agrees with, and for failover proposals. It does not
pay epoch fees; see step 6.

```bash
cast balance <CHECKER_ADDRESS> --rpc-url <CHECKER_RPC>
```

## 3. Post the bond

`depositBond` uses `safeTransferFrom`, so approve first. Two transactions, both from the
checker wallet:

```bash
cast send 0x3600000000000000000000000000000000000000 \
  "approve(address,uint256)" 0xEd927B469a4082348bA436FC24Ec962A47f216a5 50000000 \
  --rpc-url <CHECKER_RPC> --private-key <CHECKER_KEY>

cast send 0xEd927B469a4082348bA436FC24Ec962A47f216a5 \
  "depositBond(uint256)" 50000000 \
  --rpc-url <CHECKER_RPC> --private-key <CHECKER_KEY>
```

Confirm the status is `Bonded` (enum: `0 None, 1 Bonded, 2 Active, 3 Exiting`):

```bash
cast call 0xEd927B469a4082348bA436FC24Ec962A47f216a5 \
  "operators(address)(uint256,uint8,uint256)" <CHECKER_ADDRESS> --rpc-url https://rpc.testnet.arc.io
```

**This is the point of no return.** From here the bond can only leave via
`initiateUnbond` plus a 7-day wait, and it is slashable throughout.

## 4. Admit it to the operator set

From the `DEFAULT_ADMIN_ROLE` wallet. `admit` reverts (`WrongStatus` with no deposit, `InsufficientBond` with a short one) if
step 3 did not land, so it is safe to attempt.

First check that the address never signed for another operator: no `SignerSet` log on the bond registry names it as the
signer (the second indexed topic). If one does and the address still holds `ORACLE_ROLE` on `SigvaraReputation`, admitting
it makes every proposal it left pending as that operator's signer finalizable again. Revoke the role before admitting, and
grant it again in step 5.

```bash
cast send 0xEd927B469a4082348bA436FC24Ec962A47f216a5 \
  "admit(address)" <CHECKER_ADDRESS> \
  --rpc-url https://rpc.testnet.arc.io --private-key <ADMIN_KEY>
```

Verify, and check the set actually grew:

```bash
cast call 0xEd927B469a4082348bA436FC24Ec962A47f216a5 "isActiveOperator(address)(bool)" <CHECKER_ADDRESS> --rpc-url https://rpc.testnet.arc.io   # true
cast call 0xEd927B469a4082348bA436FC24Ec962A47f216a5 "activeCount()(uint256)" --rpc-url https://rpc.testnet.arc.io                             # 2
```

## 5. Grant `ORACLE_ROLE`

Bonding is not authorisation. `proposeReputation` checks both: `onlyRole(ORACLE_ROLE)`
and then `_requireBondedOracle()`. From the `DEFAULT_ADMIN_ROLE` wallet:

```bash
cast send 0x6603C96275e85F724Cdf74666b399365e4cA29ed \
  "grantRole(bytes32,address)" \
  0x68e79a7bf1e0bc45d0a330c573bc367f9cf464fd326078812f301165fbda4ef1 <CHECKER_ADDRESS> \
  --rpc-url https://rpc.testnet.arc.io --private-key <ADMIN_KEY>

cast call 0x6603C96275e85F724Cdf74666b399365e4cA29ed "hasRole(bytes32,address)(bool)" \
  0x68e79a7bf1e0bc45d0a330c573bc367f9cf464fd326078812f301165fbda4ef1 <CHECKER_ADDRESS> \
  --rpc-url https://rpc.testnet.arc.io   # true
```

A checker that never proposes would not strictly need this, but then its failover half
does nothing, and the failure is invisible until the primary is already down.

**If the bond is owned by another key.** The bond can belong to a cold key or a Safe, with the
key on this host named as its signer. Then the owner makes the `depositBond` call in step 3, and
once the operator is admitted it calls `setSigner(<CHECKER_ADDRESS>)` on `SigvaraOracleBond`. The
grant above is unchanged and goes to the signer. The host's wallet needs gas and no bond token, and
`isActiveOperator(<CHECKER_ADDRESS>)` reads true, so the checker logs `bonded operator check
passed` at startup. `clearSigner()` from the owner revokes it in one transaction. See
`docs/arc.md`, section 4b. `setSigner` is on the Arc testnet bond registry since its upgrade to `main`, so
there too the bonded address and the signing address can differ.

## 6. Configure

Start from [`.env.checker.example`](./.env.checker.example), not from `.env.example` and
never from the primary's `.env`. It carries every value already filled in except the key,
including the scoring inputs, which must match the primary **exactly**: a different
half-life or fee unit guarantees divergence on every agent and tells you nothing about
whether the primary is honest. Payment scanning is one of those inputs: match the primary on
`PAYMENT_SCAN_ENABLED` and `PAYMENT_SCAN_FROM_BLOCK`, because one operator scanning and the other
not diverges on every agent with a payment the other missed. Match it on `SCORE_REFRESH_HOURS` and `MAX_WRITES_PER_EPOCH` too: with a shorter refresh than the primary's, the checker covers slots the primary leaves empty on purpose.

Four settings are not negotiable, and the process refuses to start if the first two are
wrong:

```dotenv
ORACLE_MODE=checker
DIVERGENCE_TOLERANCE=3          # validated at startup; max 10
EPOCH_HOURS=1                   # MUST be below half the challenge window (6h)
CHECKER_GRACE_MINUTES=120       # above the PRIMARY's epoch; default twice EPOCH_HOURS, refused below one epoch
FEE_REGISTRY_ADDRESS=           # MUST be empty
RPC_URL=https://rpc.quicknode.testnet.arc.io     # NOT the primary's provider
ORACLE_PRIVATE_KEY=<CHECKER_KEY>
ORACLE_STATE_PATH=/data/oracle-state.json        # its own volume, not the primary's
HOST=0.0.0.0                                     # required for the port mapping to work
ORACLE_ADMIN_TOKEN=<openssl rand -hex 32>        # required BECAUSE host is not loopback
IDENTITY_ADDRESS=0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd
REPUTATION_ADDRESS=0x6603C96275e85F724Cdf74666b399365e4cA29ed
```

Why those four:

- **`FEE_REGISTRY_ADDRESS` empty.** A checker does not bill. A fee registry that predates
  the once-per-epoch charge would debit the agent a second time for one scoring epoch,
  and a current one would refuse the second charge while the two operators raced for the
  first. Startup refuses the combination outright.
- **`EPOCH_HOURS` under 3.** A proposal is only auditable while it sits in
  `pendingScores`. On a longer cadence the checker misses proposals and reports an empty
  `/divergence`, which reads as "checked, found nothing".
- **`DIVERGENCE_TOLERANCE` a plain number.** `Number('3 points')` is `NaN`, and every
  comparison against `NaN` is false. An unvalidated tolerance would not make the checker
  noisy, it would make it agree with everything. Startup rejects it, but do not rely on
  that to catch a typo you could avoid.
- **Its own state file.** Sharing the primary's would mean sharing the payment
  observations the score is computed from, which is most of what is being checked.

Do not copy the primary's `.env`. It carries the primary's key and its fee registry.

The example also sets `EXPECTED_CHAIN_ID`, which is not one of the four but is worth
keeping. A checker whose RPC fails over onto another chain would audit the primary against
that chain's payments and report a divergence in the primary. With the id set, the process
stops at startup if the RPC is on another chain, and skips an epoch if it moves there later.

Set `PAYER_OUTCOMES`, `PAYER_OUTCOMES_PUBLISH` and `PAYER_OUTCOMES_PEERS` as the primary does
(`.env.checker.example`:109-118).

## 7. Deploy

**There are two compose files and they are not interchangeable.** Picking the wrong one
is the most likely way to waste an afternoon here.

`deploy/docker-compose.checker.vps.yml` is the one you almost certainly want. It has no build
stage; it fetches the one commit named by `SIGVARA_COMMIT` in `.env` (the full 40-character
hash of a commit on `main` that you have read; use the primary's) from GitHub inside the
container on every start, the same way the primary is deployed. Nothing on the host to check
out, nothing to `git pull`, nothing to rebuild. Copy it and your `.env` to
`/docker/sigvara-checker/` on the checker box:

```bash
cd /docker/sigvara-checker && chmod 600 .env && docker compose -f docker-compose.checker.vps.yml up -d
docker compose -f docker-compose.checker.vps.yml logs --tail=30 checker
```

`deploy/docker-compose.checker.yml` builds from `./oracle` and needs a repository checkout on the
host. Use it only if you actually have one.

`up -d` on first run, after any `.env` change, and to deploy: change `SIGVARA_COMMIT`, then
`up -d`. A plain `restart` re-fetches the same pinned commit and does **not** re-read `env_file`.

Because both oracles are pinned to the same commit, they run the same scoring code by construction. That
matters more than it sounds: the factor weights changed on 20 September 2026, and a
checker left on older code would disagree with the primary about every single agent while
reporting it as a divergence in the primary.

Expect in the log:

```
[oracle] CHECKER mode — audits pending proposals, tolerance 3 points. …
[oracle] bonded operator check passed (registry 0x3c9c12F2…)
```

If it says `WARNING: this wallet is neither an admitted operator`, step 4 did not land.

## 7a. Seed the state BEFORE the first epoch

Do this immediately after step 7, before the checker's first epoch completes. The
ordering is the whole point of this step.

A fresh checker has no `paymentEvents`, and outcomes are the part of state a rescan cannot
rebuild: they arrive over HTTP, not from the chain. A payment scan refills the payments
but never an outcome. So its first epoch computes `successScore` 0 for every agent, and
`ageScore` 0 until it holds an activity window. It records a divergence against the
primary for both, and it is wrong on both.

That record does not go away when the next epoch agrees. `/divergence` is an append-only
log bounded per agent and pruned by age, not a current-state flag, because a committee
reviewing a disagreement needs its history. A checker cannot retract an opinion it has
since revised.

**With a watcher running, that record pages someone.** The watcher classifies a
divergence by re-reading the disputed slot: same proposal and window still open means
`actionable`, and it alerts with a `rejectReputation` instruction and a countdown. It has
no way to know the checker changed its mind, because the checker does not say so. The
alert clears when the proposal turns over and the record classifies as `superseded`,
which bounds the damage to one proposal's lifetime, but until then it is a false alarm
against the primary complete with remediation steps. This happened on the first bring-up:
the watcher's opening alert was about the checker's own empty state.

A false alert nobody can clear is how real ones get ignored. Seed first.

Re-post the settlement transactions of every payment the primary has counted. The checker
re-verifies each against the chain and re-reads the settlement time from the block, so
decay and tenure come out identical rather than approximated:

```bash
TOKEN=$(grep '^ORACLE_ADMIN_TOKEN=' .env | cut -d= -f2)
curl -s -X POST http://127.0.0.1:3031/attest \
  -H "Content-Type: application/json" -H "Authorization: Bearer $TOKEN" \
  -d '{"didHash":"<DID>","payment":{"txHash":"<SETTLEMENT_TX>"}}'
unset TOKEN
```

Add `"success":true` or `"success":false` to the body only where the primary's
`/evidence/<DID>` shows that outcome for the hash, and leave it out where the primary shows
none (a payment its scan found carries no outcome). The outcome is part of each Merkle
leaf, so a checker that records a different one computes a different root and a different
`successScore`. Skip payments whose `/evidence` outcome is `payer_signed`: the first epoch
imports them.

A `{"error":"transaction not found or not yet mined"}` here means the RPC cannot see
historical transactions, not that the transaction is missing. Re-read the provider table
above.

## 8. Verify

```bash
curl -s http://127.0.0.1:3031/health
curl -s http://127.0.0.1:3031/divergence
```

`/divergence` should report `"mode":"checker"` and `"seesProposals": true`. If
`seesProposals` is `false`, `EPOCH_HOURS` is too long and this checker is not actually
auditing anything, whatever the empty divergence list suggests.

Then leave it for one challenge window plus one epoch (about 7 hours on Arc testnet) and check that
`sigvara_oracle_checker_comparisons_total{verdict="agreed"}` on `/metrics` is climbing while
`sigvara_oracle_finalize_total{result="success"}` and `sigvara_oracle_propose_total{result="success"}` stay
flat: the checker compares each proposal and leaves the finalize and the next proposal to the primary.
`sigvara_oracle_checker_deferred_total{action="finalize"}` climbs only when a checker epoch lands between a
window closing and the primary's finalize, so a healthy checker can hold it at zero. The finalize and propose
counts climb only when the primary is `CHECKER_GRACE_MINUTES` late. A checker whose agreed count stays at
zero is not comparing anything.

## 9. When a divergence fires

A divergence is not proof the primary is wrong. It is a disagreement between two
independent recomputations, and the checker can be the broken one. Every entry in
[`docs/divergence-log.md`](../docs/divergence-log.md) so far was the checker's own cold
start, a known reweight skew, an evidence delivery gap or the checker counting payments
that settled after the proposal, not misconduct.

Whatever you conclude, write it down there, including the cases where the checker was
the broken one. A checker that reports disagreements and never publishes outcomes is
worse than no checker: a reader finds an unexplained accusation against the primary and
nothing else. A log containing only vindicated findings is a marketing document.

### Triage

Set these first; every command below uses them.

```bash
DID=0x…                      # didHash from the divergence record
RPC=https://rpc.testnet.arc.io
REP=0x6603C96275e85F724Cdf74666b399365e4cA29ed
```

**0. Are they even running the same code?** The cheapest question, and it was
unanswerable until `/health` started reporting a commit.

```bash
for U in https://oracle.sigvara.xyz https://checker.sigvara.xyz; do
  printf "%-32s " "$U"
  curl -sf $U/health | grep -o '"commit":[^,}]*'
done
```

Different commits do not by themselves explain a divergence, and matching ones do not
clear anyone. What they tell you is which explanation to rule out first. The 20:31 entry
below was partly a reweight skew, two oracles applying different factor caps to the same
evidence, and that took a while to see precisely because there was no way to ask this.

`"commit":null` means the operator does not report one, which is the honest answer for a
deployment that predates this or was built another way. It is not evidence of anything.

**Do not treat a reported commit as proof.** It is whatever that operator's container put
in an environment variable. A dishonest operator prints whatever it likes, and nothing
here is verified against the code actually executing. It catches the failure that
actually happens, which is a box that missed a deploy. For adversarial questions the
evidence endpoints are the answer, because those recompute against the chain.

**1. Read the record.** `factors` names the factor that moved, which usually names the
cause.

```bash
curl -s https://checker.sigvara.xyz/divergence/$DID
```

A delta on `feeScore` or `successScore` means the two oracles saw different payments.
A delta on `ageScore` alone, with the checker at 0, usually means the checker has no
payment events yet: that is a cold start, not a finding. The 20:31 entry of 2026-09-20 in
the log shows the earlier behaviour, where the checker fell back to the calendar curve
and read higher.

**2. Is the disputed proposal still live?** Past the window there is nothing to reject and
the score is already final.

```bash
cast call $REP "getPendingScore(bytes32)" $DID --rpc-url $RPC
cast call $REP "challengeWindow()(uint256)" --rpc-url $RPC
cast block latest --field timestamp --rpc-url $RPC
```

`PendingScore` nests `ReputationData`, which is seven fields (six scores plus
`lastUpdated`), so in the returndata `proposedAt` is word index 7, the eighth 32-byte
word, and `exists` is word 8. Counting the scores and stopping at six lands on
`lastUpdated`, which on a live proposal often holds the same value, so that mistake does
not announce itself.

The proposal is live while `block.timestamp < finalizableAt`, which is word 11 of the
returndata and is fixed when the proposal is made. Where that word is zero or absent (a
proposal from before it existed, which on the Arc testnet means any made before its upgrade to
`main`), the rule is `proposedAt + challengeWindow > block.timestamp`. If `exists`
(word 8) is zero, or the slot holds a *different* `proposedAt` than the record, the disputed
proposal has already turned over: the record is `superseded`, still visible, no longer
actionable. A finalize clears only `exists` and leaves the proposal's other words in place,
so a finalized proposal does not read as an empty slot.

**3. Diff the inputs before blaming either side.** This is the step that decides it.

These use `jq`, which is not installed on a stock Ubuntu box and was not on the first
checker host. A missing `jq` prints an error to stderr and nothing to stdout, so the
commands below produce two empty files, and the emptiness checks exist because of it.
Install it first, or the step fails by looking like agreement:

```bash
command -v jq >/dev/null || apt-get install -y jq
```

```bash
curl -sf https://oracle.sigvara.xyz/evidence/$DID  | jq -r '.evidence[].txHash' | sort > /tmp/primary.txt
curl -sf https://checker.sigvara.xyz/evidence/$DID | jq -r '.evidence[].txHash' | sort > /tmp/checker.txt

# Both non-empty, or the comparison below is meaningless.
wc -l /tmp/primary.txt /tmp/checker.txt
[ -s /tmp/primary.txt ] && [ -s /tmp/checker.txt ] && diff /tmp/primary.txt /tmp/checker.txt
```

Check the counts before reading the diff. Two empty files differ in nothing, so a missing
`jq`, a typo in the didHash or a failed request produces silence that reads exactly like
"the two oracles agree". That is the wrong way for this step to fail, because agreement
is the conclusion that ends the investigation. `curl -sf` and the `-s` guards make a
broken fetch look broken.

Comparing `evidenceRoot` is the faster first pass, and tells you something the txHash
list does not:

```bash
for U in https://oracle.sigvara.xyz https://checker.sigvara.xyz; do
  curl -sf $U/evidence/$DID | jq -r '"\(.count)\t\(.evidenceRoot)"'
done
```

Different roots with different counts is the expected shape of a fan-out gap. To tell
that from a rewrite, ask whether the checker's whole tree survives inside the primary's:

```bash
CR=$(curl -sf https://checker.sigvara.xyz/evidence/$DID | jq -r .evidenceRoot)
curl -sf https://oracle.sigvara.xyz/evidence/$DID \
  | jq --arg r "$CR" '[.evidence[] | select(.proof | index($r))] | length'
```

Non-zero means the checker's root is an internal node of the primary's tree: the primary's
evidence is the checker's plus additions, with the old leaves committed unchanged. That is
the signature of an operator that fell behind, and it is arithmetic rather than either
operator's word. A primary that had dropped or altered an earlier payment could not
produce a tree containing the old subtree root.

Worked example, the 2026-09-20 23:51 entry: primary 8 leaves under `0xd4a95f…`, checker 2
under `0xb07cdf…`, and `0xb07cdf…` appears in the proofs of 2 of the primary's 8 leaves.
Recomputing `keccak(sorted(leaf1, leaf2))` from the checker's own two leaves reproduces it
exactly.

Attestations arrive over HTTP, not from the chain, so one operator can hold a settlement
the other has never been told about. **A payment the checker is missing is not evidence
against the primary.** Verify each disputed hash against the chain yourself rather than
taking either operator's word:

```bash
cast tx <txHash> --rpc-url $RPC
```

If the transfer is real and matches the attested payer, amount and time, the primary
counted a genuine payment the checker never received. That is an attestation fan-out gap:
an operational finding about your own delivery, not misconduct. Seed the checker with the
missing settlements (step 7a) and the next epoch agrees.

The case that is *not* benign is the reverse: a hash in the primary's evidence that does
not exist on chain, or does not match the amount and payer it was attested with. That is
the one the committee exists for.

**4. Only if the disagreement survives step 3** is it a committee matter.

```bash
cast send $REP "rejectReputation(bytes32)" $DID \
  --rpc-url $RPC --private-key $COMMITTEE_KEY
```

From the `SLASHING_COMMITTEE_ROLE` wallet, inside the window.

Nothing here is automatic. The contract does not require the two oracles to agree, and
the checker cannot reject anything itself; it can only make the disagreement legible.

## 10. Backing out

```bash
docker compose -f docker-compose.checker.vps.yml down
cast send 0xEd927B469a4082348bA436FC24Ec962A47f216a5 "initiateUnbond()" \
  --rpc-url <CHECKER_RPC> --private-key <CHECKER_KEY>
# 7 days later:
cast send 0xEd927B469a4082348bA436FC24Ec962A47f216a5 "withdrawBond()" \
  --rpc-url <CHECKER_RPC> --private-key <CHECKER_KEY>
```

Stopping the container is enough to stop it writing. Unbonding is only needed to get the
50 USDC back, and the bond stays slashable for the whole cooldown.

Governance can also force this with `removeOperator(address)` from
`DEFAULT_ADMIN_ROLE`, and should revoke `ORACLE_ROLE` at the same time. Revoking the
role alone leaves a bonded operator that cannot propose; removing the operator alone
leaves an address holding `ORACLE_ROLE` whose proposals now revert on the bond check.
Neither half is a clean removal on its own. Either one also stops whatever that key still has
pending from being finalized, so a successor has to replace it (`docs/arc.md`, section 4b).

## 11. The watcher

A checker that records a disagreement nobody reads inside six hours has done nothing. The
watcher closes that: it polls `/divergence`, re-reads each disputed slot on chain, and
alerts while the committee can still reject, escalating as the window closes.

**It must run on a third host**, and the reason is more specific than defence in depth.
The watcher notifies on state changes only, never on a healthy poll, so nothing
downstream can distinguish a quiet watcher from a dead one. Share a host with the checker
and one failure silences both, with the silence reading as "nothing to report". An
external dead-man's switch does not rescue it either, because there is no heartbeat to
miss.

### Reaching the checker from another host

The checker publishes to `127.0.0.1:3031`. Something has to expose `/health`,
`/divergence` and `/evidence/`, and nothing else.

Use whatever already terminates 80/443 on that box. On the first deployment that was a
system nginx serving five unrelated sites, and a second server fighting it for the port
was not an improvement. nginx runs on the host and the checker publishes to host
loopback, so the proxy target is simply `127.0.0.1:3031`: no Docker networking, no shared
external network, and no reason to recreate the checker.

```bash
# <COMMIT> is the SIGVARA_COMMIT you deploy, not "main". Read the file before you load it into
# the web server: it will serve anything it is told to.
curl -s -o /etc/nginx/sites-available/checker.<domain> \
  https://raw.githubusercontent.com/RunTimeAdmin/Sigvara/<COMMIT>/oracle/nginx-checker.conf.example
ln -sf /etc/nginx/sites-available/checker.<domain> /etc/nginx/sites-enabled/
nginx -t            # NOT optional: a bad config takes down every site this nginx serves
systemctl reload nginx
certbot --nginx -d checker.<domain>
```

Point a DNS A record at the checker's host first, or certbot's challenge has nowhere to
land.

Then prove the surface is what you think it is, rather than assuming:

```bash
DID=<a didHash this checker has scored>

# /health now carries "commit": the sha the container cloned, or null.
for P in /health /divergence /divergence/$DID /evidence/$DID; do
  printf "%-22s %s\n" "$P" "$(curl -s -o /dev/null -w '%{http_code}' https://checker.<domain>$P)"
done
printf "%-22s %s\n" "/evidence/0x00" \
  "$(curl -s -o /dev/null -w '%{http_code}' https://checker.<domain>/evidence/0x00)"
for P in /attest /epoch /flag /link /metrics /score/0x00 /; do
  printf "%-22s %s\n" "$P" "$(curl -s -o /dev/null -w '%{http_code}' https://checker.<domain>$P)"
done
```

The first loop must be `200`, the last all `404`. A write path answering anything else
means the config matched more broadly than intended.

`/evidence/0x00` must be **400**, and the distinction matters. A malformed didHash is
rejected by the service, so 400 proves the request reached it. 404 there means nginx
answered instead and the `/evidence/` location is missing or misspelled. Asserting 404
would pass in both cases and test nothing, which is how a check quietly stops checking.

### Deploying it

```bash
mkdir -p /docker/sigvara-watcher && cd /docker/sigvara-watcher
# <COMMIT> is the SIGVARA_COMMIT you deploy, not "main". Read both files before you use them.
curl -sO https://raw.githubusercontent.com/RunTimeAdmin/Sigvara/<COMMIT>/deploy/docker-compose.watcher.vps.yml
curl -s -o .env https://raw.githubusercontent.com/RunTimeAdmin/Sigvara/<COMMIT>/oracle/.env.watcher.example
chmod 600 .env
sed -i 's|^CHECKER_URL=.*|CHECKER_URL=https://checker.<domain>|' .env
docker compose -f docker-compose.watcher.vps.yml up -d
docker compose -f docker-compose.watcher.vps.yml logs --tail=20
```

It holds no key, mounts no state and signs nothing, so this is the lowest-stakes
deployment in the system. Worst case it is noisy.

Expect on a healthy start:

```
[watcher] watching https://checker.<domain> every 300s, webhook off, read-only (no key)
```

### Set WEBHOOK_URL

`webhook off` in that line means every alert goes to a container log on a host nobody is
watching. The component exists for 3am and in that state it cannot reach anyone at 3am.
Treat an unset `WEBHOOK_URL` as an incomplete deployment rather than an optional extra.

### If its first alert fires immediately

Check the `at` timestamp on the divergence before treating it as a finding. A checker
brought up without seeding its state (step 7a) records a divergence caused by its own
empty `paymentEvents`, and that record is append-only: the checker cannot retract an
opinion it has since revised. The watcher will classify it `actionable` and alert with
remediation steps, because from the chain's point of view the proposal really is still
live and still rejectable.

It clears itself when that proposal turns over and the record classifies as `superseded`,
so the damage is bounded by one proposal's lifetime. Do step 7a first and it never
happens.
