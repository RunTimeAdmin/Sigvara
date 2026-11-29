# Payment-backed attestations

## The problem

An attestation is a claim that an agent did a job well. Until now anyone could
make one by sending an HTTP request:

```bash
curl -X POST http://oracle/attest \
  -d '{"didHash":"0x84...","success":true,"attester":"whoever-i-say-i-am"}'
```

The `attester` field was a string the caller chose. The only control was a one
hour cooldown keyed on that string, so a caller who wanted forty attestations
picked forty names. During testnet bring-up we did exactly that by accident: forty
requests named `client-1` through `client-40` moved an agent from 5 to 32, with no
keys, no money and no relationship to the agent.

It was worse than it looks, because `feeScore` was then the largest of the six
factors at 30 points and was computed as attestation count divided by ten. The
factor documented as on-chain fee volume was a count of HTTP requests. It is worth
20 today, and tenure rather than fee volume is now the heaviest factor.

## What changed

Set `PAYMENT_VERIFICATION=required` and an attestation must carry the settlement
transaction of a real payment to the agent:

```bash
curl -X POST http://oracle/attest \
  -d '{"didHash":"0x84...","success":true,"payment":{"txHash":"0x3daf88..."}}'
```

On the Arc testnet deployment this is open to anyone, at
`https://oracle.sigvara.xyz/attest`, with no token:

```bash
curl -X POST https://oracle.sigvara.xyz/attest \
  -H 'Content-Type: application/json' \
  -d '{"didHash":"0x84...","success":true,"payment":{"txHash":"0x3daf88..."}}'
```

The payment is the credential for the payment. You do not identify yourself, because the
oracle does not take your word for who you are: it reads the payer off the transfer log.

What a request with no token records is the payment, as fee volume and tenure. A
settlement hash alone records no outcome: it is public, so whoever submits one has not
shown that they paid or that they saw the work, and the first credit for a settlement is
final. An outcome needs the payer's signature or a token. The payer can sign, as EIP-712
typed data over that payment, that the work was delivered
([ADR 0006](adr/0006-payer-signed-outcomes.md)), and anyone can carry the signature in
`payerOutcome` with no token; the Arc testnet operators have taken these since
31 October 2026, positive ones only. A token holder can also add an outcome. Either can be
added to a payment that was credited without one, once: a recorded outcome is final,
except that the payer's own signed outcome can replace a token holder's within 14 days of
the payment. The response says which happened with `outcomeRecorded`.

**A negative attestation still needs a write credential.** The asymmetry is deliberate.
`successScore` is `successful / (total + prior)`, so a negative lowers the score
directly, and a verified payment proves money moved but never that the work failed.
Leaving that open would mean anyone could downgrade any agent for the price of one
`PAYMENT_MIN_AMOUNT` transfer — which, on a testnet whose bond token has an open
faucet, is free. Negative outcomes therefore need a token holder, or the payer's own
signed "not delivered", which an operator with `PAYER_OUTCOMES=both` holds 7 days and
counts only if the agent has not refunded the payment by then
([ADR 0011](adr/0011-who-rules-negative-outcomes.md)). Both Arc testnet operators have
taken them since 11 November 2026.
CounterAudit's relay, which held a token for this and reported the ingesting org's word
rather than judging the work itself, has been off in production since 30 October 2026.
Positive claims carry their own cost and can be left open as payment evidence; negative
ones cannot.

The oracle then:

1. reads the agent's own address from the identity registry, which is part of the
   DID and cannot be repointed after registration,
2. fetches the transaction receipt and looks for transfers of the accepted asset
   to that address,
3. checks each sender's payment against `PAYMENT_MIN_AMOUNT` (a zero-value transfer
   never counts), the age against `PAYMENT_MIN_CONFIRMATIONS`, and that its block is
   at or below the chain's `finalized` block,
4. takes the payer from the transfer log and uses it as the attester identity,
   ignoring anything the caller put in the `attester` field,
5. records the settlement hash so the same receipt can never be credited twice,
   and stamps the event with the block's timestamp rather than the time the receipt
   arrived,
6. computes `feeScore` from accumulated volume rather than a request count.

An attestation now costs what the agent charges. The attester is whoever paid,
established by the chain rather than asserted by the caller.

## Relationship to x402

x402 revives HTTP 402. A server answers a request with payment requirements, the
client pays, and the retry carries an `X-PAYMENT` header. On success the response
carries `X-PAYMENT-RESPONSE`, whose `transaction` field is the settlement hash.
That hash is what goes in `payment.txHash`.

The oracle verifies the settled transfer rather than re-running the facilitator
protocol. This is deliberate. Whether the payment went through x402's EIP-3009
scheme, a plain ERC-20 transfer or anything else, what lands on chain is the same
`Transfer` log, and that log is what any third party can check afterwards.
Verifying the outcome rather than the handshake keeps the oracle out of the
payment path and means it cannot be fooled by a facilitator that lies.

## Configuration

| Variable | Meaning |
|---|---|
| `PAYMENT_VERIFICATION` | `off` (default) or `required` |
| `PAYMENT_ASSET` | ERC-20 payments settle in. Required when on |
| `PAYMENT_MIN_AMOUNT` | Smallest payment that counts, in base units |
| `PAYMENT_MIN_CONFIRMATIONS` | Confirmations before a settlement is accepted |
| `PAYMENT_FEE_UNIT` | Base units of volume per point of `feeScore` |
| `PAYMENT_HALF_LIFE_DAYS` | Days after which a payment counts half. 0 disables decay |

Amounts are base units and are handled as BigInt throughout, so an 18-decimal
token does not lose precision. A missing `PAYMENT_ASSET` with verification on
stops the process at startup rather than silently disabling the check.

`off` is the default so existing testnet deployments keep working unchanged.
Mainnet should run `required`.

Confirmations are a statement about the chain. `PAYMENT_MIN_CONFIRMATIONS` defaults to 1 and the
mainnet example leaves it there, which is right only where a block cannot be reorganized. Arc's
documentation says that once its consensus layer commits a block the block is final and
irreversible, with no reorganization risk, and that integrators need not poll for confirmations or
handle reorgs ([system overview](https://docs.arc.io/arc/concepts/system-overview)). That is the
chain operator's statement and this repository does not test it, so the launch checklist repeats
the question on mainnet. Where it does not hold, raise `PAYMENT_MIN_CONFIRMATIONS`.

A payment is credited only once its block is at or below the chain's `finalized` block, in the
attested path and in the scan ([ADR 0012](adr/0012-a-credit-a-reorganization-removed.md)). On Arc
that is within a block of the head. The unattended scan, which credits with nobody watching, also
stays at least 6 blocks behind the head (`PAYMENT_SCAN_CONFIRMATIONS`) whatever the chain.

The settlement hash is recorded as used and stays so. If a reorganization still removed a credited
transaction, each epoch reads every credit once more after its block is final: its receipt, or,
where the node has pruned its receipts, its block's list of transactions and its logs. A credit
whose receipt is now in another block, no longer holds the credited transfer, or whose block no
longer lists the transaction, gets `removedAt`, the time of the finalized block it was read against.
Evidence leaves it out from then on, so every root made before still reproduces, and the hash stays
used, so a transaction put back in a later block is not credited again. An answer that could be the
node's rather than the chain's removes nothing; the credit is read again next epoch. `/evidence`
lists removed credits under `removed`, `/health` counts them as `creditsRemoved`, and the watcher
alerts when that count grows.

## Responses

The codes that depend on the payment check are below. The [oracle README](../oracle/README.md) lists the rest, among them 400 for a malformed body, 413 for a body over 1 MB and 429 for the cooldown.

| Status | Meaning |
|---|---|
| 200 | Accepted. The body echoes the verified payer and amount; for a payer-signed outcome, `outcomeHash`, the EIP-712 hash recorded |
| 202 | Accepted, but the oracle could not save its state file, so a restart before its next good save loses it. The body has `durable: false`. Do not resend: the payment is credited, and a resend of the same settlement gets 409 |
| 402 | The payment did not check out. `code` says why |
| 409 | This settlement was already credited, or it already has an outcome, which is final. For a payer-signed outcome it carries `sameOutcome`, and `outcome_recorded` names the held one (`heldOutcomeHash`) |
| 502 | The RPC failed. Not a verdict on the payment, retry |
| 503 | Not a verdict either: its block is not final yet (`unconfirmed`), or, for a payment chain's payment, it is not found yet or it has not read far enough to know whether the agent had bonded by then (`bond_not_seen`). `agent_not_seen` is left for an agent slashed and forgotten. Send it again |

The 502 case matters. A node having a bad minute must not read as a caller trying
it on, so RPC failures are counted separately from rejected attestations and are
not recorded against the caller.

## Decay

Payments are stored as individual events, not a running total, because a total
cannot be aged. Each event carries the time the payment *settled*, taken from its
block, not the time its receipt was handed in. Keying off submission made a
year-old payment count as fresh, so receipts could be hoarded and released to keep
a score alive without new work, and an agent's operating span collapsed to however
fast its receipts were posted. With the settlement time, an old receipt arrives
already decayed and hoarding buys nothing. If the block cannot be read the
attestation is refused as an RPC error rather than falling back to the current
time, which would silently restore the problem. Each one is weighted by `0.5 ^ (age / half-life)` when the score
is computed, so at the default 90 days a payment counts fully today, half after
three months, a quarter after six, and about a sixteenth after a year.

This applies to `successScore` as well as `feeScore`. Both halves of the success
ratio decay together, so nine successes a year ago no longer mask a failure this
week.

Decaying a ratio is not enough on its own. A ratio is scale invariant, so ten
successes decayed to 0.44 successes out of 0.44 is still 1.0, and an agent that
went silent would hold full marks forever. The success rate therefore divides by
`total + 5` rather than `total`. Evidence has to accumulate to approach the cap,
a single observation is worth about two points instead of fifteen, and as
decayed weight tends to zero so does the score. That is what stops a farmed score
sitting indefinitely.

Two reasons it matters. Without it the score answers "was this agent ever busy"
rather than "is it busy now", and an agent that stopped working a year ago keeps
full marks indefinitely. It also turns farmed reputation into a perishable asset:
a burst of manufactured volume evaporates unless it is renewed, so gaming the
score becomes a subscription rather than a one-off purchase.

Weights are computed as scaled integers rather than floats, because amounts are
BigInt and converting to a float to apply a fraction would discard the precision
BigInt exists to preserve on an 18-decimal token. Events whose weight falls below
a thousandth are pruned once per epoch; they cannot move an integer score and
would otherwise grow the state file without bound.

## Counterparty checks

Three rules apply once a payment verifies.

**Self-payments are refused.** If the payer is the agent's own operator or its
agent address, the attestation is rejected with `self_payment`. The operator is the one at the
payment's own block, on the scan and on `/attest` alike: a former operator's earlier payment was its
own, and a new operator's earlier payment was a customer's. A payment chain's blocks
([ADR 0009](adr/0009-payments-on-base.md)) are not the registry's, so there an address that has
been the operator is the agent's own: its payment is refused when it was named operator, at
registration or by `OperatorTransferred`, by the payment's time, and one it made before then stops
counting, in the score and its root, from that change's block time. Paying yourself
costs only gas, because the money comes back, and the resulting attestation is
otherwise indistinguishable from a customer's. This does not stop someone funding
a second wallet, but it raises the floor from free to deliberate.

**A payment before registration is refused.** A payment in a block before the one the
agent registered in is rejected with `before_registration`, and the payment scan skips
it as `before_bond`, since it holds agents from their first bond, so whether it counts cannot depend on who reported it or when an
operator scanned its block. The registration's own block counts.

**A payment before the agent's first bond is refused too.** An agent's evidence starts at
its first bond, the block in which the identity registry first made it `Active`, which it
allows only with the minimum stake ([ADR 0013](adr/0013-evidence-starts-at-the-first-bond.md)).
An earlier payment is rejected with `before_bond` and skipped by the scans, on a payment chain
by the bond block's time. The bond's own block counts. Registering costs only gas, so the
oracle does not read or scan for an agent until it has bonded.

**One counterparty's evidence is capped.** Without a cap, a single wallet paying
ten times is worth exactly as much as ten wallets paying once, so a small ring is
as good as a customer base. `PAYMENT_MAX_PER_PAYER` limits any one payer to that
many points of `feeScore` and that many attestations of weight. At the default of
4, reaching the 20-point cap needs at least five distinct payers.

Capping scales a payer's successes by the same factor as its weight, so the cap
changes how much an opinion counts without changing what the opinion was. A payer
with a 50% record still reads 50% after capping.

Measured on Arc testnet with two real payers, one sending 20 tokens and one
sending 3, against a unit of one token per point:

| | Uncapped | Capped at 5 |
|---|---|---|
| `feeScore` | 23 | 8 |

## Checkable inputs

Everything above happens off chain. The payments are on chain and anyone can read them,
but *which* payments the oracle counted lived only in its own state file, so checking a
score meant trusting that file.

Each proposal now carries a Merkle root over the evidence behind it, stored next to the
score and readable from `evidenceRoots(didHash)`. The oracle serves the leaves:

```bash
curl https://oracle.sigvara.xyz/evidence/0x8414ce0bf4f1e1695193623e0a656a9439e356f8bed0b8bf249b179fe77c7e19
```

That endpoint is public and needs no token. It has to be: a commitment only the party
that made it can open is not a commitment to anyone else.

A verifier takes each payment, reads the transaction off the chain to confirm the payer,
the amount and the settlement time, rebuilds the leaf, and checks it against the root the
contract holds, either locally or through `verifyEvidence(didHash, leaf, proof)`. Nothing
in that path requires trusting the oracle. The root the contract holds is the one the
oracle committed to in the proposal that was last finalized, so the check applies to the payments as
they stood then: a payment that arrived or aged out afterwards changes what the endpoint
serves, not what was committed.

The leaf is `keccak256(keccak256(abi.encode(bytes32 txHash, address payer, uint256 amount,
uint256 settledAt, uint8 outcome)))`, where `outcome` is **0 failed, 1 succeeded, 2 not
reported**, and **`settledAt` is in seconds**: the block's own
timestamp, exactly as `eth_getBlockByNumber` reports it. The oracle stores that time in
milliseconds internally, because the decay arithmetic works in milliseconds, and converts
on the way into both the leaf and the `/evidence` response. The unit is worth stating
because it briefly was not: the leaf committed to milliseconds while the documented
procedure told a verifier to read seconds off the chain, so an honest oracle and an honest
verifier computed different roots. A commitment that refutes itself under inspection is
worse than none, since the disagreement looks exactly like the oracle lying.

A payment that settled on a payment chain ([ADR 0009](adr/0009-payments-on-base.md)) has a
six-word leaf, with the chain first: `keccak256(keccak256(abi.encode(uint256 chainId, bytes32
txHash, address payer, uint256 amount, uint256 settledAt, uint8 outcome)))`. The verifier reads
the transaction from the chain `chainId` names, and every scored-chain leaf keeps the five words
the published roots were made with (`oracle/merkle.js`). The explorer rebuilds both, and so do the
SDK's `evidenceLeaf` and `sigvara_verify_evidence` in `sigvara-mcp`, from 1.0.0-alpha.17. Earlier
versions rebuild only the five-word leaf, so they report a good root with such a payment in it as
a mismatch. In 1.0.0-alpha.17 the tool can still fail on a long payment history, when the public
RPC refuses its calls. 1.0.0-alpha.18 confirms them in one read through Multicall3.

Its payer can sign an outcome too, in the same typed data with that chain's id in the domain, and the
request names the chain as `payment.chainId` (ADR 0009, section 7). The outcome goes into the leaf as
any other does. The signature is checked on that chain at its finalized block, recorded as
`checkedAtBlock`, so another operator can read the same block. Finality on Base Sepolia takes about a
quarter of an hour, so an outcome posted straight after paying gets a 503 and should be sent again.

`outcome` has three states for the same reason, and it was a `bool` until it caught the
same trap. A payment found by scanning the chain carries no outcome, because whether the
work was any good is not on chain, and the oracle records that as neither true nor false.
Encoded as a boolean it came out as `false`, so a payment nobody had judged committed to
the identical leaf as a payment somebody had failed. The score treats those two
differently, so the root no longer covered the arithmetic it was published to cover, and
two operators, one holding "unreported" and one holding "failed", produced matching roots
while genuinely disagreeing. `uint8` costs nothing to switch to: ABI-encodes a `bool` as a
32-byte 0 or 1, which is byte-for-byte a `uint8` 0 or 1, so every root published before
this rebuilds unchanged and only the third state is new.

Leaves are double-hashed so a leaf can never pose as an internal node, and an odd node is
promoted rather than duplicated, which would otherwise let a tree be extended with the
repeated leaf and keep the same root. Pairs hash in sorted order, matching OpenZeppelin's
`MerkleProof`, which commits to the set rather than to the order the oracle listed it in.

The commitment is cross-checked in both directions: the oracle builds a tree in
JavaScript and a contract test verifies those exact proofs on chain. A disagreement about
leaf encoding or odd-node handling would otherwise pass each side's own tests and fail
only in production.

**What it proves and what it does not.** It proves the oracle counted a given payment,
and makes a quietly dropped payment detectable, because removing one changes the root.
It does not prove the oracle counted *everything* it should have: a payment nobody ever
submitted leaves no trace to be missing from. Detecting that needs someone watching the
chain independently, which is the watcher this does not replace.

## What this does not fix

The payer is verified, the payment is verified, and the amount is verified. The
*opinion* is not. A credentialed service can still report a wrong outcome, and anyone can
pay themselves through an agent they control to manufacture volume. Payment raises the cost of a fake attestation from zero to the
agent's price; it does not make attestations honest.

Self-dealing is the sharper of the two, and the counterparty checks above blunt it
rather than close it. Refusing the operator and agent addresses catches the lazy
version; funding a separate wallet still works. The per-payer cap then forces that
into at least five wallets to max the factor, each with its own funding trail, but
a determined attacker with capital can still build one.

Attestation state also still lives in the oracle's JSON file rather than on chain.
The payments in it are checkable through the evidence root, but an outcome is the word
of the payer who signed it or of a credentialed service: the leaf commits to it, and
nothing on chain can confirm it.
