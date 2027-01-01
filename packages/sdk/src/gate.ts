import { computeHmac, hexlify, id, randomBytes, toUtf8Bytes } from 'ethers';
import { SigvaraVerifier } from './verifier';
import { MAX_FUTURE_SKEW_SECONDS, generateChallenge, parseChallengePayload } from './challenge';
import { parseMinBond, standingDecision } from './standing';
import type { StandingReason } from './standing';
import type { Challenge, ContractAddresses } from './types';

/**
 * A gate: something that refuses work to agents without standing.
 *
 * `meetsThreshold` has existed since the first release and challenge-response since not
 * long after, and neither had a consumer. A score nothing refuses work over is a number
 * in a database, and an authentication protocol nothing authenticates is a test fixture.
 * This is the piece that turns both into a decision, and it is deliberately small: issue
 * a challenge, admit or refuse, say why.
 *
 * ## It owns the nonce
 *
 * `verifySignature` has no memory, so a captured response replays against the same
 * verifier until the challenge expires. The README says tracking nonces is the
 * integrator's job, which is true and is also how it gets skipped. A gate is the natural
 * owner: it issued the challenge, so it is the only party that knows which nonces are
 * outstanding. Seen nonces are dropped once past their expiry, so the set stays bounded
 * by issue rate rather than growing forever.
 *
 * The default store is in memory, which is correct for a single process and wrong for a
 * fleet behind a load balancer: two instances do not share a set, so a response accepted
 * by one can be replayed at the other. Pass a `NonceStore` backed by Redis or the like
 * when that applies, such as `atomicNonceStore` over a `SET NX`, and set `instances:
 * 'multiple'` so the gate refuses to start without one. The interface is small for that reason.
 * A fleet that leaves `instances` out gets the per-process default without a word, so
 * `profile: 'production'` refuses to start until `instances` is said either way, along with
 * how old a score may be.
 *
 * ## What a refusal means
 *
 * Six different things, and they need different responses from the caller:
 *
 *   `bad_proof`       the signature does not verify, or names a different agent,
 *                     audience or challenge. Nothing was proven.
 *   `replayed`        a valid signature, already used. Someone is replaying, or the
 *                     caller retried without asking for a fresh challenge.
 *   `not_active`      real agent, proved itself, but it is not bonded, is suspended, or
 *                     has been slashed. "Bonded" is the bond held now against the minimum
 *                     in force now, not the status stored when the agent was admitted: a
 *                     minimum raised since leaves an agent Active on paper while it holds
 *                     less than the contract asks. Standing is not a score question here.
 *   `below_bond`      only when the gate was given `minBond`: real, active, and it holds the
 *                     protocol's minimum but less than this gate asks for.
 *   `stale_score`     only when the gate was given `maxScoreAgeSeconds`: the score was last
 *                     written longer ago than that, or never. Nothing on chain ages a score,
 *                     so one left over from an oracle outage keeps passing a threshold. The
 *                     fix is the oracle's, not the agent's.
 *   `below_threshold` real, active, proved itself, and the number is not high enough.
 *
 * Only the last is about reputation. Collapsing them into `false` is what makes a gate
 * impossible to debug from the caller's side.
 */

export type AdmitReason = 'bad_proof' | 'replayed' | StandingReason;

export interface AdmitResult {
  ok: boolean;
  reason?: AdmitReason;
  /** The agent's on-chain score when it could be read. Undefined if the proof failed. */
  score?: number;
  threshold: number;
  did: string;
}

export interface NonceStore {
  /** True if this nonce has already been spent. */
  seen(nonce: string): Promise<boolean> | boolean;
  /** Mark spent. `expiresAt` is unix seconds, for pruning. */
  add(nonce: string, expiresAt: number): Promise<void> | void;
  /** Drop everything already expired. Called opportunistically, not on a timer. */
  prune(nowSeconds: number): Promise<void> | void;
  /**
   * Optional, and the only way to be safe across processes.
   *
   * `seen` then `add` is two round trips, and two concurrent requests carrying the same
   * nonce can both observe it unspent before either writes. Within one process that is
   * closed by a local lock. Across a fleet it is not, so a distributed store should
   * implement this as an atomic insert-if-absent (Redis `SET NX`, a unique index, a
   * conditional put) and return true only when THIS call created the record.
   */
  consume?(nonce: string, expiresAt: number): Promise<boolean> | boolean;
}

/** Bounded by issue rate, not by uptime. Single process only. */
class MemoryNonceStore implements NonceStore {
  private readonly spent = new Map<string, number>();
  seen(nonce: string): boolean { return this.spent.has(nonce); }
  add(nonce: string, expiresAt: number): void { this.spent.set(nonce, expiresAt); }

  /**
   * Drop expired entries, doing work proportional to what expired rather than to what
   * is live.
   *
   * This runs on every accepted admission, and the previous version scanned the whole
   * map each time. At a steady rate the map holds roughly rate x TTL entries, so the
   * cost of admitting one agent grew with how busy the gate was.
   *
   * A Map iterates in insertion order and every entry is stamped with the same TTL, so
   * the head is the oldest and stopping at the first live entry is enough. Insertion
   * order is not exactly expiry order, because `expiresAt` derives from the timestamp
   * inside the signed payload and a caller may present an older challenge after a newer
   * one, but any such disorder is bounded by the TTL plus MAX_FUTURE_SKEW_SECONDS, since
   * no payload dated further ahead verifies: a straggler is skipped now and collected on a
   * later pass once the head moves past it. Pruning is a memory
   * optimisation, never the replay check, so best-effort here costs nothing in safety.
   */
  prune(nowSeconds: number): void {
    for (const [nonce, exp] of this.spent) {
      if (exp >= nowSeconds) break;
      this.spent.delete(nonce);
    }
  }
  /** Atomic here for free: a single-threaded event loop cannot interleave these two. */
  consume(nonce: string, expiresAt: number): boolean {
    if (this.spent.has(nonce)) return false;
    this.spent.set(nonce, expiresAt);
    return true;
  }
}

/**
 * A `NonceStore` over any atomic insert-if-absent, for gates that run as more than one process.
 *
 * `setIfAbsent(key, expiresAt)` must create the key only if it does not exist, expire it at
 * `expiresAt` (unix seconds), and return true only when THIS call created it. The SDK takes a
 * function rather than a client so it carries no Redis dependency. With node-redis 4:
 *
 *     atomicNonceStore(async (key, exp) => (await redis.set(key, '1', { NX: true, EXAT: exp })) === 'OK')
 *
 * With ioredis:
 *
 *     atomicNonceStore(async (key, exp) => (await redis.set(key, '1', 'EXAT', exp, 'NX')) === 'OK')
 *
 * A database works too: an insert that does nothing on a unique-key conflict, reporting whether
 * it inserted. The backend expires the keys, so `prune` has nothing to do. `seen` and `add` are
 * the non-atomic pair the gate falls back to only when `consume` is missing, so they refuse to run
 * rather than quietly reopening the race this store exists to close.
 */
export function atomicNonceStore(
  setIfAbsent: (key: string, expiresAt: number) => Promise<boolean> | boolean,
  options: { prefix?: string } = {},
): NonceStore {
  if (typeof setIfAbsent !== 'function') {
    throw new Error('atomicNonceStore: setIfAbsent must be a function.');
  }
  const prefix = options.prefix ?? 'sigvara:nonce:';
  const nonAtomic = (): never => {
    throw new Error('atomicNonceStore: only consume() is atomic; seen() and add() are not supported.');
  };
  return {
    seen: nonAtomic,
    add: nonAtomic,
    prune: () => {},
    consume: async (nonce, expiresAt) => (await setIfAbsent(prefix + nonce, expiresAt)) === true,
  };
}

export interface GateConfig {
  rpcUrl: string;
  addresses: ContractAddresses;
  chainId?: number;
  /** Minimum on-chain score. See the caveat in the docs about what numbers mean today. */
  threshold: number;
  /**
   * Who this gate is. Signed into every challenge so a response given to you cannot be
   * relayed to somebody else. Use a stable identifier you control, normally your origin.
   */
  audience: string;
  /** How long an issued challenge stays valid. Default 300s. */
  ttlSeconds?: number;
  nonceStore?: NonceStore;
  /**
   * How many processes serve this gate. Default 'single'. Say 'multiple' when it runs behind a
   * load balancer or in several workers, and the gate refuses to start without a `nonceStore`
   * whose `consume` is atomic across them, such as `atomicNonceStore`: with the in-memory default,
   * a response one instance admitted can be replayed at another until its challenge expires.
   */
  instances?: 'single' | 'multiple';
  /** How long one chain read may take before it is abandoned, in milliseconds. Default 30000. */
  timeoutMs?: number;
  /**
   * Refuse a score that was written longer ago than this many seconds, or never, with `stale_score`.
   * Unset by default, which means a score is trusted however old it is: nothing on chain ages one, so
   * a gate that should stop admitting when the oracle has stopped writing has to say how long is too long.
   * A healthy score gets to about two of your oracle's proposals apart before the next one lands, so pick
   * more than that. Measured against this host's clock.
   */
  maxScoreAgeSeconds?: number;
  /**
   * Refuse an agent holding less than this with `below_bond`, in the bond token's base units, as a bigint
   * or a string of digits. Unset, the protocol's minimum is enough. A floor below the minimum still needs
   * the minimum. It compares the same number as `SigvaraReader.isTrusted(agent, minScore, minBond)`.
   */
  minBond?: bigint | string;
  /**
   * Accept only challenges this gate issued. Unset, any well-formed challenge the agent signed for this
   * audience in the last `ttlSeconds` is accepted, including one the agent wrote itself, so freshness
   * rests on the timestamp it signed. Set, the gate marks each nonce with a keyed hash and refuses any
   * other with `bad_proof`. Keeps no state, so give every instance of a gate the same secret. At least
   * 32 characters, and not one a caller could learn.
   */
  challengeSecret?: string;
  /**
   * 'production' makes the gate refuse to start unless `instances` and `maxScoreAgeSeconds` are both set.
   * Left out, they default to what suits a test bench and not a deployment: one process, so a fleet that
   * forgot to say otherwise replays a response admitted at one instance at another, and no age limit, so a
   * score left over from an oracle outage keeps passing. Unset, the gate keeps those defaults.
   */
  profile?: 'production';
}

export class SigvaraGate {
  private readonly verifier: SigvaraVerifier;
  private readonly nonces: NonceStore;
  private readonly ttl: number;
  private readonly maxScoreAge: number | undefined;
  private readonly minBond: bigint | undefined;
  /** A # field, not `private`, which only the compiler enforces: logging or serializing a gate would print it. */
  readonly #challengeSecret: string | undefined;
  /** In-flight nonces, so two concurrent admits in ONE process cannot both pass. */
  private readonly inFlight = new Set<string>();
  readonly threshold: number;
  readonly audience: string;

  constructor(config: GateConfig) {
    if (!config.audience) {
      throw new Error(
        'SigvaraGate: audience is required. It is signed into every challenge, so a ' +
        'response given to this gate cannot be relayed to another one.',
      );
    }
    // A threshold or lifetime that is not a usable number must stop the gate being built.
    //
    // `score < NaN` is false, so a threshold that came from `Number(process.env.X)` with X unset admitted every
    // active agent that could prove its key, whatever its score. A NaN lifetime made every spent nonce look
    // expired as soon as it was stored, so a captured proof could be replayed within its window. Both fail
    // open and say nothing, which is the wrong way for an admission check to be wrong.
    if (typeof config.threshold !== 'number' || !Number.isFinite(config.threshold) || config.threshold < 0) {
      throw new Error(`SigvaraGate: threshold must be a finite number, 0 or more (got ${String(config.threshold)}).`);
    }
    const ttl = config.ttlSeconds ?? 300;
    if (typeof ttl !== 'number' || !Number.isFinite(ttl) || ttl <= 0) {
      throw new Error(`SigvaraGate: ttlSeconds must be a positive number (got ${String(config.ttlSeconds)}).`);
    }
    // Same reason: an age that is NaN is older than nothing, so a limit read from an unset variable would
    // switch the freshness check off without a word.
    const maxAge = config.maxScoreAgeSeconds;
    if (maxAge !== undefined && (typeof maxAge !== 'number' || !Number.isFinite(maxAge) || maxAge <= 0)) {
      throw new Error(`SigvaraGate: maxScoreAgeSeconds must be a positive number (got ${String(maxAge)}).`);
    }
    // The defaults fail open in a deployment by omission, not by anything set wrong, so a production gate has
    // to say how many processes serve it and how old a score may be. Any other profile is refused rather than
    // ignored: 'prod' from an environment variable would otherwise build the unchecked gate it meant to rule out.
    if (config.profile !== undefined && config.profile !== 'production') {
      throw new Error(`SigvaraGate: profile must be 'production' or unset (got ${JSON.stringify(config.profile)}).`);
    }
    if (config.profile === 'production') {
      const missing: string[] = [];
      if (config.instances === undefined) {
        missing.push("instances ('single' for one process, 'multiple' with a shared atomic nonceStore)");
      }
      if (maxAge === undefined) missing.push("maxScoreAgeSeconds (more than two of your oracle's proposals apart)");
      if (missing.length > 0) {
        throw new Error(`SigvaraGate: profile is 'production', so these must be set: ${missing.join('; ')}.`);
      }
    }
    // A fleet sharing the in-memory default fails open: each instance has its own spent set, so a
    // captured response replays at another one. Refuse to start rather than admit twice.
    const instances = config.instances ?? 'single';
    if (instances !== 'single' && instances !== 'multiple') {
      throw new Error(`SigvaraGate: instances must be 'single' or 'multiple' (got ${String(config.instances)}).`);
    }
    if (instances === 'multiple' && typeof config.nonceStore?.consume !== 'function') {
      throw new Error(
        "SigvaraGate: instances is 'multiple', so nonceStore must implement an atomic consume() shared by " +
        'every instance (see atomicNonceStore). Without it a response admitted by one instance can be ' +
        'replayed at another.',
      );
    }
    if (config.challengeSecret !== undefined
        && (typeof config.challengeSecret !== 'string' || config.challengeSecret.length < 32)) {
      throw new Error('SigvaraGate: challengeSecret must be a string of at least 32 characters.');
    }
    this.verifier = new SigvaraVerifier({
      rpcUrl: config.rpcUrl, addresses: config.addresses, chainId: config.chainId,
      timeoutMs: config.timeoutMs,
    });
    this.threshold = config.threshold;
    this.audience = config.audience;
    this.ttl = ttl;
    this.maxScoreAge = maxAge;
    this.minBond = parseMinBond(config.minBond, 'SigvaraGate');
    this.#challengeSecret = config.challengeSecret;
    this.nonces = config.nonceStore ?? new MemoryNonceStore();
  }

  /**
   * Spend a nonce, once, even under concurrency.
   *
   * Prefers the store's atomic `consume` when it has one. Without it, `seen` then `add`
   * is two round trips and two concurrent requests can both see the nonce unspent, so a
   * local lock closes the window within this process. That is genuinely all it closes:
   * a fleet behind a load balancer needs `consume`, and the interface says so.
   */
  private async consumeNonce(nonce: string, expiresAt: number, nowSeconds: number): Promise<boolean> {
    if (this.nonces.consume) {
      const took = await this.nonces.consume(nonce, expiresAt);
      if (took) await this.nonces.prune(nowSeconds);
      return took;
    }
    if (this.inFlight.has(nonce)) return false;
    this.inFlight.add(nonce);
    try {
      if (await this.nonces.seen(nonce)) return false;
      await this.nonces.add(nonce, expiresAt);
      await this.nonces.prune(nowSeconds);
      return true;
    } finally {
      this.inFlight.delete(nonce);
    }
  }

  /** Issue a challenge for an agent to sign. Hand the whole object back to `admit`. */
  challenge(did: string): Challenge {
    if (this.#challengeSecret === undefined) return generateChallenge(did, this.audience, this.ttl);
    return generateChallenge(did, this.audience, this.ttl, (timestamp) => {
      const random = hexlify(randomBytes(16)).slice(2);
      return random + this.mark(did, timestamp, random);
    });
  }

  /** The keyed hash that says this gate issued a nonce, over everything the agent will sign. */
  private mark(did: string, timestamp: number, random: string): string {
    const message = [did, this.audience, String(timestamp), random].join('\n');
    return computeHmac('sha256', toUtf8Bytes(this.#challengeSecret as string), toUtf8Bytes(message)).slice(2);
  }

  private issuedHere(signed: { did: string; nonce: string; timestamp: number; audience?: string }): boolean {
    if (signed.audience !== this.audience || signed.nonce.length !== 96) return false;
    const random = signed.nonce.slice(0, 32);
    const want = this.mark(signed.did, signed.timestamp, random);
    const got = signed.nonce.slice(32);
    let difference = 0;
    for (let i = 0; i < want.length; i++) difference |= want.charCodeAt(i) ^ got.charCodeAt(i);
    return difference === 0;
  }

  /**
   * Admit or refuse.
   *
   * Order matters: the signature is checked before the replay check, and both before the status
   * and the score are read, so a caller who cannot prove an identity cannot make this gate read
   * either. What the proof itself costs is one identity read, because the key it is checked
   * against lives on chain: anyone who can form a well-sized signature for a registered agent
   * makes the gate do that one read, so rate-limit callers where the gate is exposed.
   */
  async admit(did: string, challenge: Challenge, signatureBase58: string): Promise<AdmitResult> {
    const base = { threshold: this.threshold, did };
    const nowSeconds = Math.floor(Date.now() / 1000);

    // Read the nonce out of the SIGNED bytes, never off the wrapper.
    //
    // `challenge` is an object the caller handed us and nothing in it is authenticated
    // except `payload`. Replay-checking `challenge.nonce` meant an attacker could resend
    // a captured payload and signature with a freshly invented wrapper nonce: the
    // signature still verified, and the replay check looked up a nonce that had never
    // been spent. The protection was bypassable by editing a field.
    let signed;
    try {
      signed = parseChallengePayload(challenge.payload);
    } catch {
      return { ...base, ok: false, reason: 'bad_proof' };
    }

    // Before any read, so a challenge this gate never issued costs it nothing.
    if (this.#challengeSecret !== undefined && !this.issuedHere(signed)) {
      return { ...base, ok: false, reason: 'bad_proof' };
    }

    const proved = await this.verifier.verifySignature(
      did, challenge.payload, signatureBase58, this.ttl, this.audience,
    );
    if (!proved) return { ...base, ok: false, reason: 'bad_proof' };

    // Expiry likewise comes from the signed timestamp plus this gate's own TTL, not from
    // a wrapper field a caller could set to the far future.
    //
    // The invariant: the spent mark outlives every window in which any gate accepts the payload.
    // Acceptance is inclusive (age <= ttl), and a shared store such as Redis with EXAT expires the
    // mark by its own clock, which may run ahead of a gate's. The margin covers a clock gap up to
    // MAX_FUTURE_SKEW_SECONDS, the same allowance the freshness check already makes, plus the
    // inclusive last second.
    const expiresAt = signed.timestamp + this.ttl + MAX_FUTURE_SKEW_SECONDS + 1;

    // After the signature, not before: an invalid proof must not be able to burn a nonce
    // and lock out the legitimate holder of that challenge.
    //
    // Spent per agent and audience, from the signed bytes. Keyed on the nonce alone, an agent with a
    // key of its own that learned another's outstanding nonce could sign that nonce itself, get it
    // spent first, and leave the other agent refused as `replayed`.
    const spent = id([signed.did, signed.audience ?? this.audience, signed.nonce].join('\n'));
    if (!(await this.consumeNonce(spent, expiresAt, nowSeconds))) {
      return { ...base, ok: false, reason: 'replayed' };
    }

    // Status before score, in the answer. An agent that is slashed or unbonded is refused on
    // standing, and reporting "below_threshold" for it would be a misleading reason: topping up
    // its score is not the fix. The reads do not depend on each other, so they go out together:
    // an admit costs the identity read that verifying the signature needs and one more round
    // trip, not one per question.
    const [active, bonded, score, writtenAt, stake] = await Promise.all([
      this.verifier.isActive(did),
      // The stored status is not enough. It is written when an agent is admitted, slashed or
      // unbonded, so a minimum stake raised afterwards leaves it Active while it holds less than the
      // contract now asks. SigvaraReader.isTrusted checks the bond held now for that reason, and a gate
      // that did not would admit what the reader refuses.
      this.verifier.hasMinimumStake(did),
      // getTotalScore() is the MATURED score, which is what the contract's own meetsThreshold
      // reads. Summing the raw factors gives the EARNED score instead, so a score earned minutes
      // ago would pass this gate and be refused on chain. Two layers disagreeing about who is
      // admitted is worse than either threshold being wrong. Read on its own rather than via
      // getReputation: the factor breakdown is a second contract read this decision never looks at.
      this.verifier.getTotalScore(did),
      // Only asked when the gate was given a limit, so a gate without one makes no extra read.
      this.maxScoreAge === undefined ? Promise.resolve(0) : this.verifier.getScoreUpdatedAt(did),
      this.minBond === undefined ? Promise.resolve(0n) : this.verifier.getStake(did),
    ]);
    // In the shared order (standing.ts). A score nobody has refreshed comes before the number: it cannot be
    // trusted either way, and "the oracle has stopped writing" is the more useful thing to tell the operator
    // than "the number is low". Zero means never written, which is no evidence of freshness, and is refused
    // the same way SigvaraReader does.
    const decision = standingDecision(
      { active, bonded, score, scoreUpdatedAt: writtenAt, stake }, this.threshold, this.maxScoreAge, nowSeconds, this.minBond,
    );
    if (decision.ok) return { ...base, ok: true, score };
    return decision.reason === 'not_active'
      ? { ...base, ok: false, reason: decision.reason }
      : { ...base, ok: false, reason: decision.reason, score };
  }
}
