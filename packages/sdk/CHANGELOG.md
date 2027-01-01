# Changelog

## 1.0.0-alpha.26

### Fixed: a DID document for an agent that is not registered

`SigvaraVerifier.buildDidDocument` answered for an unregistered agent with a document naming an all-zero key and a
zero operator. It now throws.

### Fixed: a gate's `challengeSecret` in logs

`SigvaraGate` kept the secret in an ordinary property, so `console.log(gate)` and `JSON.stringify(gate)` printed it.

## 1.0.0-alpha.25

### Fixed: `sigvara-mcp` read stakes from the retired Arc testnet staking contract

On 12 December 2026 the Arc testnet stake moved to USDC, on a new staking contract at
`0xf608922C76Ba5a93CE2B233310cE8DcE23A359C3`. The Arc testnet default in `sigvara-mcp` still named the earlier one,
`0xA69d62B2a6774D21A2c15d5d83b27277eD31d35B`, so `sigvara_check_agent` and `sigvara_stake` could report an agent
holding the minimum stake when it had not staked again in USDC, and report no stake for one that had. The default is
now the new contract, and `SIGVARA_STAKING` still overrides it. The README gives the current `SigvaraReader`
address, and says `minBond` counts in the stake token's base units (6 decimals for USDC).

### Changed: `ws` 8.23 or later in the SDK's own install

ethers 6.17.0 pins `ws` at 8.21.0, below the first release that bounds automatic pong replies. The SDK's
`overrides` hold it at 8.23.0 or later for the SDK's own builds and tests. npm applies an override only at the root
of an install, so a project that installs the SDK gets the `ws` that ethers names unless it sets the same override.
The SDK opens no WebSocket.

## 1.0.0-alpha.24

### Added: asking for and reading Sigvara's answer in the ERC-8004 Validation Registry

`requestValidation(signer, agentId, deployment)` opens the one validation request an ERC-8004 agent needs for
Sigvara to answer it with its linked Sigvara agent's score, and refuses when the agent has asked already, since a
second request would never be answered. `readValidation(provider, agentId, deployment)` reads the answer through
the request SigvaraValidator keeps, as `answered` with the score and `lastUpdate`, `retired`, or `none`, at a cost
that does not grow with the agent's requests. `validationRequestFile` builds the request's URI and hash, and
`ARC_TESTNET_VALIDATION` holds the Arc testnet addresses. See ADR 0014.

## 1.0.0-alpha.23

### Fixed: the x402 guard checked only the body when it could not read the header

`x402OffersFrom` skipped a `PAYMENT-REQUIRED` header it could not decode and returned the body's offers alone, so
`sigvaraX402Fetch` checked only the payees in the body. An x402 v2 client acts on the header, and one whose base64
decoder is more forgiving than `atob` (Node's `Buffer.from` skips a character outside the alphabet) could read payees
from it that were never checked. A header that is there but does not decode, or decodes to no offer, now makes
`x402OffersFrom` return null, and the guard refuses the 402.

### Fixed: `verifyPaymentOutcome` took signatures every oracle refuses

It allowed a signature of up to 4,096 bytes, while the oracles have refused one over 1,024 bytes since 15 November.
It now refuses one over 1,024 bytes before it asks the account, so an outcome it accepts is one the oracles take.

### Fixed: a DID with a bad checksum threw out of `SigvaraGate.admit`

Such a DID matches the payload's text but cannot be hashed, and `verifySignature` threw on it, so a server behind the
gate could answer the request with a 500. `verifySignature` now answers false for it before any read, as it does for
a malformed signature. A failed read of the chain still throws, as documented.

## 1.0.0-alpha.22

### Fixed: a refused 402 kept its seller's connection open

`sigvaraX402Fetch` reads a clone of a 402, and a 402 it refuses goes to nobody, so nothing read or cancelled the
body. A body cut off at the 64 KiB limit then held its connection until the seller or a timeout closed it: against a
local seller that kept sending, the socket was still open 3 seconds after the refusal. The guard now cancels the
body on every refusal, a failed chain read included, and that socket closed within a few milliseconds. A 402 that
passes is left for the client to read, as before.

## 1.0.0-alpha.21

### Fixed: `sigvara_verify_evidence` missed a finalized root a few payments behind a long list

To bound what a hostile oracle could cost, the tool tried fewer settlement cut-offs as a list grew, five at 2,000
payments, so a busy agent whose finalized root was ten payments behind its list read as not reproduced. Each
cut-off rebuilt its tree from nothing, though neighbouring cut-offs share all but a few pairs.

`matchEvidenceRoot` now hashes every tree it tries through one memo of pairs and skips a cut-off that counts the
same payments as the one before. Its new `hashBudget` limits the pairs it hashes: past it no further cut-off is
tried, though the first always is. Its new `memo` lets several matches over one list share their work. The tool
tries up to 64 cut-offs again, within 20,000 hashes, and its finalized and pending matches share one memo. On 2,000
payments with the root ten behind, the match finds it after 2,064 hashes; the old bound gave up after 11,984, and
the old code unbounded took 23,933. A list ordered so that its trees share little still stops at the budget, and
the result says the search reached its limit. `evidenceRoot` and `evidenceLayers` take an optional pair function
and work as before without one.

### Fixed: the verifier asked the RPC its chain id with every wave of reads

ethers sent `eth_chainId` beside every wave of reads, to notice a node that changes chains: 21 to 29% of the calls
the SDK made. `SigvaraVerifier` now builds its provider with `staticNetwork` and asks once, before its first read,
which the new `getRpcChainId` also returns. A verifier given a `chainId` refuses every read from an RPC that serves
another chain, with a `NETWORK_ERROR` naming both; it used to read whichever chain the URL served. A failed ask is
asked again on the next read. `sigvara-mcp` takes its own chain check from the verifier, so a first
`sigvara_check_agent` makes 14 calls, one of them `eth_chainId`, where it made 18 with five of them, and later
ones do not ask again. `rpcChainId` moved to the verifier and is still exported from `dist/mcp`.

## 1.0.0-alpha.20

### Added: the band an agent's score is in

`sigvara_check_agent` now gives `score.band`, the band the matured score is in, such as `"40-49"`. The bands are the
ones [the status page](https://sigvara.xyz/status) counts every agent in: edges at the thresholds the docs use (30, 40
and 50) and at 60, past which a threshold starts to carry information. `SCORE_BANDS` and `scoreBand` are exported. A
test holds them equal to the page's.

### Added: a listing in the official MCP Registry

`package.json` carries `mcpName` (`io.github.RunTimeAdmin/sigvara`) and the package has a `server.json`, so the
registry can list `sigvara-mcp` once this release is on npm. The README adds the Codex command beside Claude Code's.

## 1.0.0-alpha.19

### Fixed: a spent gate nonce could be accepted again at the edge of its window

The gate marked a nonce spent until `timestamp + ttl`. A challenge is accepted up to and including that age, and a
shared store such as Redis expires the mark by its own clock, which can run ahead of the gate's, so a response
replayed at the end of its window could find the mark gone and pass. The mark now lasts the freshness check's clock
allowance (`MAX_FUTURE_SKEW_SECONDS`) plus a second longer, so it outlives every window in which a gate accepts it.

### Fixed: `registerAgent` returned an empty didHash

When no `AgentRegistered` log decoded, `registerAgent` returned `didHash: ''` without a word, though the
transaction had succeeded. It now derives the didHash from the agent address and the chain, which is what the
contract computes.

### Changed: `sigvaraX402Fetch` bounds what it reads from a seller

A seller controls a 402's `PAYMENT-REQUIRED` header and body. The guard now refuses a 402 whose header or body is
larger than `X402_MAX_BYTES` (64 KiB), stopping the read at the limit, or that makes more than `X402_MAX_OFFERS`
(16) offers, before any check runs. It compares payees without case, so one address spelled two ways is checked
once, and checks at most four at a time. Both limits are exported. A 402 within them is handled as before.

## 1.0.0-alpha.18

### Fixed: `sigvara_verify_evidence` on an agent with a long payment history

The tool asked the reputation contract's `verifyEvidence` about each covered payment in a separate call, up to 100
of them, eight at a time. Arc's public RPC limits calls a second, and on 7 November 2026 it refused the 29th within a
second with "rate limit exceeded". One refusal failed the whole check, so the tool failed on every agent with a long
payment history, on both public RPCs.

It now asks once, through Multicall3's `aggregate3`, with the new `SigvaraVerifier.verifyEvidenceMany`. Where
Multicall3 has no code it asks one at a time, in turn. On the agent that failed every time, the check now
confirms all 70 covered payments in about a second.

## 1.0.0-alpha.17

### Fixed: the evidence check reads a payment that settled on a payment chain

Since Base Sepolia counts on both operators ([ADR 0009](../../docs/adr/0009-payments-on-base.md)), a root can hold a
payment whose leaf has its chain first. `evidenceLeaf` built only the five-word leaf, and `sigvara_verify_evidence`
dropped `chainId`, so a good root read as a mismatch. Both now handle it, and each payment in the tool's result names
its `chainId`, or null on the scored chain.

`matchEvidenceRoot` takes `delays` and `evidenceCut`, as the oracle serves them on `/evidence`, and the tool passes
them. A payment chain's payment enters a root its delay after it settled, and with a chain on, a proposal's evidence is
cut at a whole minute before it, on every agent. So without them a pending proposal could read as not reproduced with
no payment chain's payment in it at all. `finalized.countedBy` gives the cut-off that reproduced a root, and
`finalized.settledBy` stays null when a delayed payment is in the set, since the cut-off is then not a settlement time.

## 1.0.0-alpha.16

### Added: `minBond` on `SigvaraGate`

A gate can ask for a bond larger than the protocol minimum, in the bond token's base units, as a bigint or a
string of digits. An agent holding less is refused with `below_bond`, after `not_active` and before
`stale_score`. It compares the same number as `SigvaraReader.isTrusted(agent, minScore, minBond)`. A number is
refused when the gate is built, because a floor past what a double can hold would quietly become another floor.
One more read per admission, and only when it is set.

### Added: `SigvaraTrustCheck`, for an address rather than a proven caller

The gate's rule, for the question "should I pay or hire this address", where what matters is who the money goes
to and no proof is needed. `standingDecision` is now in one place, so the gate, the trust server and this cannot
come to different answers. A read that fails throws, with any URL taken out of the message, because it says
nothing about the agent either way. Whatever it guards should not go ahead.

### Added: `sigvaraX402Fetch`, a check on the seller before an x402 payment is signed

It wraps the `fetch` underneath an x402 client, so it sees the 402 first. Every `payTo` offered in the v2 header
and the v1 body must have standing, because the client picks among them. Otherwise the request rejects with
`X402SellerRefused`, and the client never gets anything to sign. A 402 it cannot read is refused too. A seller
has to be paid at the agent's registered address for this to find it. No new dependency.

### Added: `sigvaraTrustTool` and `requireTrustedAgent`, for LangChain and its like

`sigvaraTrustTool` makes a tool the model can call, and `requireTrustedAgent` makes a tool of yours refuse to run
for an agent without standing, whatever the model decided. You pass in LangChain's `tool`, so LangChain does not
become a dependency of this package.

### Added: `challengeSecret` on `SigvaraGate`

Set, the gate marks each nonce it issues with a keyed hash and refuses any other with `bad_proof`, before any
read. It keeps no state, so instances sharing the secret accept each other's challenges. `generateChallenge`
takes an optional function that makes the nonce, which is how the gate does this.

### Fixed: a nonce is spent for one agent and one audience

The gate recorded a spent nonce under the nonce alone, and a caller can sign a challenge with any nonce it likes,
so one agent's proof could use up a challenge issued to another. It now records a hash of the agent, the audience
and the nonce. A `NonceStore` is handed that hash where it was handed the nonce, and nothing about a store needs
to change.

### Fixed: `SigvaraVerifier` keeps to 20 calls in a batch

ethers folds what is asked in one tick into one batch of up to 100 calls, and Arc's public RPC answers 20 and
refuses the rest with a rate limit. A gate reads up to five things per admission, so a few at once went over.

### Fixed: `examples/mcp-gated-tool`

The example kept one challenge per DID, so a second caller asking about an agent replaced the first's, and it
dropped a challenge on any attempt, so a bad signature from anyone cancelled the real agent's. It now keeps each
challenge under its payload, drops expired ones, and spends one only when the proof holds.

## 1.0.0-alpha.15

### Added: `sigvara-mcp`, a read-only trust server over MCP

`npx -p @sigvara/protocol-sdk sigvara-mcp` serves six tools over stdio for an agent's MCP host:
`sigvara_check_agent`, `sigvara_score`, `sigvara_stake`, `sigvara_identity`, `sigvara_challenge` and
`sigvara_verify_proof`. They read standing, score, stake, pending slashes, queued withdrawals and pending
scores, and the last two check that the agent's key signed a challenge naming you. None signs or sends
anything. With a threshold, `sigvara_check_agent` answers as `SigvaraGate` does without the proof, and a test
holds the two to the same answer. It reads Arc testnet unless `SIGVARA_*` variables say otherwise, and refuses
to read if the RPC serves another chain. The proof tools are offered only with `SIGVARA_AUDIENCE`, a name the
agent can check about you, because a proof is relay-resistant only when the agent checks the audience
before it signs. A failed read reaches the model without the RPC URL. `createTrustServer` and `serveStdio` are in
`@sigvara/protocol-sdk/dist/mcp`, kept out of the main entry because they use Node's `readline`. No new
dependency.

### Added: `sigvara_verify_evidence`, and evidence roots in the SDK

The trust server's seventh tool checks the payments behind an agent's score. It rebuilds their Merkle root
from the oracle's `/evidence` list, matches it with the finalized root on chain (and a pending proposal's),
and has the contract confirm up to the last 100 covered payments listed with `verifyEvidence`. Each payment
row gives the outcome the root committed beside the one the oracle lists now. Offered when an evidence source is
set (`SIGVARA_EVIDENCE_URL`; the primary operator by default on Arc testnet). The tree rules are exported
from the main entry: `evidenceLeaf`, `evidenceLayers`, `evidenceRoot`, `evidenceProof`, `matchEvidenceRoot`
and `outcomeCode`. They are held to the fixture the contract tests use. `SigvaraVerifier` gains
`getEvidenceRoot` and `verifyEvidence`.

### Added: reads for a trust check on `SigvaraVerifier`

`getEarnedScore`, `getPendingScore`, `getMinimumStake`, `getPendingWithdrawal`, `getSlashProposal` and
`getStakeTokenDecimals`, with the types `PendingScore`, `PendingWithdrawal`, `SlashProposal` and
`SlashState`.

## 1.0.0-alpha.14

### Added: `profile: 'production'` on `SigvaraGate`

A gate built with `profile: 'production'` refuses to start unless `instances` and
`maxScoreAgeSeconds` are both set, and the error names everything missing. Left out, they default to
one process and no age limit, so a fleet that forgot `instances` replays a response admitted at one
instance at another, and a gate without a limit keeps admitting on a score the oracle stopped
refreshing. `instances: 'multiple'` still needs a `nonceStore` with an atomic `consume()`. A
`profile` other than `'production'` is refused rather than ignored. Without a profile nothing
changes.

## 1.0.0-alpha.13

### Added: payment outcomes signed by the payer

`signPaymentOutcome(signer, { chainId, reputationAddress, didHash, txHash, outcome })` signs, as an
agent's payer, whether one payment's work was delivered (ADR 0006). The result is the `payerOutcome`
a Sigvara oracle takes at `POST /attest` without a token; a wallet's v of 0 or 1 is rewritten to 27 or
28, and a signature that does not recover to the payer is an error. `verifyPaymentOutcome` checks one
the way the oracle does, by recovery or ERC-1271, and needs a provider to tell which.
`PAYMENT_OUTCOME_TYPES` (frozen) and `paymentOutcomeDomain` are exported for wallets that sign typed
data themselves. Both functions are tested against the
repository's `test/vectors/payment-outcome.json`, which a Foundry test checks against OpenZeppelin's
`EIP712` and `SignatureChecker`.

### Added: `atomicNonceStore`, and a gate that refuses to run a fleet on the default store

`atomicNonceStore(setIfAbsent)` builds a `NonceStore` from any atomic insert-if-absent, such as a
Redis `SET NX` or a database insert that does nothing on a conflict, without the SDK taking a Redis
dependency. Its `seen()` and `add()` throw, so the gate cannot fall back to the non-atomic pair.
`SigvaraGate` takes `instances: 'multiple'` for a gate that runs as more than one process, and then
refuses to start without a `nonceStore` whose `consume()` is atomic: with the in-memory default, a
response one instance admitted could be replayed at another until its challenge expired. The default
is `'single'`, so existing gates behave as before.

### Documentation: a nonce store for a fleet

The README now shows a Redis `NonceStore` with an atomic `consume()`, and what a SQL one has to do. No
code changed. The default store is still per process, which is right for one instance and wrong for
several: a response one instance accepted is accepted again by another. The tests now run two gates on
one store and show both sides of that: a store with `consume()` admits a response once between them, even
when both receive it at the same moment, and a store with only `seen()` and `add()` does not.

## 1.0.0-alpha.12

### Removed: `SigvaraAgent.signChallenge`

`agent.signChallenge(payload)` signed whatever it was handed, with no check on who the challenge was
addressed to. The audience in a challenge protects an agent from relay only if the agent checks it
before signing, so a verifier could hand an agent a payload naming a different verifier, collect the
signature and present it there as the agent. `verifySignature` refuses a relayed response after the
fact, but it cannot refuse a signature the agent was talked into giving. `signChallengeFor(payload,
audience)` has made the check since 1.0.0-alpha.10, and the blind method stayed beside it so that
existing callers kept working.

It is gone. A call does not compile in TypeScript, and in JavaScript it throws an error that names
`signChallengeFor`, so the caller learns of the change at the call.

```diff
- const signature = agent.signChallenge(challenge.payload);
+ const signature = agent.signChallengeFor(challenge.payload, verifierAudience);
```

`verifierAudience` is what the agent knows about who it is talking to: the origin it connected to, or
the other agent's DID. It is the string the verifier passes as `expectedAudience`. Code that signs a
payload it built itself passes the audience it built it for. `signChallengeFor` works from
1.0.0-alpha.10, so the change can be made before upgrading.

Not changed: the exported function `signChallenge(payload, secretKey)` takes a key the caller holds
and signs the bytes it is given, and stays.

## 1.0.0-alpha.11

### Changed: `verifySignature` requires the audience

`SigvaraVerifier.verifySignature(did, payload, signature, maxAgeSeconds, expectedAudience)` took the
audience as an optional last argument. Left out, the check of who the agent had signed for did not run,
so a verifier that held a valid response could present it to another verifier and be accepted as the
agent, and a v1 payload, which names no audience at all, was accepted too. `SigvaraGate` always passed
its audience and was not affected. The low-level call was one omitted argument away from the relayable
case, and the compiler said nothing.

The audience is now required. A call without it does not compile in TypeScript, and in JavaScript it
throws `expectedAudience is required` before the payload is read or the chain is touched. It throws
instead of returning `false` because a missing audience is a bug in the caller, and a `false` reads as an
ordinary refusal and hides it. A v1 payload is now always refused, since there is nothing in it to
check. Ask the agent for a v2 challenge: `generateChallenge(did, audience)` has made one since
1.0.0-alpha.8.

A caller that already passes the audience needs no change, and the arguments stay where they were:

```diff
- const ok = await verifier.verifySignature(did, payload, signature);
+ const ok = await verifier.verifySignature(did, payload, signature, 300, 'https://your-service.example');
```

Pass `undefined` in place of `300` to keep the default lifetime. The audience is the string you gave to
`generateChallenge`: your origin, or your own DID when one agent verifies another.

Not changed: `signChallenge` still signs whatever it is handed. Use `signChallengeFor`, which refuses a
challenge that is not addressed to the audience you name.

## 1.0.0-alpha.10

### Fixed: a challenge dated in the future never expired

`isChallengeExpired`, and with it `verifySignature` and `SigvaraGate.admit`, compared only
a challenge's age. A payload dated ahead of the verifier's clock counted as fresh for as
long as the date stayed ahead, so a signature over one dated ten years out worked for ten
years. That is how audience binding was defeated in practice: a peer the agent
authenticates to can hand it a payload naming a different verifier, and the agent signs
it (`signChallenge` does not inspect what it signs). A gate also kept such a nonce until
its far-off expiry, which stalled its pruning behind it.

A payload dated more than 60 seconds (`MAX_FUTURE_SKEW_SECONDS`) ahead is now refused as
not fresh. Challenges a gate issues itself are dated by its own clock and are unaffected.

### Changed: chain reads time out, and `admit` reads in parallel

`SigvaraVerifier` built its provider with ethers' defaults, which wait five minutes for an RPC
that has gone quiet, so a gate whose node died held every `admit` that long. Reads now give up
after 30 seconds, `DEFAULT_RPC_TIMEOUT_MS`, and `timeoutMs` on `SigvaraVerifier` and
`SigvaraGate` changes it (a positive number). The calls are single view calls, so one that takes
half a minute is not going to answer. Anyone who relied on the five-minute wait can pass it.

`SigvaraGate.admit` read the identity, then the status, then the score, one after the other. The
status and the score do not depend on each other and now go out together, so an admit costs two
round trips and not three. The answer is unchanged: standing is still named before score.

The gate's comment that an unauthenticated caller "cannot make this gate do RPC work" was not
true: checking the signature needs the agent's registered key, which is read from chain first.
The width check bounds what a malformed signature costs, and a well-sized one for a registered
agent costs one identity read. The comment and the README now say so; rate-limit callers where
the gate is exposed.

### New: `SigvaraAgent.signChallengeFor(payload, audience)`

`signChallenge` signs whatever it is handed, so the audience in a challenge protected an agent
from relay only if the verifier was honest: any verifier could pass it a payload naming a
different verifier, collect the signature, and present it there as the agent. The audience
binding is only as strong as the signer's check of it, and the signer had none.

`signChallengeFor` is that check, added beside `signChallenge` so existing callers keep
working. It signs only a v2 challenge that names this agent as the prover and names exactly
the audience the caller passes (what it knows about who it is talking to, such as the origin
it connected to or the peer's DID), and otherwise throws and signs nothing. `signChallenge`
is documented as signing blind. Prefer `signChallengeFor`.

Not changed, on purpose: a gate still admits a challenge it did not issue. A self-issued,
fresh, audience-correct, unused challenge proves possession of the key as well as an issued
one, and requiring issuance would break stateless gates. With the signer checking the
audience, what a relayed challenge could do is already refused at both ends.

### Changed: `SigvaraGate` refuses a threshold or lifetime that is not a usable number

`new SigvaraGate(...)` now throws when `threshold` is not a finite number of 0 or more, or when
`ttlSeconds` is not a positive number. Both used to be accepted. `score < NaN` is false, so a
threshold taken from `Number(process.env.X)` with `X` unset admitted every active agent that could
prove its key, whatever its score. A `NaN` lifetime made every spent nonce look expired as soon as it
was stored, so a captured proof could be replayed inside its window. Both failed open and said
nothing. A gate built from a setting that was never checked will now fail at construction.

### Changed: `SigvaraAgent` keeps its secret key in a private field

The key was a TypeScript `private` property, which is erased at compile time, so
`JSON.stringify(agent)`, a logged agent and an error reporter's snapshot all carried it. It is now a
true private field and none of them do. Code that read the key by reaching around the type system
stops working; sign with `signChallengeFor` or `signChallenge`.

Moving to this release stops the leak. It does not undo a copy that already exists. If an agent from
1.0.0-alpha.9 or earlier was ever logged, serialized, sent to an error reporter or attached to a bug
report, treat that agent's key as exposed: anyone who can read that copy can sign as the agent until the
key is rotated. Suspend the agent, rotate its public key on chain and reinstate it, as
[Key Rotation](https://github.com/RunTimeAdmin/Sigvara/blob/main/docs/overview.md#key-rotation) describes.

### Changed: `SigvaraGate` also checks the bond held now

`admit` read the stored status and the matured score. The status is written when an agent is admitted,
slashed or unbonded, so a minimum stake raised afterwards left an agent Active while it held less than
the contract now asked, and the gate admitted what `SigvaraReader.isTrusted` refuses. The gate now reads
`hasMinimumStake` beside the status and the score, in the same parallel batch, and refuses an agent below
the minimum with `not_active`, which already meant "not bonded, suspended or slashed". An agent that was
admitted at an old minimum and has not topped up will be refused where it passed before.

### New: `maxScoreAgeSeconds` on `SigvaraGate`, `stale_score`, and `verifier.getScoreUpdatedAt(did)`

Nothing on chain ages a score, so one left over from an oracle outage keeps satisfying a threshold. A gate
given `maxScoreAgeSeconds` refuses a score written longer ago than that, or never, with the new reason
`stale_score`, named after standing and before the number. It is off by default, and a gate without it
makes no extra read. It must be a positive finite number, and the constructor refuses anything else for
the reason it refuses a `NaN` threshold. `getScoreUpdatedAt` is the read behind it: when the score was
last written, in unix seconds, 0 if never. Code that switches exhaustively on `AdmitReason` needs a case for
`stale_score` only if it sets the limit.

### Tests: the built package is checked for the secret key

`test/built-package.test.ts` loads `dist/` the way a consumer does and looks for the agent's seed in
`JSON.stringify`, spread and `Object.assign` copies, a structured clone, `util.inspect` with hidden
properties, `util.format` and an error message. 1.0.0-alpha.9 shipped with the key in an ordinary property
while the tests of the source passed, because TypeScript's `private` keyword is erased when it compiles;
run against that build the new test fails. `prepublishOnly` now builds and runs the tests, so a release
cannot go out without it.

## 1.0.0-alpha.9

### New: `SigvaraGate`

A gate: something that refuses work to agents without standing. `meetsThreshold` and
challenge-response had both existed for releases without a consumer, and a score nothing
refuses work over is a number in a database.

```ts
import { SigvaraGate } from '@sigvara/protocol-sdk';

const gate = new SigvaraGate({
  rpcUrl, addresses, threshold: 40,
  audience: 'https://tools.example',   // required: binds the challenge to you
});

const challenge = gate.challenge(agentDid);
// ...agent signs challenge.payload...
const result = await gate.admit(agentDid, challenge, signatureBase58);
if (!result.ok) console.log(result.reason);
```

It owns the nonce, which the README previously left to the integrator: `verifySignature`
has no memory, so a captured response replays until the challenge expires, and "track
nonces yourself" is how that gets skipped. The default store is in memory and therefore
per process; pass a `NonceStore` backed by Redis or similar behind a load balancer, and
implement its optional `consume()` so the check is atomic across instances.

Refusals say which of four things happened, because they need different responses:
`bad_proof`, `replayed`, `not_active`, `below_threshold`. Only the last is about
reputation.

This was written for the previous release, 1.0.0-alpha.8, and did not make it into that release's
published package, so until this one `SigvaraGate` was importable from the repo and missing from npm.

### New: `verifier.getTotalScore(did)`

Returns the matured score on its own. `getReputation` reads the raw factor tuple and the
total together, which is the right shape when you want the breakdown and a wasted contract
read when you want one number to compare against a threshold.

The quickstart guide called this method for some time before it existed. If you followed
it and got `TypeError: verifier.getTotalScore is not a function`, that is why; it works
now.

### Fix: `hexToBytes` rejects non-hex characters

**This can throw where earlier versions silently returned the wrong answer.** It validated
length and nothing else, so `parseInt` returned `NaN` for a bad pair and `Uint8Array`
wrote `NaN` as `0`.

The damage was in `seedToKeyPair`, where a human types or pastes 64 characters. Measured:

```
'9' x 64        -> pubkey 332ebe8d27cb7323...
'g' + '9' x 63  -> pubkey 377a39c8959a1775...   (no error)
```

One mistyped character produced a *different valid keypair*. The agent registers one
public key, signs challenges with another, and every authentication fails with nothing
pointing at the seed. The error now names the offending character and its index.

If your code was passing malformed hex and appearing to work, it was not working.

### Fix: an impossible signature width is refused before the chain read

`verifySignature` now returns `false` for a base58 signature outside 64–88 characters
without doing an identity lookup. A 64-byte Ed25519 signature cannot encode outside that
range: measured across the all-zero and all-0xff vectors, every leading-zero prefix length
and 20,000 random 64-byte values. Previously an arbitrarily long alphabet-valid string
bought an RPC round trip and an unbounded BigInt decode before failing.

### Performance: nonce pruning is proportional to what expired

`MemoryNonceStore.prune()` ran on every accepted admission and scanned the whole map, so
admitting one agent cost work proportional to how busy the gate was. It now stops at the
first live entry.


## 1.0.0-alpha.8

### Breaking: `generateChallenge` requires an audience

```diff
- const challenge = generateChallenge(agentDid);
+ const challenge = generateChallenge(agentDid, 'https://your-service.example');
```

And pass the same value back when verifying:

```diff
- await verifier.verifySignature(did, payload, signature);
+ await verifier.verifySignature(did, payload, signature, 300, 'https://your-service.example');
```

`SigvaraAgent.issueChallenge(peerDid)` is unchanged at the call site: it now names the
challenging agent as the audience automatically, which is the correct value for
agent-to-agent auth.

**Why this is worth a breaking change in alpha.** The previous challenge bound the prover
DID, a nonce and a timestamp, and nothing about who was asking. A verifier holding a valid
`(payload, signature)` pair could present that same pair to a *different* verifier and be
accepted as the agent, because the signed bytes never said who the agent was talking to.
Any verifier an agent authenticated to could impersonate it everywhere else, for the life
of the challenge. Binding the audience is the standard fix, and the reason WebAuthn signs
an `rpId` and SAML an `Audience`.

The `expectedAudience` argument to `verifySignature` is optional, so existing calls keep
compiling. They also keep accepting relayable v1 proofs, which is the thing to fix: pass
the audience.

### Challenge payload format is now newline-delimited

v2 payloads look like this, and v1 payloads still parse so published signatures keep
verifying:

```
SIGVARA-VERIFY-V2
did: did:sigvara:5042002:0x…
aud: https://your-service.example
nonce: …
ts: 1789…
```

The shape changed because v1's colon delimiting could not carry two colon-bearing fields.
It parsed from the right, which worked while the DID was the only field containing colons.
An audience is colon-bearing as well — an origin, or another DID in the agent-to-agent
case — so a colon-delimited v2 recovered only the last segment of the audience and folded
the rest into the DID, while still looking valid. Neither a DID nor a URL may contain a
newline, so the ambiguity disappears. `generateChallenge` rejects a field containing one,
so a caller cannot inject extra signed fields.

`parseChallengePayload` now returns `version: 1 | 2` and an optional `audience`. A caller
that requires an audience should refuse `version === 1` rather than accept an unbound
proof.

### Fixed: an unparseable payload read as fresh

`isChallengeExpired` matched a trailing number in any string, so a payload that failed
every other check could still report as not expired. It now parses the payload and treats
anything unparseable as expired.

### Still yours to do

`verifySignature` has no memory, so it cannot stop a replay. Record the nonces you issue,
reject one you have already seen, and drop them once past the TTL. The library does not own
your storage and cannot do this for you.

## 1.0.0-alpha.7

Initial published release: agent identity, reputation reads, staking helpers and
challenge-response authentication.
