'use strict';

/**
 * ERC-8004 validation answers (docs/adr/0014-answer-erc8004-validation-requests.md).
 *
 * Answers the kept validation request of each ERC-8004 agent linked on chain with that Sigvara
 * agent's spendable score, through SigvaraValidator, which accepts an answer only when it is true on
 * chain in the block it lands in. Which ERC-8004 agent holds a link is the oracle's rule, which the
 * contract cannot check: the newest claim, made by the operator, that still holds (link-scan.js). So
 * this pass finds links with the publisher's own scanner.
 *
 * It runs inside the publisher (publisher.js), after the feedback pass and at the block that pass
 * read at, whose links its scan covers. It uses the same process and the same key, so the two never
 * race for a nonce. VALIDATE_MODE=shadow (the default) works out and records each answer and retire
 * it would send, and sends nothing. VALIDATE_MODE=live sends them through the publisher's remote
 * signer, only while every gate passes. The mode is its own, so feedback can stay live while answers
 * are tried in shadow.
 *
 * What it reads stays in proportion to the 8004 agents operators have claimed, never to the requests
 * anyone opens: an agent claimed for the first time has its requests looked up in the registry's own
 * list of them, a few reads a run; one still waiting for its first is watched in the logs; and an
 * agent's later requests are never read, since only the first is kept. In live mode what has been
 * answered comes from the validator's own Answered and Retired logs, which only its owner can make.
 */

const { ethers } = require('ethers');
const policy = require('./publisher-policy');
const { spanRefused, readSplitting } = require('./log-spans');

const VALIDATOR_ABI = [
  'function owner() view returns (address)',
  'function validationRegistry() view returns (address)',
  'function agentRegistry() view returns (address)',
  'function identity() view returns (address)',
  'function reputation() view returns (address)',
  'function keptRequest(uint256 agentId) view returns (bytes32)',
  'function answeredFor(bytes32 requestHash) view returns (bytes32)',
  'function liveRequest(bytes32 didHash) view returns (bytes32)',
  'function linkHolds(uint256 agentId, bytes32 didHash) view returns (bool)',
  'function answer(bytes32 requestHash, bytes32 didHash, uint8 response, string responseURI, bytes32 responseHash)',
  'function retire(bytes32 requestHash, string responseURI, bytes32 responseHash)',
  'event Answered(uint256 indexed agentId, bytes32 indexed requestHash, bytes32 indexed didHash, uint8 response)',
  'event Retired(uint256 indexed agentId, bytes32 indexed requestHash, bytes32 indexed didHash)',
  'error ZeroRequestHash()',
  'error NotThisValidator(bytes32 requestHash)',
  'error NotKeptRequest(bytes32 keptRequestHash)',
  'error LinkDoesNotHold(uint256 agentId, bytes32 didHash)',
  'error ScoreMismatch(uint8 expected)',
  'error NeverAnswered(bytes32 requestHash)',
  'error LinkStillHolds(uint256 agentId, bytes32 didHash)',
  'error AgentSlashed(bytes32 didHash)',
  'error GasTooLow()',
  'error OwnableUnauthorizedAccount(address account)',
];
const REGISTRY_ABI = [
  'event ValidationRequest(address indexed validatorAddress, uint256 indexed agentId, string requestURI, bytes32 indexed requestHash)',
  'function getValidationStatus(bytes32 requestHash) view returns (address validatorAddress, uint256 agentId, uint8 response, bytes32 responseHash, string tag, uint256 lastUpdate)',
  'function getAgentValidations(uint256 agentId) view returns (bytes32[])',
];
const VALIDATOR = new ethers.Interface(VALIDATOR_ABI);

const ZERO_ADDRESS = /^0x0{40}$/i;
const ZERO_HASH = /^0x0{64}$/i;
// ISigvaraIdentity.AgentStatus: Active, Suspended, Slashed, PendingBond.
const SLASHED = 2;
const RUN = Object.freeze({ SHADOW: 'shadow', LIVE: 'live', BLOCKED: 'blocked' });
const STOP = 'stop';
// How many watched 8004 agents one request-log read names, as alternatives in its agentId topic.
const AGENTS_PER_READ = 50;
// Reads a run may spend looking up the requests of 8004 agents claimed for the first time.
const LOOKUP_READS_PER_RUN = 20;
// Windows of the validator's own logs a run may read, so a long catch-up is spread over runs.
const ANSWER_WINDOWS_PER_RUN = 50;
// Refusals about the moment, which the next run's reads, at a newer block, see for themselves before
// sending: the score or the link moved between the block read at and the estimate, or the estimate
// fell short of the contract's gas guard. Any other refusal is about the request itself, and waits for
// the next UTC day.
const TRANSIENT_REFUSALS = new Set(['ScoreMismatch', 'GasTooLow', 'LinkDoesNotHold', 'LinkStillHolds', 'NotKeptRequest', 'AgentSlashed']);

// The contract's error by name, or a plain revert with its words, such as the registry's Error("unknown").
const refusalName = (err) => {
  try {
    const parsed = VALIDATOR.parseError(err.data);
    if (!parsed) return 'an unknown refusal';
    return parsed.name === 'Error' || parsed.name === 'Panic' ? `${parsed.name}(${JSON.stringify(String(parsed.args[0]))})` : parsed.name;
  } catch {
    return 'an unknown refusal';
  }
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * The pass, over injected reads and an injected sender so it can be tested without a chain. See
 * chainReads below for the real reads.
 *
 * deps:
 *   cfg      { mode, chainId, identityRegistry, reputation, validator, publisher, sigvaraAgentId,
 *              fromBlock, chunkSize, maxTxsPerRun, allowAgentIds (Set or null), minBalance (bigint) }
 *   chain    getAgentInfo(didHash, blockTag) -> { operator, status }
 *   scanner  the publisher's link-scan.js scanner, which its feedback pass has run this cycle
 *   reads    head(), blockTime(block), reputationEvents(from, to), requestEvents(from, to, agentIds),
 *            agentValidations(agentId, block), requestValidator(requestHash, block),
 *            answerEvents(from, to), spendable(didHash, block), earned(didHash, block),
 *            keptRequest(agentId, block), answeredFor(requestHash, block), liveRequest(didHash, block),
 *            status(requestHash, block), linkHolds(agentId, didHash, block), validatorOwner(),
 *            agentWallet(agentId), balance(), pendingTxs()
 *   signer   address(), send(kind, agentId, args) -> tx hash, for kind 'answer' or 'retire'.
 *            Unused in shadow mode, which needs none.
 *   state    get(), set(state), persist()
 *   pause    what to wait between log reads, as the link scan does
 */
function createValidationPass({ cfg, chain, scanner, reads, signer, state, log = console.log, pause = () => sleep(400) }) {
  const blank = () => ({
    validator: cfg.validator, mode: cfg.mode, eventCursor: null, requestCursor: null, answerCursor: null, requests: {},
    lookups: {}, watching: [], pending: {}, lastRefreshDay: null, refusals: {},
    answers: {}, answerDay: {}, shadowAnswers: {}, shadowAnswerDay: {}, shadowLiveRequest: {}, shadow: [],
  });

  /**
   * One cycle. `readAt` is the block, and its time, the feedback pass read at this cycle, whose links
   * its scan covers; without it the pass reads the head itself, and answers nothing until the scan
   * covers that. `linked` holds the didHashes whose links that scan found. `maxTxs` is what is left of
   * the cycle's transaction cap; a slash's zero may use the whole of it.
   */
  async function runOnce({ linked = [], readAt: at = null, maxTxs = null } = {}) {
    const sigvaraAgent = policy.agentKey(cfg.sigvaraAgentId);
    const allowed = cfg.allowAgentIds ? new Set([...cfg.allowAgentIds].map(policy.agentKey)) : null;
    let s = { ...blank(), ...(state.get() ?? {}) };
    // What is kept is about one validator's requests: another contract starts over. Answers the old
    // one gave stay where they are.
    if (String(s.validator ?? '').toLowerCase() !== String(cfg.validator).toLowerCase()) {
      if (s.validator) log(`[validation] SigvaraValidator is now ${cfg.validator}, not ${s.validator}; starting over`);
      s = blank();
    }
    // A switch between shadow and live reads every agent again at once.
    if (s.mode !== cfg.mode) { s.mode = cfg.mode; s.lastRefreshDay = null; }
    const head = at ? at.block : await reads.head();
    const readAt = at ?? { block: head, time: await reads.blockTime(head) };
    const today = policy.utcDay(readAt.time);
    const out = { planned: [], sent: [], skipped: [], blocked: [] };

    // Shadow mode keeps what it would have sent apart from what was really sent, so its log follows
    // the same rules live mode would.
    const shadowRun = cfg.mode === 'shadow';
    const answers = shadowRun ? s.shadowAnswers : s.answers;
    const answerDay = shadowRun ? s.shadowAnswerDay : s.answerDay;
    // The 8004 agents whose live answer, by these records, is this Sigvara agent's score.
    const carriers = (didHash) => Object.keys(answers)
      .filter((id) => answers[id].didHash === didHash && answers[id].tag === policy.ANSWER_TAG);
    // Only a Sigvara agent claimed by an 8004 agent that asked, or one already answered for, can have
    // anything to send.
    const relevant = (didHash) => carriers(didHash).length > 0
      || scanner.claimants(didHash).some((id) => s.requests[policy.agentKey(id)] !== undefined);
    const queue = (didHash, kind) => { s.pending[didHash] ??= { kind, txHash: null, block: null, evidenceRoot: null }; };
    const claims = scanner.claimList();
    const claimed = new Set(claims.map((c) => policy.agentKey(c.agentId)));
    const fresh = [];
    const keep = (agentId, hash) => { s.requests[agentId] = hash; fresh.push(agentId); };
    // Log reads a span at a time, halved when the node refuses one for its size, and paced; at most
    // `windows` spans this run when given.
    async function eachSpan(cursor, read, onLogs, windows = Infinity) {
      for (let start = s[cursor]?.block ?? cfg.fromBlock, n = 0; start <= head && n < windows; n++) {
        const end = Math.min(start + cfg.chunkSize - 1, head);
        onLogs(await readSplitting(read, start, end, { tooBig: spanRefused, pause }));
        s[cursor] = { block: end + 1 };
        start = end + 1;
        if (start <= head) await pause();
      }
    }

    // 1. Claimed agents still waiting for their first request, watched in the logs. Each read failing
    // here or below leaves its cursor where it was, and what is already pending is still answered.
    try {
      const watched = s.watching.filter((id) => claimed.has(id) && s.requests[id] === undefined);
      if (!watched.length) s.requestCursor = { block: Math.max(s.requestCursor?.block ?? cfg.fromBlock, head + 1) };
      await eachSpan('requestCursor', async (from, to) => {
        const found = [];
        for (let i = 0; i < watched.length; i += AGENTS_PER_READ) found.push(...await reads.requestEvents(from, to, watched.slice(i, i + AGENTS_PER_READ)));
        return found;
      }, (logs) => {
        for (const r of [...logs].sort((a, b) => a.block - b.block || a.logIndex - b.logIndex)) {
          const agentId = policy.agentKey(r.agentId);
          const hash = String(r.requestHash).toLowerCase();
          // The first is kept, never a hash of zero, which SigvaraValidator refuses.
          if (s.requests[agentId] === undefined && !ZERO_HASH.test(hash)) keep(agentId, hash);
        }
      });
    } catch (err) {
      log(`[validation] reading new requests failed: ${err.message}; tried again next run`);
    }

    // 2. An agent claimed for the first time: its requests so far, from the registry's own list of them
    // (getAgentValidations), oldest first, a few reads a run. Found, it is answered; not found, it is
    // watched from this block on. The reads are shared out one agent per Sigvara agent at a time, oldest
    // claim first, so no operator's claims can use up another's turn. Within one Sigvara agent's, a
    // lookup already part way, or one that failed, goes after those not yet started, and a lookup that
    // fails holds up no other.
    let lookupBudget = LOOKUP_READS_PER_RUN;
    const byDid = new Map();
    const seen = new Set();
    for (const c of claims) {
      const id = policy.agentKey(c.agentId);
      if (seen.has(id) || s.requests[id] !== undefined || s.watching.includes(id)) continue;
      seen.add(id);
      if (!byDid.has(c.didHash)) byDid.set(c.didHash, []);
      byDid.get(c.didHash).push(id);
    }
    for (const list of byDid.values()) list.sort((a, b) => Number(s.lookups[a] !== undefined) - Number(s.lookups[b] !== undefined));
    const newcomers = [];
    for (let round = 0; newcomers.length < seen.size; round++) {
      for (const list of byDid.values()) if (round < list.length) newcomers.push(list[round]);
    }
    for (const agentId of newcomers) {
      if (lookupBudget <= 0) break;
      try {
        lookupBudget -= 1;
        const hashes = (await reads.agentValidations(agentId, head)).map((h) => String(h).toLowerCase());
        let i = s.lookups[agentId] ?? 0;
        let found = null;
        while (i < hashes.length && lookupBudget > 0 && !found) {
          if (!ZERO_HASH.test(hashes[i])) {
            lookupBudget -= 1;
            if (String(await reads.requestValidator(hashes[i], head)).toLowerCase() === cfg.validator.toLowerCase()) found = hashes[i];
          }
          i += 1;
          // How far it got stays, so a read that fails next costs only that read again.
          s.lookups[agentId] = i;
        }
        if (found) {
          keep(agentId, found);
          delete s.lookups[agentId];
        } else if (i >= hashes.length) {
          s.watching.push(agentId);
          delete s.lookups[agentId];
        }
      } catch (err) {
        // Behind those not yet started, next run.
        s.lookups[agentId] ??= 0;
        log(`[validation] looking up agent ${agentId}'s requests failed: ${err.message}; tried again next run`);
      }
    }

    // 3. What the validator has answered and retired, from its own logs, so the live records follow the
    // chain: a send that timed out and landed, and a state file that was lost, which is read again from
    // the deployment block, a bounded number of windows a run. Read in shadow mode too, so a switch to
    // live finds them current.
    try {
      await eachSpan('answerCursor', (from, to) => reads.answerEvents(from, to), (logs) => {
        for (const e of logs) {
          const agentId = policy.agentKey(e.agentId);
          const answered = e.kind === 'answered';
          s.answers[agentId] = {
            ...s.answers[agentId], didHash: String(e.didHash).toLowerCase(), request: String(e.requestHash).toLowerCase(),
            value: answered ? Number(e.response) : 0, tag: answered ? policy.ANSWER_TAG : policy.RETIRED_TAG,
          };
        }
      }, ANSWER_WINDOWS_PER_RUN);
    } catch (err) {
      log(`[validation] reading what was answered failed: ${err.message}; tried again next run`);
    }
    // In live mode, what was answered must be known up to the read block before anything but a slash's
    // zero goes out, or an answer whose link ended could be missed.
    const answersRead = shadowRun || (s.answerCursor?.block ?? cfg.fromBlock) > head;

    for (const agentId of fresh) for (const didHash of scanner.didsClaimedBy(agentId)) queue(didHash, 'requested');
    for (const didHash of linked) if (relevant(didHash)) queue(didHash, 'linked');

    // Finalized scores and slashes since the last run, newest per agent.
    try {
      for (let start = s.eventCursor?.block ?? cfg.fromBlock; start <= head; start += cfg.chunkSize) {
        const end = Math.min(start + cfg.chunkSize - 1, head);
        for (const e of await reads.reputationEvents(start, end)) {
          if (relevant(e.didHash)) s.pending[e.didHash] = { kind: e.kind, txHash: e.txHash, block: e.block, evidenceRoot: e.evidenceRoot ?? null };
        }
        s.eventCursor = { block: end + 1 };
      }
    } catch (err) {
      log(`[validation] reading new scores failed: ${err.message}; tried again next run`);
    }

    // Once per UTC day: every Sigvara agent answered for, since a rise is released over days and an
    // unchanged answer is resent weekly; and every request not yet answered, or retired, whose link
    // may have come back with no log to say so. In live mode, only once what was answered is known.
    if (s.lastRefreshDay !== today && answersRead) {
      for (const a of Object.values(answers)) if (a.tag === policy.ANSWER_TAG) queue(a.didHash, 'refresh');
      for (const agentId of Object.keys(s.requests)) {
        if (answers[agentId]?.tag === policy.ANSWER_TAG) continue;
        for (const didHash of scanner.didsClaimedBy(agentId)) queue(didHash, 'refresh');
      }
      s.lastRefreshDay = today;
    }
    // What no longer names a claimed agent is let go: claimed again, it is looked up again.
    s.watching = s.watching.filter((id) => claimed.has(id) && s.requests[id] === undefined);
    for (const id of Object.keys(s.lookups)) if (!claimed.has(id)) delete s.lookups[id];
    for (const id of Object.keys(s.requests)) if (!claimed.has(id) && !s.answers[id] && !s.shadowAnswers[id]) delete s.requests[id];
    for (const [agentId, r] of Object.entries(s.refusals)) if (r.day !== today) delete s.refusals[agentId];
    // Saved at once: the scans have moved past what they found, and will not hand it over again.
    persistAs(s);

    // The gates of ADR 0008 for posting, and the validator's owner, which every answer is sent as.
    const owner = await reads.validatorOwner();
    const gates = policy.liveGateProblems({
      publisher: cfg.publisher,
      agentWallet: await reads.agentWallet(cfg.sigvaraAgentId),
      signerAddress: cfg.mode === 'live' ? await signer.address() : cfg.publisher,
      balance: await reads.balance(),
      minBalance: cfg.minBalance,
      pendingTxs: cfg.mode === 'live' ? await reads.pendingTxs() : 0,
    });
    if (String(owner ?? '').toLowerCase() !== String(cfg.publisher).toLowerCase()) {
      gates.push(`SigvaraValidator's owner is ${owner ?? 'unreadable'}, not the publisher ${cfg.publisher}`);
    }
    if (gates.length) {
      out.blocked = gates;
      log(`[validation] ${cfg.mode === 'live' ? 'answering blocked' : 'live mode would be blocked'}: ${gates.join('; ')}`);
    }
    const run = shadowRun ? RUN.SHADOW : gates.length ? RUN.BLOCKED : RUN.LIVE;
    out.run = run;
    const sending = run === RUN.LIVE;
    // A blocked live run writes no answer of its own, so it loses nothing it owes.
    const recording = run !== RUN.BLOCKED;

    // Every link up to the read block must be known, or an answer could go to the wrong agent; and in
    // live mode every answer, or one whose link ended could be left live. Until both are, only a
    // slash's zero goes out, on agents already answered for it: where the score is live needs no link,
    // and each is checked against the chain before it is sent.
    let zerosOnly = false;
    if (!scanner.covers(head)) {
      log(`[validation] the link scan has not reached block ${head}; only a slash's zero goes out this run`);
      zerosOnly = true;
    } else if (!answersRead) {
      log(`[validation] what was answered is read only to block ${(s.answerCursor?.block ?? cfg.fromBlock) - 1}, not ${head}; only a slash's zero goes out this run`);
      zerosOnly = true;
    }

    // The request each Sigvara agent's score was answered on this run, outside a slash: what the
    // chain's liveRequest says once that send's receipt is in, which is after the block read at.
    const answeredNow = {};
    // What has been answered: the chain's word, or in shadow mode, which sends nothing, the records'.
    const view = shadowRun ? {
      kept: async (agentId) => s.requests[agentId],
      current: async (agentId, request) => {
        const a = answers[agentId];
        return a && a.request === request && a.at !== undefined ? { didHash: a.didHash, value: a.value, tag: a.tag, at: a.at } : null;
      },
      liveRequest: async (didHash) => s.shadowLiveRequest[didHash],
    } : {
      kept: async (agentId) => {
        const kept = String(await reads.keptRequest(agentId, head)).toLowerCase();
        return ZERO_HASH.test(kept) ? s.requests[agentId] : kept;
      },
      current: async (agentId, request) => {
        const status = await reads.status(request, head);
        if (!status.tag) return null;
        const didHash = String(await reads.answeredFor(request, head)).toLowerCase();
        return { didHash, value: Number(status.response), tag: status.tag, at: Number(status.lastUpdate) };
      },
      liveRequest: async (didHash) => answeredNow[didHash] ?? String(await reads.liveRequest(didHash, head)).toLowerCase(),
    };

    const budget = maxTxs ?? cfg.maxTxsPerRun;
    let txs = 0;
    // A slash's zero may use the whole cap, whatever the feedback pass used of it.
    const capped = (zero) => sending && txs >= (zero ? cfg.maxTxsPerRun : budget);
    const sendFailed = (err) => Object.assign(err, { sendFailed: true });
    // The contract refusing this one answer, at the estimate. Nothing was sent, and the next agent's
    // would not fail the same way. A revert with no data is how Arc's node shows a rate limit, so it
    // is not one of these.
    const refusedForThisAgent = (err) => err?.code === 'CALL_EXCEPTION' && /^0x[0-9a-f]{8}/i.test(String(err.data ?? ''));
    const describe = (e) => `${e.kind} agent ${e.agentId}${e.kind === 'retire' ? '' : ` ← ${e.value}`} (${e.didHash.slice(0, 10)}…, ${e.reason})`;
    // A refusal earlier today, which a slash's zero does not wait for.
    const refusedToday = (agentId, slashed) => !slashed && s.refusals[agentId]?.day === today;

    /**
     * Sends one answer or retire, or, when not sending, records it as planned. Returns 'sent', or
     * 'again' or 'refused' when the contract refused it: then nothing was sent, the run goes on, and
     * the agent waits for the next run ('again') or the next UTC day.
     */
    async function send(kind, agentId, args, entry) {
      if (!sending) {
        out.planned.push(entry);
        s.shadow = [...s.shadow, { ...entry, at: readAt.time }].slice(-50);
        log(`[validation] ${cfg.mode === 'live' ? 'would send (blocked)' : 'shadow'}: ${describe(entry)}`);
        return 'sent';
      }
      if (await reads.balance() < cfg.minBalance) throw sendFailed(new Error('the publisher\'s balance fell below the floor'));
      txs += 1;
      let tx;
      try {
        tx = await signer.send(kind, agentId, args);
      } catch (err) {
        if (!refusedForThisAgent(err)) throw sendFailed(err);
        txs -= 1;
        const name = refusalName(err);
        out.skipped.push({ didHash: entry.didHash, agentId, reason: `refused: ${name}` });
        log(`[validation] ${describe(entry)} refused by SigvaraValidator: ${name}`);
        if (TRANSIENT_REFUSALS.has(name)) return 'again';
        s.refusals[agentId] = { day: today, kind, request: entry.request, reason: name };
        return 'refused';
      }
      log(`[validation] ${describe(entry)} tx=${tx}`);
      out.sent.push({ ...entry, tx });
      return 'sent';
    }

    const file = (agentId, request, didHash, fields) => policy.encodeFeedback(policy.answerFile({
      chainId: cfg.chainId, identityRegistry: cfg.identityRegistry, validator: cfg.validator, reputation: cfg.reputation,
      readAt, agentId, requestHash: request, didHash, ...fields,
    }));
    const answerArgs = (agentId, request, didHash, value, earned, why) => {
      const f = file(agentId, request, didHash, { spendable: value, earned, event: why.kind === 'updated' || why.kind === 'zeroed' ? why : null });
      return [request, didHash, value, f.uri, f.hash];
    };
    const retireArgs = (agentId, request, didHash, reason) => {
      const f = file(agentId, request, didHash, { retired: reason });
      return [request, f.uri, f.hash];
    };

    // Sets a slashed agent's answer on 8004 agent `id` to zero, when the chain says it is still that
    // agent's live answer and not zero already. A slashed agent reads as zero wherever its answer is
    // live, whatever the link does after (ADR 0014, section 2.4), and the contract never retires it.
    // Returns STOP when the cap is reached, else whether to try again next run.
    async function zero(id, didHash, why, reason) {
      const rec = answers[id];
      const current = await view.current(id, rec.request);
      if (!current || current.tag !== policy.ANSWER_TAG || current.didHash !== didHash) {
        // Nothing of this agent's is live there after all. The records follow the chain.
        if (recording) {
          if (current) answers[id] = { ...rec, ...current };
          else delete answers[id];
        }
        return false;
      }
      if (current.value === 0) return false;
      if (capped(true)) return STOP;
      const entry = { kind: 'answer', didHash, agentId: id, request: rec.request, value: 0, earned: 0, block: head, reason: `${why.kind}, ${reason}` };
      const result = await send('answer', id, answerArgs(id, rec.request, didHash, 0, 0, why), entry);
      if (result === 'sent' && recording) answers[id] = { ...rec, value: 0, block: head, day: today, at: readAt.time };
      return result === 'again';
    }

    // Brings one Sigvara agent's answers up to date. Returns 'done', 'keep' (try again next run) or
    // STOP (the run's transaction cap is reached; nothing more is sent).
    async function handle(didHash, why) {
      if (!relevant(didHash)) return 'done';
      const info = await chain.getAgentInfo(didHash, head);
      const registered = !ZERO_ADDRESS.test(String(info.operator));
      const slashed = registered && Number(info.status) === SLASHED;
      // Until the links and what was answered are both known to the read block, only a slash's zero
      // goes out, on every agent already answered for it, the linked one included. The rest waits.
      if (zerosOnly) {
        if (!slashed) return 'keep';
        for (const id of carriers(didHash)) if (await zero(id, didHash, why, 'slashed') === STOP) return STOP;
        return 'keep';
      }
      const linkedTo = registered ? await scanner.claimedAgentAt(didHash, info.operator, head) : undefined;
      const target = linkedTo === undefined ? undefined : policy.agentKey(linkedTo);
      let keep = false;

      // 1. The 8004 agent the link names now, if it has asked. A refusal here does not hold up 2.
      let skipped = null;
      if (!registered) skipped = 'not registered';
      else if (target === undefined) skipped = 'not linked on chain';
      else if (target === sigvaraAgent) skipped = "Sigvara's own registration";
      else if (allowed && !allowed.has(target)) skipped = 'not on VALIDATE_ALLOW_AGENT_IDS';
      else if (s.requests[target] === undefined) skipped = 'no validation request';
      else if (refusedToday(target, slashed)) skipped = `refused earlier today: ${s.refusals[target].reason}`;
      // Once a day for the 8004 agent and once a day for this Sigvara agent, except a slash's zero.
      else if (!policy.mayPostNow(answers[target]?.day, readAt.time, slashed)
        || !policy.mayPostNow(answerDay[didHash], readAt.time, slashed)) keep = true; // tomorrow
      else {
        const request = await view.kept(target);
        const value = slashed ? 0 : Number(await reads.spendable(didHash, head));
        const current = await view.current(target, request);
        const due = policy.answerDue(current, { didHash, value }, readAt.time);
        if (due === 'unchanged') {
          skipped = `unchanged at ${value}`;
          if (sending) answers[target] = { ...answers[target], didHash, value, tag: policy.ANSWER_TAG, request, at: current.at };
        } else if (!(slashed && current?.didHash === didHash) && !(await reads.linkHolds(target, didHash, head))) {
          // The contract tests a link as a 32-byte value read with a fixed gas allowance, which the
          // oracle's reads do not, so the two can disagree. It would refuse the answer.
          skipped = 'SigvaraValidator does not see the link';
        } else {
          if (capped(slashed)) return STOP;
          const earned = Number(await reads.earned(didHash, head));
          const entry = {
            kind: 'answer', didHash, agentId: target, request, value, earned, block: head,
            reason: due === 'stale' ? `${why.kind}, unchanged for 7 days` : why.kind,
          };
          const result = await send('answer', target, answerArgs(target, request, didHash, value, earned, why), entry);
          if (result === 'sent' && recording) {
            answers[target] = { ...answers[target], didHash, value, tag: policy.ANSWER_TAG, request, block: head, day: today, at: readAt.time };
            answerDay[didHash] = today;
            if (!slashed) {
              if (shadowRun) s.shadowLiveRequest[didHash] = request;
              else answeredNow[didHash] = request;
            }
          }
          if (result === 'again') keep = true;
        }
      }
      if (skipped) out.skipped.push({ didHash, agentId: target, reason: skipped });

      // 2. Any other 8004 agent whose live answer is this agent's score: its link ended or moved.
      for (const old of carriers(didHash)) {
        if (old === target) continue;
        if (refusedToday(old, slashed)) {
          out.skipped.push({ didHash, agentId: old, reason: `refused earlier today: ${s.refusals[old].reason}` });
          continue;
        }
        if (slashed) {
          const zeroed = await zero(old, didHash, why, 'slashed, no longer linked');
          if (zeroed === STOP) return STOP;
          if (zeroed) keep = true;
          continue;
        }
        const rec = answers[old];
        const current = await view.current(old, rec.request);
        if (!current || current.tag !== policy.ANSWER_TAG || current.didHash !== didHash) {
          // Nothing of this agent's is live there after all. The records follow the chain.
          if (recording) {
            if (current) answers[old] = { ...rec, ...current };
            else delete answers[old];
          }
          continue;
        }
        // Retired once the link no longer holds, or once this agent's score has been answered on
        // another request, as the contract allows. Until then it stays as it was: the daily read
        // tries again.
        if (await view.liveRequest(didHash) === rec.request && await reads.linkHolds(old, didHash, head)) {
          out.skipped.push({ didHash, agentId: old, reason: 'link moved; retired once the new agent is answered' });
          continue;
        }
        if (capped(false)) return STOP;
        const reason = target === undefined ? 'the link no longer holds' : `the score moved to agent ${target}`;
        const entry = { kind: 'retire', didHash, agentId: old, request: rec.request, value: 0, block: head, reason: `${why.kind}, ${reason}` };
        const result = await send('retire', old, retireArgs(old, rec.request, didHash, reason), entry);
        // Not a day's answer: a link that comes back the same day can be answered at once.
        if (result === 'sent' && recording) answers[old] = { ...rec, value: 0, tag: policy.RETIRED_TAG, block: head, at: readAt.time };
        if (result === 'again') keep = true;
      }
      return keep ? 'keep' : 'done';
    }

    const order = Object.entries(s.pending).sort(([, a], [, b]) => (a.block ?? Infinity) - (b.block ?? Infinity));
    for (const [didHash, why] of order) {
      try {
        const result = await handle(didHash, why);
        if (result === STOP) break;
        if (result === 'done' && recording) delete s.pending[didHash];
      } catch (err) {
        // Left pending, and tried again next run. A failed send stops the run: the next one would
        // most likely fail the same way.
        log(`[validation] ${didHash.slice(0, 10)}… not answered this run: ${err.message}`);
        if (err.sendFailed) break;
      }
    }
    persistAs(s);
    return out;
  }

  function persistAs(s) {
    state.set(s);
    state.persist();
  }

  return { runOnce };
}

// ---- the real reads ----------------------------------------------------------

/** The validator's wiring, read once at start: which registries and Sigvara contracts it names. */
async function readWiring(provider, validator) {
  const v = new ethers.Contract(validator, VALIDATOR_ABI, provider);
  const [validationRegistry, agentRegistry, identity, reputation] = await Promise.all([
    v.validationRegistry(), v.agentRegistry(), v.identity(), v.reputation(),
  ]);
  return { validationRegistry, agentRegistry, identity, reputation };
}

/** Why the validator does not belong with this publisher's configuration, one line each. */
function wiringProblems(wiring, { identityRegistry, identity, reputation }) {
  const same = (a, b) => String(a).toLowerCase() === String(b).toLowerCase();
  const out = [];
  if (!same(wiring.agentRegistry, identityRegistry)) out.push(`SigvaraValidator names the ERC-8004 registry ${wiring.agentRegistry}, not EXTERNAL_IDENTITY_ADDRESS ${identityRegistry}`);
  if (!same(wiring.identity, identity)) out.push(`SigvaraValidator names SigvaraIdentity ${wiring.identity}, not IDENTITY_ADDRESS ${identity}`);
  if (!same(wiring.reputation, reputation)) out.push(`SigvaraValidator names SigvaraReputation ${wiring.reputation}, not REPUTATION_ADDRESS ${reputation}`);
  return out;
}

/**
 * The pass's reads on chain, added to `base`, the publisher's own (head, blockTime,
 * reputationEvents, spendable, earned, agentWallet, balance, pendingTxs).
 */
function chainReads({ provider, chain, validator, validationRegistry, base }) {
  const v = new ethers.Contract(validator, VALIDATOR_ABI, provider);
  const registry = new ethers.Contract(validationRegistry, REGISTRY_ABI, provider);
  const at = (block) => ({ blockTag: block });
  const requestTopic = registry.interface.getEvent('ValidationRequest').topicHash;
  const byValidator = ethers.zeroPadValue(validator, 32).toLowerCase();
  const answerTopics = [[VALIDATOR.getEvent('Answered').topicHash, VALIDATOR.getEvent('Retired').topicHash]];
  // A span the node refuses for its size is halved by the caller, not asked again here.
  const logRetry = (err) => chain.isTransientReadError(err) && !spanRefused(err);
  return {
    ...base,
    // The requests naming the validator from these 8004 agents only, through the agentId topic.
    requestEvents: async (from, to, agentIds) => {
      const topics = [requestTopic, byValidator, agentIds.map((id) => ethers.toBeHex(BigInt(id), 32))];
      const logs = await chain.readWithBackoff('request logs', () => provider.getLogs({ address: validationRegistry, topics, fromBlock: from, toBlock: to }), 4, logRetry);
      return logs.map((l) => {
        const parsed = registry.interface.parseLog(l);
        return { agentId: parsed.args.agentId.toString(), requestHash: String(parsed.args.requestHash).toLowerCase(), block: l.blockNumber, logIndex: l.index };
      });
    },
    agentValidations: (agentId, block) => chain.readWithBackoff('getAgentValidations', async () => [...await registry.getAgentValidations(agentId, at(block))]),
    requestValidator: async (requestHash, block) => (await chain.readWithBackoff('getValidationStatus', () => registry.getValidationStatus(requestHash, at(block)))).validatorAddress,
    // The validator's own Answered and Retired logs, oldest first.
    answerEvents: async (from, to) => {
      const logs = await chain.readWithBackoff('answer logs', () => provider.getLogs({ address: validator, topics: answerTopics, fromBlock: from, toBlock: to }), 4, logRetry);
      return logs.map((l) => {
        const parsed = VALIDATOR.parseLog(l);
        return {
          kind: parsed.name === 'Answered' ? 'answered' : 'retired', agentId: parsed.args.agentId.toString(),
          requestHash: String(parsed.args.requestHash).toLowerCase(), didHash: String(parsed.args.didHash).toLowerCase(),
          response: parsed.name === 'Answered' ? Number(parsed.args.response) : 0, block: l.blockNumber, logIndex: l.index,
        };
      });
    },
    keptRequest: (agentId, block) => chain.readWithBackoff('keptRequest', () => v.keptRequest(agentId, at(block))),
    answeredFor: (requestHash, block) => chain.readWithBackoff('answeredFor', () => v.answeredFor(requestHash, at(block))),
    liveRequest: (didHash, block) => chain.readWithBackoff('liveRequest', () => v.liveRequest(didHash, at(block))),
    linkHolds: (agentId, didHash, block) => chain.readWithBackoff('linkHolds', () => v.linkHolds(agentId, didHash, at(block))),
    status: async (requestHash, block) => {
      const st = await chain.readWithBackoff('getValidationStatus', () => registry.getValidationStatus(requestHash, at(block)));
      return { response: Number(st.response), tag: st.tag, lastUpdate: Number(st.lastUpdate) };
    },
    validatorOwner: async () => {
      try { return await chain.readWithBackoff('owner', () => v.owner()); } catch { return null; }
    },
  };
}

/** The calldata of an answer or a retire, for the publisher's remote signer. */
function encodeCall(kind, args) {
  if (kind !== 'answer' && kind !== 'retire') throw new Error(`SigvaraValidator has no ${kind}`);
  return VALIDATOR.encodeFunctionData(kind, args);
}

module.exports = { createValidationPass, readWiring, wiringProblems, chainReads, encodeCall, VALIDATOR_ABI };
