'use strict';

/**
 * ERC-8004 publisher (docs/adr/0008-sigvara-as-erc8004-signal-provider.md).
 *
 * Publishes the spendable score of each Sigvara agent linked on chain to the ERC-8004 Reputation
 * Registry as feedback tagged `sigvara` / `score`, from one publisher address that Sigvara names as
 * the agentWallet of its own ERC-8004 registration. Catalogs that filter feedback by a trusted
 * client can then show the score with no integration of their own.
 *
 * It reads the chain only, never oracle state: finalized scores from SigvaraReputation's
 * ReputationUpdated and ReputationZeroed, and links with the same scanner and rules the oracle
 * uses (link-scan.js). It runs beside the primary, and only there: a second copy would be a second
 * provider, or race the first for nonces.
 *
 * PUBLISH_MODE=shadow (the default) reads everything and logs and records each post it would
 * make, with no key and no transaction. PUBLISH_MODE=live posts, through a remote signer on
 * another host, and only while every gate in publisher-policy.liveGateProblems passes.
 *
 * With SIGVARA_VALIDATOR_ADDRESS set, each cycle then answers ERC-8004 validation requests
 * through SigvaraValidator (validation.js, docs/adr/0014-answer-erc8004-validation-requests.md),
 * in a mode of its own, VALIDATE_MODE, shadow by default.
 *
 *   node publisher.js
 */

require('./config').requireValidNumericConfig('publisher');

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const policy = require('./publisher-policy');
const validationPass = require('./validation');
const { createLinkScanner } = require('./link-scan');
const signerAuth = require('./signer-auth');
const { rpcProvider } = require('./rpc-provider');
const { webhookPayload, trackPollOutcome } = require('./watcher-policy');
const { redact } = require('./event-index');
const { wordsOf } = require('./log-spans');

const REPUTATION_EVENTS = [
  'event ReputationUpdated(bytes32 indexed didHash, uint8 totalScore, uint256 timestamp, bytes32 evidenceRoot)',
  'event ReputationZeroed(bytes32 indexed didHash)',
];
const SCORE_ABI = [
  'function getTotalScore(bytes32 didHash) view returns (uint8)',
  'function getEarnedScore(bytes32 didHash) view returns (uint8)',
  ...REPUTATION_EVENTS,
];
const FEEDBACK_ABI = [
  'function getLastIndex(uint256 agentId, address clientAddress) view returns (uint64)',
  'function readFeedback(uint256 agentId, address clientAddress, uint64 feedbackIndex) view returns (int128 value, uint8 valueDecimals, string tag1, string tag2, bool isRevoked)',
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function revokeFeedback(uint256 agentId, uint64 feedbackIndex)',
];
const WALLET_ABI = ['function getAgentWallet(uint256 agentId) view returns (address)'];
const ZERO = /^0x0{40}$/i;
// What a run does: works out and records what live mode would post (shadow), posts it (live), or,
// in live mode with a gate failing, reads and records nothing so it loses nothing it owes (blocked).
const RUN = Object.freeze({ SHADOW: 'shadow', LIVE: 'live', BLOCKED: 'blocked' });
// Runs in a row that fail, or that a gate blocks in live mode, before a person hears about it, as
// for the slash keepers: one failed read is routine. Six runs are half an hour at POLL_SECONDS=300.
const FAILED_RUNS_ALERT = 6;
// Said again while it goes on, so one alert missed is not one forgotten.
const ALERT_AGAIN_MS = 24 * 3600 * 1000;

/**
 * The publisher's cycle, over injected reads and an injected sender so it can be tested without a
 * chain. See the bottom of this file for the real ones.
 *
 * deps:
 *   cfg      { mode, chainId, identityRegistry, reputation, publisher, sigvaraAgentId, fromBlock,
 *              chunkSize, maxTxsPerRun, allowAgentIds (Set or null), minBalance (bigint) }
 *   chain    getAgentInfo(didHash, blockTag)
 *   scanner  a link-scan.js scanner over the publisher's own state
 *   reads    head(), blockTime(block), reputationEvents(from, to), spendable(didHash, block),
 *            earned(didHash, block), agentWallet(agentId), liveFeedback(agentId, client), balance(),
 *            pendingTxs()
 *   signer   address() (null when it does not answer), send(kind, agentId, args) -> tx hash.
 *            Unused in shadow mode, which needs none.
 *   state    get(), set(state), persist()
 *   registry scan() -> { known, reach }: known(didHash, block), whether the agent had bonded by a block, up to `reach`,
 *            read as the oracle reads them. It does not throw: a failed read leaves `reach` where it
 *            got to. Without it, every link log is checked, as before.
 *   pause    waited between two windows of reputation events (400 ms by default)
 */
function createPublisher({ cfg, chain, scanner, reads, signer, state, registry = null, log = console.log,
  pause = () => new Promise((resolve) => setTimeout(resolve, 400)) }) {
  const blank = () => ({
    mode: cfg.mode, eventCursor: null, pending: {}, tracked: [], lastRefreshDay: null,
    posted: {}, postedBy: {}, postDay: {}, shadowPosted: {}, shadowPostedBy: {}, shadowPostDay: {}, shadow: [],
  });
  // Folds the reputation events since the last run into `pending`, newest per agent. Paced like
  // the link scan, so the catch-up after an outage, which can run to dozens of windows, is not a
  // burst on the node the oracle may share.
  async function foldEvents(s, head) {
    const cursor = s.eventCursor ?? { block: cfg.fromBlock, logIndex: 0 };
    for (let start = cursor.block; start <= head; start += cfg.chunkSize) {
      if (start > cursor.block) await pause();
      const end = Math.min(start + cfg.chunkSize - 1, head);
      for (const e of await reads.reputationEvents(start, end)) {
        if (e.block < cursor.block || (e.block === cursor.block && e.logIndex < cursor.logIndex)) continue;
        s.pending[e.didHash] = { kind: e.kind, txHash: e.txHash, block: e.block, evidenceRoot: e.evidenceRoot ?? null };
        if (!s.tracked.includes(e.didHash)) s.tracked.push(e.didHash);
      }
      s.eventCursor = { block: end + 1, logIndex: 0 };
    }
  }

  /** One cycle. Returns what it did, for the log and for tests. */
  async function runOnce() {
    const sigvaraAgent = policy.agentKey(cfg.sigvaraAgentId);
    const allowed = cfg.allowAgentIds ? new Set([...cfg.allowAgentIds].map(policy.agentKey)) : null;
    const s = { ...blank(), ...(state.get() ?? {}) };
    // A switch between shadow and live reads every agent again at once, so the first live run does
    // not wait for the next day's refresh.
    if (s.mode !== cfg.mode) { s.mode = cfg.mode; s.lastRefreshDay = null; }
    const head = await reads.head();
    const readAt = { block: head, time: await reads.blockTime(head) };
    // `readAt` goes to the validation pass, which works at this block, the one the link scan covers.
    const out = { planned: [], sent: [], skipped: [], blocked: [], readAt };

    const linkedNow = new Set();
    // As the oracle's runLinkScan does: a link log naming a didHash that had not bonded by its block
    // costs no read, so anyone setting `sigvara` on many ERC-8004 agents cannot slow the scan. And the scan
    // reads no further than the registry scan did, so an agent that bonded after that block is never
    // taken for one that had not. Until the registry scan reaches the run's block, the run
    // posts nothing, as for a link scan that has not.
    const registered = registry ? await registry.scan() : { known: null, reach: head };
    try {
      // No further than the block this run reads at, so every link it uses was checked against
      // the same chain the run reads.
      const found = await scanner.scan({
        known: registered.known, upTo: Math.min(head, registered.reach), onClaim: (claim) => linkedNow.add(claim.didHash),
      });
      if (found) log(`[publisher] ${found} link(s) made on chain found`);
    } catch (err) {
      log(`[publisher] link scan failed: ${err.message}`);
    }
    // For the validation pass (validation.js), to which a link just found is a reason to read too.
    out.linked = [...linkedNow];

    // An agent's first link is a reason to read it now, not at the next daily refresh, which could
    // be most of a day away. Only an agent that has been scored has anything to post. A link that
    // moves is left to the refresh, so re-linking to fresh 8004 agents all day cannot make the
    // publisher pay for a revoke and a post each time. Saved at once: the scan has already moved
    // past these links, and will not hand them over again.
    const postedByNow = cfg.mode === 'shadow' ? s.shadowPostedBy : s.postedBy;
    for (const didHash of linkedNow) {
      if (s.tracked.includes(didHash) && postedByNow[didHash] === undefined) {
        s.pending[didHash] ??= { kind: 'linked', txHash: null, block: null, evidenceRoot: null };
      }
    }
    if (linkedNow.size) persistAs(s);
    try {
      await foldEvents(s, head);
    } finally {
      // Saved before anything else is read, and when a window fails too. Otherwise a read failing
      // later in the run, or a rate limit partway through a catch-up, would send every run back
      // over the same windows, and a long enough backlog would never be read.
      persistAs(s);
    }

    // Once per UTC day, every agent ever scored is read again: a rise is released over days, and
    // no event says so.
    const today = policy.utcDay(readAt.time);
    if (s.lastRefreshDay !== today) {
      for (const didHash of s.tracked) s.pending[didHash] ??= { kind: 'refresh', txHash: null, block: null, evidenceRoot: null };
      s.lastRefreshDay = today;
    }

    // In live mode, nothing is sent until every gate passes. In shadow mode the gates are reported,
    // so it is plain what would stop a switch to live.
    const gates = policy.liveGateProblems({
      publisher: cfg.publisher,
      agentWallet: await reads.agentWallet(cfg.sigvaraAgentId),
      signerAddress: cfg.mode === 'live' ? await signer.address() : cfg.publisher,
      balance: await reads.balance(),
      minBalance: cfg.minBalance,
      pendingTxs: cfg.mode === 'live' ? await reads.pendingTxs() : 0,
    });
    if (gates.length) {
      out.blocked = gates;
      log(`[publisher] ${cfg.mode === 'live' ? 'posting blocked' : 'live mode would be blocked'}: ${gates.join('; ')}`);
    }
    const run = cfg.mode === 'shadow' ? RUN.SHADOW : gates.length ? RUN.BLOCKED : RUN.LIVE;
    out.run = run;
    // In shadow mode, what live mode would have posted is kept apart from what was really posted,
    // so the shadow log follows the same daily limit and unchanged rule live mode would. A live run
    // that is blocked reads the real records and writes none, so it loses no pending update.
    const sending = run === RUN.LIVE;
    const simulating = run === RUN.SHADOW;
    const recording = run !== RUN.BLOCKED;
    const posted = simulating ? s.shadowPosted : s.posted;
    const postedBy = simulating ? s.shadowPostedBy : s.postedBy;
    // The UTC day each Sigvara agent was last posted, wherever it went. `posted` keeps the day by 8004 agent, and a
    // link moved to a fresh 8004 agent has none there, so the daily limit is checked against both.
    const postDay = simulating ? s.shadowPostDay : s.postDay;

    // Every link up to the read block must be known, or an agent could be posted to the wrong id.
    if (!scanner.covers(head)) {
      log(`[publisher] the link scan has not reached block ${head}; nothing is posted this run`);
      persistAs(s);
      return out;
    }

    // Records that what is live on an 8004 agent, or may be by now, is this agent's score, so a later
    // unlink or slash knows where to clean up. The day stays as it was: only a post this run saw
    // confirmed starts a new day's limit.
    const claim = (agentId, didHash, value) => {
      postedBy[didHash] = agentId;
      if (posted[agentId]?.didHash !== didHash) posted[agentId] = { didHash, day: posted[agentId]?.day, value, block: head };
    };

    let txs = 0;
    const sendFailed = (err) => Object.assign(err, { sendFailed: true });
    // The registry refusing this one 8004 agent: the estimate reverted with a reason. EIP-8004 refuses feedback from an
    // address the agent's owner approved, and an owner can approve the publisher without asking it. Unlike a balance,
    // fee, signer or node failure, the next agent's send would not fail the same way, so it does not stop the run.
    // A revert with no data ("missing revert data") is how Arc's node shows a rate limit, so it is not one of these.
    const refusedForThisAgent = (err) => err?.code === 'CALL_EXCEPTION' && /^0x[0-9a-f]{8}/i.test(String(err.data ?? ''));
    // Sends one agent's revokes and post, or, when not sending, records them. Every transaction
    // counts against the per-run cap and is preceded by a balance check. Returns false when the
    // cap would be passed, and nothing is sent for that agent.
    async function apply(agentId, plan, entry, postArgs) {
      if (!sending) {
        const what = { ...entry, revokes: plan.revoke.length, post: plan.post };
        out.planned.push(what);
        s.shadow = [...s.shadow, { ...what, at: readAt.time }].slice(-50);
        log(`[publisher] ${cfg.mode === 'live' ? 'would send (blocked)' : 'shadow'}: agent ${agentId}` +
          `${plan.post ? ` ← ${entry.value}` : ''}${plan.revoke.length ? `, revoking ${plan.revoke.length}` : ''}` +
          ` (${entry.didHash.slice(0, 10)}…, ${entry.reason})`);
        return true;
      }
      if (txs + plan.revoke.length + (plan.post ? 1 : 0) > cfg.maxTxsPerRun) return false;
      const send = async (kind, args) => {
        if (await reads.balance() < cfg.minBalance) throw sendFailed(new Error('the publisher\'s balance fell below the floor'));
        txs += 1;
        try {
          return await signer.send(kind, agentId, args);
        } catch (err) {
          // Refused at the estimate, so nothing was sent, and it takes nothing from the run's cap.
          if (refusedForThisAgent(err)) { txs -= 1; throw err; }
          throw sendFailed(err);
        }
      };
      for (const index of plan.revoke) {
        const tx = await send('revoke', [agentId, index]);
        log(`[publisher] revoked #${index} on agent ${agentId} tx=${tx}`);
      }
      if (plan.post) {
        // Before the send: one that times out can still land, and the agent may unlink before the next run.
        claim(agentId, entry.didHash, entry.value);
        const tx = await send('post', postArgs);
        log(`[publisher] posted ${entry.value} to agent ${agentId} tx=${tx}`);
        out.sent.push({ ...entry, tx });
      }
      return true;
    }

    const fileFor = (agentId, didHash, spendable, earned, why) => policy.encodeFeedback(policy.feedbackFile({
      chainId: cfg.chainId, identityRegistry: cfg.identityRegistry, agentId, publisher: cfg.publisher,
      readAt, spendable, earned, didHash, reputation: cfg.reputation, event: why.kind === 'updated' || why.kind === 'zeroed' ? why : null,
    }));
    const postArgsFor = (agentId, value, file) => [agentId, value, 0, policy.TAG1, policy.TAG2, '', file.uri, file.hash];

    const order = Object.entries(s.pending).sort(([, a], [, b]) => (a.block ?? Infinity) - (b.block ?? Infinity));
    for (const [didHash, why] of order) {
      // One rule for letting go of an agent: only a run that records. A blocked run keeps the entry,
      // or an unlinked agent's cleanup, or a slashed one's zero, would be lost with it.
      const done = () => { if (recording) delete s.pending[didHash]; };
      const skip = (reason) => { out.skipped.push({ didHash, reason }); done(); };
      try {
        const zeroed = why.kind === 'zeroed';
        const { operator } = await chain.getAgentInfo(didHash, head);
        const registered = !ZERO.test(String(operator));
        const linked = registered ? await scanner.claimedAgentAt(didHash, operator, head) : undefined;
        const agentId = linked === undefined ? undefined : policy.agentKey(linked);

        // The link moved or ended since the last post. The old 8004 agent must not keep this
        // agent's score: it is revoked there, or, after a slash, set to 0 there whatever the link
        // says now, so clearing the key cannot keep a slashed score showing. Only while the last
        // score posted there is still this agent's: once the 8004 agent names another Sigvara agent
        // and has been posted to for it, what is live there is that agent's, and is left alone.
        const prev = postedBy[didHash];
        if (prev !== undefined && prev !== agentId) {
          if (posted[prev]?.didHash === didHash) {
            const earned = zeroed ? Number(await reads.earned(didHash, head)) : 0;
            const plan = policy.planUpdate(zeroed ? 0 : null, await reads.liveFeedback(prev, cfg.publisher));
            const entry = { didHash, agentId: prev, value: zeroed ? 0 : null, earned, block: head, reason: `${why.kind}, no longer linked` };
            if (plan.revoke.length || plan.post) {
              if (!(await apply(prev, plan, entry, postArgsFor(prev, 0, fileFor(prev, didHash, 0, earned, why))))) break;
            }
            if (recording && plan.post) {
              posted[prev] = { didHash, day: today, value: 0, block: head };
              postDay[didHash] = today;
            }
          }
          if (recording) delete postedBy[didHash];
        }

        if (!registered) { skip('not registered'); continue; }
        if (agentId === undefined) { skip('not linked on chain'); continue; }
        if (agentId === sigvaraAgent) { skip("Sigvara's own registration"); continue; }
        if (allowed && !allowed.has(agentId)) { skip('not on PUBLISH_ALLOW_AGENT_IDS'); continue; }
        // Once a day for the 8004 agent and once a day for this Sigvara agent: a link moved with a score update takes the
        // score down from the old 8004 agent above at once, but does not buy a second post the same day.
        if (!policy.mayPostNow(posted[agentId]?.day, readAt.time, zeroed)
          || !policy.mayPostNow(postDay[didHash], readAt.time, zeroed)) continue; // tomorrow

        const spendable = Number(await reads.spendable(didHash, head));
        const earned = Number(await reads.earned(didHash, head));
        let live = await reads.liveFeedback(agentId, cfg.publisher);
        if (simulating && live.length === 0 && posted[agentId]?.value !== undefined) {
          live = [{ index: null, value: posted[agentId].value, valueDecimals: 0 }];
        }
        const plan = policy.planUpdate(spendable, live);
        if (!plan.post && !plan.revoke.length) {
          // It is there, though this state does not say so: a post that timed out and landed later, or a
          // state file that was lost. A simulated run has claimed it already, or has nothing to claim.
          if (sending) claim(agentId, didHash, spendable);
          skip(`unchanged at ${spendable}`);
          continue;
        }

        const entry = { didHash, agentId, value: spendable, earned, block: head, reason: why.kind };
        if (!(await apply(agentId, plan, entry, postArgsFor(agentId, spendable, fileFor(agentId, didHash, spendable, earned, why))))) break;
        if (recording && plan.post) {
          posted[agentId] = { didHash, day: today, value: spendable, block: head };
          postedBy[didHash] = agentId;
          postDay[didHash] = today;
        }
        done();
      } catch (err) {
        // Left pending, and tried again next run. A failed send stops the run: the next agent's
        // would most likely fail the same way, after its revoke had already gone out. A refusal
        // for this agent alone (refusedForThisAgent) goes on to the next.
        log(`[publisher] ${didHash.slice(0, 10)}… not published this run: ${err.message}`);
        if (err.sendFailed) break;
      }
    }
    // What the run sent, which the validation pass's answers count against the same cap.
    out.txs = txs;
    persistAs(s);
    return out;
  }

  function persistAs(s) {
    state.set(s);
    state.persist();
  }

  return { runOnce };
}

// ---- the real reads, signer and state ---------------------------------------

/**
 * A remote signer speaking Ethereum JSON-RPC (eth_accounts, eth_signTransaction), such as
 * Web3Signer in front of a KMS or HSM, on another host. The key never reaches this process. Each
 * signed transaction is decoded and checked against what was asked before it is broadcast.
 *
 * The receipt is polled for, as the keeper does, rather than waited on with waitForTransaction,
 * which counts a confirmation only once it has seen a new block, so a post that had landed could
 * be reported as not confirmed. A failure after broadcast names the transaction: it may still land.
 *
 * `encode(kind, args)`, when given, makes the calldata in place of giveFeedback and revokeFeedback:
 * the validation pass's answers and retires, sent to SigvaraValidator (validation.encodeCall).
 */
function remoteSigner({ url, secret, publisher, provider, chainId, to, maxFeeWei, maxGas, waitMs = 120_000, pollMs = 2000, encode = null }) {
  const iface = new ethers.Interface(FEEDBACK_ABI);
  // From a random start: the feedback and validation passes each have a client, and the signer
  // refuses a second request with the same body in the same second as a replay (signer-auth.js).
  let id = crypto.randomInt(0, 2 ** 31);
  async function rpc(method, params) {
    // Signed with the secret both hosts hold (signer-auth.js), so the signer can tell this request
    // from one changed or replayed on the way.
    const body = JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params });
    const res = await fetch(url, {
      method: 'POST', redirect: 'error', body, signal: AbortSignal.timeout(15_000),
      headers: { 'content-type': 'application/json', [signerAuth.HEADER]: signerAuth.authHeader(secret, body) },
    });
    if (res.status !== 200) throw new Error(`signer ${method}: HTTP ${res.status}`);
    const reply = await res.json();
    if (reply.error) throw new Error(`signer ${method}: ${reply.error.message || JSON.stringify(reply.error)}`);
    return reply.result;
  }
  return {
    async address() {
      try {
        const accounts = (await rpc('eth_accounts', [])).map((a) => a.toLowerCase());
        return accounts.includes(publisher.toLowerCase()) ? publisher : (accounts[0] ?? null);
      } catch { return null; }
    },
    async send(kind, _agentId, args) {
      const data = encode ? encode(kind, args) : kind === 'revoke'
        ? iface.encodeFunctionData('revokeFeedback', args)
        : iface.encodeFunctionData('giveFeedback', args);
      const fee = await provider.getFeeData();
      const maxFeePerGas = fee.maxFeePerGas ?? fee.gasPrice;
      if (maxFeePerGas > maxFeeWei) throw new Error(`fee ${ethers.formatUnits(maxFeePerGas, 'gwei')} gwei is above PUBLISH_MAX_FEE_GWEI`);
      const tip = fee.maxPriorityFeePerGas ?? maxFeePerGas;
      const maxPriorityFeePerGas = tip < maxFeePerGas ? tip : maxFeePerGas;
      const gasLimit = (await provider.estimateGas({ from: publisher, to, data })) * 12n / 10n;
      if (gasLimit > maxGas) throw new Error(`gas ${gasLimit} is above PUBLISH_MAX_GAS ${maxGas}`);
      const nonce = await provider.getTransactionCount(publisher, 'pending');
      // The transaction this process will broadcast, and nothing else: an EIP-1559 call to the
      // registry with no value, at these fees, this gas and this nonce. A signer that returns any
      // other (more value or gas, higher fees, another type, an EIP-7702 delegation) is refused.
      const expected = ethers.Transaction.from({
        type: 2, to, data, nonce, gasLimit, chainId: BigInt(chainId), value: 0n, maxFeePerGas, maxPriorityFeePerGas,
      });
      const hex = (n) => ethers.toQuantity(n);
      const ask = {
        from: publisher, to, data, nonce: hex(nonce), gas: hex(gasLimit), chainId: hex(chainId), value: '0x0', type: '0x2',
        maxFeePerGas: hex(maxFeePerGas), maxPriorityFeePerGas: hex(maxPriorityFeePerGas),
      };
      const raw = await rpc('eth_signTransaction', [ask]);
      const signed = ethers.Transaction.from(typeof raw === 'string' ? raw : raw.raw);
      if (signed.unsignedHash !== expected.unsignedHash || signed.from?.toLowerCase() !== publisher.toLowerCase()) {
        throw new Error('the signer returned a transaction other than the one asked for; not sent');
      }
      const sent = await provider.broadcastTransaction(signed.serialized);
      const giveUpAt = Date.now() + waitMs;
      for (;;) {
        // A receipt read that fails says nothing about the transaction, so it counts as not yet.
        const receipt = await provider.getTransactionReceipt(sent.hash).catch(() => null);
        if (receipt) {
          if (receipt.status !== 1) throw new Error(`${kind} ${sent.hash} reverted`);
          return sent.hash;
        }
        if (Date.now() >= giveUpAt) throw new Error(`${kind} ${sent.hash} was sent, with no receipt after ${Math.round(waitMs / 1000)} seconds. Check it before assuming it failed`);
        await new Promise((resolve) => setTimeout(resolve, pollMs));
      }
    },
  };
}

/** A JSON state file, written whole to a temporary name and renamed over the old one. */
function fileState(file) {
  let current = null;
  try { current = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (err) { if (err.code !== 'ENOENT') throw err; }
  return {
    get: () => current,
    set: (s) => { current = s; },
    persist: () => {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      const fd = fs.openSync(`${file}.tmp`, 'w');
      try {
        // In a loop, as store.js writeAll does: fs.writeSync may write less than it is given.
        const bytes = Buffer.from(JSON.stringify(current), 'utf8');
        for (let done = 0; done < bytes.length;) done += fs.writeSync(fd, bytes, done, bytes.length - done);
        // Flushed before the rename, so a crash leaves the old file or the new one, never an empty one.
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(`${file}.tmp`, file);
    },
  };
}

function readConfig(env = process.env) {
  const need = (name) => {
    const v = String(env[name] ?? '').trim();
    if (!v) throw new Error(`${name} is required`);
    return v;
  };
  const address = (name) => {
    const v = need(name);
    if (!ethers.isAddress(v)) throw new Error(`${name} is not an address`);
    return ethers.getAddress(v);
  };
  const hexSecret = (v) => {
    if (!/^[0-9a-f]{64,}$/i.test(v)) throw new Error('PUBLISH_SIGNER_SECRET must be at least 32 bytes of hex');
    return v;
  };
  const mode = String(env.PUBLISH_MODE || 'shadow').trim();
  if (!['shadow', 'live'].includes(mode)) throw new Error(`PUBLISH_MODE is "${mode}"; it is shadow or live`);
  const ids = (name) => String(env[name] ?? '').split(',').map((x) => x.trim()).filter(Boolean);
  const allow = ids('PUBLISH_ALLOW_AGENT_IDS');
  // Validation answers (validation.js, ADR 0014): off unless SIGVARA_VALIDATOR_ADDRESS is set, and in
  // a mode of their own, shadow by default, whatever PUBLISH_MODE is.
  const validator = String(env.SIGVARA_VALIDATOR_ADDRESS ?? '').trim() ? address('SIGVARA_VALIDATOR_ADDRESS') : null;
  const validateMode = String(env.VALIDATE_MODE || 'shadow').trim();
  if (!['shadow', 'live'].includes(validateMode)) throw new Error(`VALIDATE_MODE is "${validateMode}"; it is shadow or live`);
  const validateAllow = ids('VALIDATE_ALLOW_AGENT_IDS');
  // Either pass sending needs the publisher's address, the signer and its caps.
  const sends = mode === 'live' || (validator !== null && validateMode === 'live');
  return {
    mode,
    rpcUrl: need('RPC_URL'),
    externalRpc: String(env.EXTERNAL_RPC || '').trim() || need('RPC_URL'),
    identityAddress: address('IDENTITY_ADDRESS'),
    reputation: address('REPUTATION_ADDRESS'),
    identityRegistry: address('EXTERNAL_IDENTITY_ADDRESS'),
    feedbackRegistry: address('EXTERNAL_REPUTATION_ADDRESS'),
    linkFromBlock: Number(need('EXTERNAL_LINK_FROM_BLOCK')),
    // Where the registry scan starts, as for the oracle operators: SigvaraIdentity's deployment block.
    registryFromBlock: Number(need('FROM_BLOCK')),
    fromBlock: Number(need('PUBLISH_FROM_BLOCK')),
    sigvaraAgentId: need('SIGVARA_ERC8004_AGENT_ID'),
    // Shadow mode can run before the publisher key exists; its feedback files then name the zero
    // address as the client, and it reads no earlier feedback.
    publisher: sends || String(env.PUBLISHER_ADDRESS ?? '').trim() ? address('PUBLISHER_ADDRESS') : ethers.ZeroAddress,
    chunkSize: Number(env.LOG_CHUNK_SIZE || 2000),
    pollSeconds: Number(env.POLL_SECONDS || 300),
    statePath: String(env.PUBLISH_STATE_PATH || '/data/publisher-state.json'),
    maxTxsPerRun: Number(env.PUBLISH_MAX_TXS_PER_RUN || 20),
    allowAgentIds: allow.length ? new Set(allow) : null,
    minBalance: ethers.parseEther(String(env.PUBLISH_MIN_BALANCE || '0.5')),
    // Live mode only, for either pass.
    signerUrl: sends ? need('PUBLISH_SIGNER_URL') : '',
    // The HMAC secret shared with the signer, as hex (signer-auth.js).
    signerSecret: sends ? hexSecret(need('PUBLISH_SIGNER_SECRET')) : '',
    maxFeeWei: sends ? ethers.parseUnits(need('PUBLISH_MAX_FEE_GWEI'), 'gwei') : 0n,
    maxGas: BigInt(env.PUBLISH_MAX_GAS || 400_000),
    validator,
    validateMode,
    // The block SigvaraValidator was deployed in: no request can name it before then.
    validateFromBlock: validator ? Number(need('VALIDATE_FROM_BLOCK')) : null,
    validateAllowAgentIds: validateAllow.length ? new Set(validateAllow) : null,
    // Where runAlerts reports, as for the watcher and the slash keepers. Unset, alerts are only logged.
    webhookUrl: String(env.WEBHOOK_URL ?? '').trim(),
    webhookChatId: String(env.WEBHOOK_CHAT_ID ?? '').trim(),
  };
}

/**
 * One state file, four writers: the registry scan's and the link scan's checkpoints, the feedback
 * cycle's state and the validation pass's. Each reads and writes only its own part, or one saving the
 * copy it read at the start of a run would undo another's. The feedback cycle's part is the rest of
 * the file, as it was before the others had parts of their own.
 */
function stateSlots(store) {
  const own = ['registryScanState', 'linkScanState', 'validationState'];
  const slot = (key) => ({
    get: () => store.get()?.[key] ?? null,
    set: (value) => store.set({ ...(store.get() ?? {}), [key]: value }),
    persist: store.persist,
  });
  return {
    registryScan: slot('registryScanState'),
    linkScan: slot('linkScanState'),
    validation: slot('validationState'),
    feedback: {
      get: () => {
        const rest = { ...(store.get() ?? {}) };
        for (const key of own) delete rest[key];
        return Object.keys(rest).length ? rest : null;
      },
      set: (s) => store.set({ ...s, ...Object.fromEntries(own.map((key) => [key, store.get()?.[key] ?? null])) }),
      persist: store.persist,
    },
  };
}

/** One line for the log about a run of either pass. */
function summary(r) {
  const why = {};
  for (const s of r.skipped) why[s.reason] = (why[s.reason] ?? 0) + 1;
  const reasons = Object.entries(why).map(([reason, n]) => `${reason}: ${n}`).join(', ');
  return `${r.planned.length} planned, ${r.sent.length} sent, ${r.skipped.length} skipped${reasons ? ` (${reasons})` : ''}`;
}

/**
 * One cycle: the feedback pass, then the validation pass, after it and never during it (one key, one
 * nonce at a time), at the block the feedback pass read at, whose links its scan covers, and with
 * what is left of the cycle's transaction cap. A failure in one pass is logged, and the other still
 * runs: without the feedback run's block, the validation pass reads its own, and answers nothing
 * until the scan has covered it. `problems` says what went wrong, for runAlerts: a pass that
 * failed, or a live one that a gate blocked.
 */
async function cycle({ publisher, validation = null, maxTxsPerRun, log = console.log, warn = console.error }) {
  const problems = [];
  let fed = null;
  try {
    fed = await publisher.runOnce();
    log(`[publisher] run: ${summary(fed)}`);
    if (fed.run === RUN.BLOCKED) problems.push(`posting blocked: ${fed.blocked.join('; ')}`);
  } catch (err) {
    warn(`[publisher] run failed: ${err.message}`);
    problems.push(`feedback run failed: ${wordsOf(err)}`);
  }
  let answered = null;
  if (validation) {
    try {
      answered = await validation.runOnce({
        linked: fed?.linked ?? [], readAt: fed?.readAt ?? null, maxTxs: Math.max(0, maxTxsPerRun - (fed?.txs ?? 0)),
      });
      log(`[validation] run: ${summary(answered)}`);
      if (answered.run === RUN.BLOCKED) problems.push(`answering blocked: ${answered.blocked.join('; ')}`);
    } catch (err) {
      warn(`[validation] run failed: ${err.message}`);
      problems.push(`validation run failed: ${wordsOf(err)}`);
    }
  }
  return { fed, answered, problems };
}

/**
 * Tells a person when the publisher keeps failing, as the slash keepers do: once FAILED_RUNS_ALERT
 * cycles in a row have had a problem (cycle's `problems`), again each day that goes on, and once
 * when a cycle gets through. Returns a function to call with each cycle's problems.
 */
function runAlerts({ notify, now = Date.now }) {
  let health = { failures: 0, alerted: false };
  return async (problems) => {
    const next = trackPollOutcome(health, problems.length === 0, FAILED_RUNS_ALERT, { nowMs: now(), everyMs: ALERT_AGAIN_MS });
    health = next.state;
    if (next.action === 'alert') {
      await notify('alert', `The ERC-8004 publisher has failed ${health.failures} runs in a row`, problems);
    } else if (next.action === 'recovered') {
      await notify('ok', 'The ERC-8004 publisher is running again', ['A run finished after the failures reported earlier.']);
    }
  };
}

/**
 * Sends an alert to WEBHOOK_URL, the channel the watcher and the slash keepers use (watcher-policy.js
 * webhookPayload), and logs it either way. An ethers error's words can hold a whole RPC URL, and a
 * provider's URL can carry its key: the webhook is somebody else's channel, so every URL is taken out.
 */
function webhookNotifier(cfg, post = fetch) {
  const said = (words) => redact(words, [cfg.rpcUrl, cfg.externalRpc, cfg.signerUrl, cfg.webhookUrl]).slice(0, 300);
  return async (level, title, lines) => {
    const clean = lines.map(said);
    const text = [`[publisher] ${level.toUpperCase()}: ${title}`, ...clean.map((l) => `  ${l}`)].join('\n');
    (level === 'ok' ? console.log : console.error)(text);
    if (!cfg.webhookUrl) return;
    try {
      const payload = webhookPayload(cfg.webhookUrl, { level, title, lines: clean, at: new Date().toISOString(), checker: 'ERC-8004 publisher' }, cfg.webhookChatId);
      const res = await post(cfg.webhookUrl, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(payload),
        signal: AbortSignal.timeout(20_000), redirect: 'error',
      });
      if (!res.ok) console.error(`[publisher] webhook rejected the alert: ${res.status}`);
    } catch (err) {
      console.error(`[publisher] webhook delivery failed: ${said(wordsOf(err))}`);
    }
  };
}

async function main() {
  let cfg;
  try { cfg = readConfig(); } catch (err) {
    console.error(`[publisher] ${err.message}`);
    process.exit(1);
  }
  const chain = require('./chain');
  const external = require('./external');
  const provider = rpcProvider(cfg.rpcUrl);
  // The chain module's reads, with no key: the provider stands in for its wallet. Its registry scan
  // starts where the oracle operators' does.
  chain.init({
    rpcUrl: cfg.rpcUrl, identityAddress: cfg.identityAddress, reputationAddress: cfg.reputation,
    fromBlock: cfg.registryFromBlock, logChunkSize: cfg.chunkSize,
  }, { provider, wallet: provider });
  external.init({ externalRpc: cfg.externalRpc, externalIdentity: cfg.identityRegistry, externalReputation: cfg.feedbackRegistry });
  const chainId = Number((await provider.getNetwork()).chainId);
  const externalChainId = await external.refreshChainId();
  if (externalChainId !== chainId) {
    console.error(`[publisher] the ERC-8004 registry reads as chain ${externalChainId}, not ${chainId}; links are read only from a registry on the scored chain`);
    process.exit(1);
  }

  const store = fileState(cfg.statePath);
  const slots = stateSlots(store);
  const scanner = createLinkScanner({
    chain, external, fromBlock: cfg.linkFromBlock, chunkSize: cfg.chunkSize,
    getState: slots.linkScan.get, setState: slots.linkScan.set, persist: store.persist,
  });
  // The agents that have bonded with Sigvara, each from its first bond, read by the oracle's own
  // registry scan (chain.js) and kept in this file. Its windows are kept as it reads them, so a
  // catch-up cut short goes on next run.
  chain.restoreScanState(slots.registryScan.get());
  const registry = {
    scan: async () => {
      try {
        await chain.getRegisteredAgents();
      } catch (err) {
        console.error(`[publisher] registry scan failed: ${err.message}; links are read as far as it got`);
      }
      const scanned = chain.getScanState();
      slots.registryScan.set(scanned);
      store.persist();
      // A link counts from the agent's first bond, as on the oracle operators (link-scan.js).
      return { known: chain.bondedBy, reach: scanned.lastScannedBlock ?? cfg.registryFromBlock - 1 };
    },
  };
  const scores = new ethers.Contract(cfg.reputation, SCORE_ABI, provider);
  const feedback = new ethers.Contract(cfg.feedbackRegistry, FEEDBACK_ABI, provider);
  const wallets = new ethers.Contract(cfg.identityRegistry, WALLET_ABI, provider);
  const at = (block) => ({ blockTag: block });
  const topics = [['ReputationUpdated', 'ReputationZeroed'].map((name) => scores.interface.getEvent(name).topicHash)];
  const reads = {
    head: () => chain.readWithBackoff('head', () => provider.getBlockNumber()),
    blockTime: async (block) => Number((await chain.readWithBackoff('block', () => provider.getBlock(block))).timestamp),
    reputationEvents: async (from, to) => {
      const logs = await chain.readWithBackoff('reputation logs', () => provider.getLogs({ address: cfg.reputation, topics, fromBlock: from, toBlock: to }));
      return logs.map((l) => {
        const parsed = scores.interface.parseLog(l);
        return {
          kind: parsed.name === 'ReputationZeroed' ? 'zeroed' : 'updated',
          didHash: parsed.args.didHash.toLowerCase(), block: l.blockNumber, logIndex: l.index, txHash: l.transactionHash,
          evidenceRoot: parsed.name === 'ReputationUpdated' ? parsed.args.evidenceRoot : null,
        };
      });
    },
    spendable: (didHash, block) => chain.readWithBackoff('getTotalScore', () => scores.getTotalScore(didHash, at(block))),
    earned: (didHash, block) => chain.readWithBackoff('getEarnedScore', () => scores.getEarnedScore(didHash, at(block))),
    agentWallet: async (agentId) => {
      try { return await chain.readWithBackoff('getAgentWallet', () => wallets.getAgentWallet(agentId)); } catch { return null; }
    },
    // The publisher's live sigvara/score feedback among the last LOOKBACK it gave the agent, newest
    // first. Every update reads these first and revokes all but one, so none older can be live.
    liveFeedback: async (agentId, client) => {
      const last = Number(await chain.readWithBackoff('getLastIndex', () => feedback.getLastIndex(agentId, client)));
      const live = [];
      for (let i = last; i >= 1 && i > last - policy.LOOKBACK; i--) {
        const f = await chain.readWithBackoff('readFeedback', () => feedback.readFeedback(agentId, client, i));
        if (!f.isRevoked && f.tag1 === policy.TAG1 && f.tag2 === policy.TAG2) live.push({ index: i, value: f.value, valueDecimals: f.valueDecimals });
      }
      return live;
    },
    balance: () => chain.readWithBackoff('balance', () => provider.getBalance(cfg.publisher)),
    pendingTxs: async () => {
      const [pending, latest] = await Promise.all([
        chain.readWithBackoff('nonce', () => provider.getTransactionCount(cfg.publisher, 'pending')),
        chain.readWithBackoff('nonce', () => provider.getTransactionCount(cfg.publisher, 'latest')),
      ]);
      return pending - latest;
    },
  };
  const signer = cfg.mode === 'live'
    ? remoteSigner({ url: cfg.signerUrl, secret: cfg.signerSecret, publisher: cfg.publisher, provider, chainId, to: cfg.feedbackRegistry, maxFeeWei: cfg.maxFeeWei, maxGas: cfg.maxGas })
    : null;

  const publisher = createPublisher({ cfg: { ...cfg, chainId }, chain, scanner, reads, signer, state: slots.feedback, registry });
  console.log(`[publisher] ${cfg.mode} mode, as ${cfg.publisher}, every ${cfg.pollSeconds}s, Sigvara's ERC-8004 agent ${cfg.sigvaraAgentId}, alerts ${cfg.webhookUrl ? 'to the webhook' : 'in this log only (no WEBHOOK_URL)'}`);

  // Validation answers (ADR 0014), when a validator is configured: the same process, key and scanner.
  // Set up at the first cycle that can read the validator's wiring. One wired to other contracts than
  // these settings stays off, and feedback goes on without it.
  let validation = null;
  let validationOff = !cfg.validator;
  const validationNow = async () => {
    if (validation || validationOff) return validation;
    let wiring;
    try {
      wiring = await validationPass.readWiring(provider, cfg.validator);
    } catch (err) {
      console.error(`[validation] could not read SigvaraValidator ${cfg.validator}: ${err.message}; trying again next cycle`);
      return null;
    }
    const problems = validationPass.wiringProblems(wiring, { identityRegistry: cfg.identityRegistry, identity: cfg.identityAddress, reputation: cfg.reputation });
    if (problems.length) {
      console.error(`[validation] off: ${problems.join('; ')}`);
      validationOff = true;
      return null;
    }
    validation = validationPass.createValidationPass({
      cfg: {
        mode: cfg.validateMode, chainId, identityRegistry: cfg.identityRegistry, reputation: cfg.reputation, validator: cfg.validator,
        publisher: cfg.publisher, sigvaraAgentId: cfg.sigvaraAgentId, fromBlock: cfg.validateFromBlock, chunkSize: cfg.chunkSize,
        maxTxsPerRun: cfg.maxTxsPerRun, allowAgentIds: cfg.validateAllowAgentIds, minBalance: cfg.minBalance,
      },
      chain,
      scanner,
      reads: validationPass.chainReads({ provider, chain, validator: cfg.validator, validationRegistry: wiring.validationRegistry, base: reads }),
      signer: cfg.validateMode === 'live'
        ? remoteSigner({
          url: cfg.signerUrl, secret: cfg.signerSecret, publisher: cfg.publisher, provider, chainId, to: cfg.validator,
          maxFeeWei: cfg.maxFeeWei, maxGas: cfg.maxGas, encode: validationPass.encodeCall,
        })
        : null,
      state: slots.validation,
    });
    console.log(`[validation] ${cfg.validateMode} mode, through SigvaraValidator ${cfg.validator}, requests from block ${cfg.validateFromBlock}`);
    return validation;
  };

  const alerts = runAlerts({ notify: webhookNotifier(cfg) });
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const { problems } = await cycle({ publisher, validation: await validationNow(), maxTxsPerRun: cfg.maxTxsPerRun });
      await alerts(problems);
    } finally {
      running = false;
    }
  };
  await tick();
  setInterval(tick, cfg.pollSeconds * 1000);
}

if (require.main === module) main();

module.exports = { createPublisher, remoteSigner, readConfig, fileState, stateSlots, cycle, runAlerts, webhookNotifier };
