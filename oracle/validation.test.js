'use strict';

// The publisher's validation pass (validation.js), against an in-memory chain, link scanner and
// registry, and a SigvaraValidator that refuses what the contract refuses (src/SigvaraValidator.sol),
// so a test also shows the pass never sends an answer or retire the contract would revert. The chain
// keeps blocks: a send lands in the block after the one a run reads at, and a read sees only what had
// landed by the block it names, as on Arc.

const { test } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const { createValidationPass, encodeCall, VALIDATOR_ABI } = require('./validation');
const { createLinkScanner } = require('./link-scan');
const { createPublisher, cycle } = require('./publisher');

const DAY = 86_400;
const T0 = 20_000 * DAY + 3_600; // an hour into a UTC day
const PUBLISHER = '0x5157000000000000000000000000000000000001';
const VALIDATOR = '0x5157000000000000000000000000000000000002';
const OPERATOR = '0x00000000000000000000000000000000000000a0';
const SOMEONE = '0x00000000000000000000000000000000000000b0';
const ZERO = '0x0000000000000000000000000000000000000000';
const NONE = `0x${'0'.repeat(64)}`;
const SIGVARA_AGENT = '897764';
const SLASHED = 2;
const IDENTITY_REGISTRY = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const REPUTATION = '0x6603C96275e85F724Cdf74666b399365e4cA29ed';
const ERRORS = new ethers.Interface(VALIDATOR_ABI);
const did = (n) => `0x${n.toString(16).padStart(64, '0')}`;
const req = (n) => `0x${'ab'.repeat(31)}${n.toString(16).padStart(2, '0')}`;

const validationCfg = (o = {}) => ({
  mode: 'shadow', chainId: 5042002, identityRegistry: IDENTITY_REGISTRY, reputation: REPUTATION, validator: VALIDATOR,
  publisher: PUBLISHER, sigvaraAgentId: SIGVARA_AGENT, fromBlock: 100, chunkSize: 1000, maxTxsPerRun: 20, allowAgentIds: null,
  minBalance: 10n ** 17n, ...o,
});
const memoryState = () => {
  let stored = null;
  return { get: () => stored, set: (s) => { stored = s; }, persist: () => {}, peek: () => stored, drop: () => { stored = null; } };
};

/**
 * A world with one Sigvara agent did(1), scored 47 (earned 52), linked on chain to 8004 agent 7,
 * which opened request req(1) naming the validator at block 110. Change `w` between runs.
 */
function setup({ mode = 'shadow', cfg = {}, ...o } = {}) {
  const w = {
    head: 120,
    time: T0,
    events: [],
    requests: [{ agentId: '7', requestHash: req(1), block: 110, logIndex: 0 }],
    operators: { [did(1)]: OPERATOR },
    status: {},
    agents: { 7: { names: did(1), owner: OPERATOR } }, // each 8004 agent's `sigvara` value and owner
    claims: { [did(1)]: ['7'] }, // the link scanner's kept claims, newest first
    spendable: { [did(1)]: 47 },
    earned: { [did(1)]: 52 },
    owner: PUBLISHER,
    agentWallet: PUBLISHER,
    balance: 10n ** 18n,
    pendingTxs: 0,
    covers: true,
    blind: false, // the contract does not see links the oracle's reads see
    maxLogsPerRead: Infinity, // more request logs than this in one read, and the node refuses it as too big
    requestReadFails: false,
    sends: [],
    refused: [],
    failNext: false,
    reads: 0,
    requestReads: 0,
    validatorNow: VALIDATOR, // the contract requests are made to and answered through
    answerLog: [], // the validators' Answered and Retired logs
    answerReadFails: false,
    lookupFails: new Set(), // 8004 agents whose list of requests the registry does not return
    lookupReads: 0,
    answerReads: 0,
    beforeSend: null, // what changes on chain between the block read at and the estimate
    refuseNext: null, // { agentId, data }: the next send for that agent is refused with this revert
    ...o,
  };
  // SigvaraValidator's and the registry's state, written in the block after the one the run reads at.
  const store = () => {
    const writes = new Map();
    return {
      put: (key, value) => writes.set(key, [...(writes.get(key) ?? []), { block: w.head + 1, value }]),
      at: (key, block) => (writes.get(key) ?? []).filter((x) => x.block <= block).at(-1)?.value,
      now: (key) => writes.get(key)?.at(-1)?.value,
    };
  };
  const chain = { kept: store(), answeredFor: store(), liveRequest: store(), answers: store() };
  w.answerOf = (r) => chain.answers.now(r);
  // A new SigvaraValidator: its own storage, while the registry keeps every request's status.
  w.newValidator = (address) => {
    w.validatorNow = address;
    Object.assign(chain, { kept: store(), answeredFor: store(), liveRequest: store() });
  };
  const validatorOf = (r) => w.requests.find((x) => x.requestHash === r)?.validator ?? VALIDATOR;
  const agentOf = (r) => w.requests.find((x) => x.requestHash === r)?.agentId;
  const holds = (agentId, d) => !w.blind && w.agents[agentId]?.names === d && w.agents[agentId]?.owner === w.operators[d];
  const slashed = (d) => w.status[d] === SLASHED;
  // As provider.estimateGas reports a custom error: a CALL_EXCEPTION carrying it.
  const refuse = (name, args = []) => Object.assign(new Error(`execution reverted: ${name}`), { code: 'CALL_EXCEPTION', data: ERRORS.encodeErrorResult(name, args) });
  const contract = {
    answer([r, d, response]) {
      if (/^0x0+$/.test(r)) throw refuse('ZeroRequestHash');
      if (w.notThisValidator?.has(r) || validatorOf(r) !== w.validatorNow) throw refuse('NotThisValidator', [r]);
      const agentId = agentOf(r);
      const kept = chain.kept.now(agentId);
      if (kept && kept !== r) throw refuse('NotKeptRequest', [kept]);
      if (chain.answeredFor.now(r) === d && slashed(d)) {
        if (response !== 0) throw refuse('ScoreMismatch', [0]);
      } else {
        if (!holds(agentId, d)) throw refuse('LinkDoesNotHold', [agentId, d]);
        if (response !== w.spendable[d]) throw refuse('ScoreMismatch', [w.spendable[d]]);
        chain.liveRequest.put(d, r);
      }
      if (!kept) chain.kept.put(agentId, r);
      chain.answeredFor.put(r, d);
      chain.answers.put(r, { response, tag: 'sigvara', lastUpdate: w.time });
      w.answerLog.push({ validator: w.validatorNow, kind: 'answered', agentId, requestHash: r, didHash: d, response, block: w.head + 1, logIndex: w.answerLog.length });
    },
    retire([r]) {
      const d = chain.answeredFor.now(r);
      if (!d) throw refuse('NeverAnswered', [r]);
      if (slashed(d)) throw refuse('AgentSlashed', [d]);
      if (chain.liveRequest.now(d) === r && holds(agentOf(r), d)) throw refuse('LinkStillHolds', [agentOf(r), d]);
      chain.answers.put(r, { response: 0, tag: 'sigvara-unlinked', lastUpdate: w.time });
      w.answerLog.push({ validator: w.validatorNow, kind: 'retired', agentId: agentOf(r), requestHash: r, didHash: d, response: 0, block: w.head + 1, logIndex: w.answerLog.length });
    },
  };
  const counted = (fn) => async (...args) => { w.reads += 1; return fn(...args); };
  const state = memoryState();
  const logs = [];
  const deps = {
    cfg: validationCfg({ mode, ...cfg }),
    chain: { getAgentInfo: counted((d) => ({ operator: w.operators[d] ?? ZERO, status: w.status[d] ?? 0 })) },
    scanner: {
      covers: (block) => (typeof w.covers === 'number' ? block <= w.covers : w.covers),
      claimants: (d) => w.claims[d] ?? [],
      claimedAgentIds: () => [...new Set(Object.values(w.claims).flat())],
      // Oldest first: each list in w.claims is newest first, and w.claimBlocks can place a claim.
      claimList: () => {
        const list = [];
        let n = 0;
        for (const [d, ids] of Object.entries(w.claims)) {
          for (const id of [...ids].reverse()) list.push({ agentId: String(id), didHash: d, block: w.claimBlocks?.[id] ?? 100 + n++, logIndex: 0 });
        }
        return list.sort((a, b) => a.block - b.block);
      },
      didsClaimedBy: (agentId) => Object.keys(w.claims).filter((d) => w.claims[d].includes(String(agentId))),
      claimedAgentAt: counted((d, operator) => (w.claims[d] ?? []).find((id) => w.agents[id]?.names === d && w.agents[id]?.owner === operator)),
    },
    reads: {
      head: async () => w.head,
      blockTime: async () => w.time,
      reputationEvents: async (from, to) => w.events.filter((e) => e.block >= from && e.block <= to),
      requestEvents: async (from, to, ids) => {
        w.requestReads += 1;
        if (w.requestReadFails) throw new Error('the node did not answer');
        const found = w.requests.filter((r) => r.block >= from && r.block <= to && ids.includes(String(r.agentId)) && (r.validator ?? VALIDATOR) === w.validatorNow);
        if (found.length > w.maxLogsPerRead) throw new Error('request exceeded max allowed range: query exceeds max results 20000');
        return found;
      },
      agentValidations: async (agentId, block) => {
        w.lookupReads += 1;
        w.reads += 1;
        if (w.lookupFails.has(String(agentId))) throw new Error('the node did not answer');
        return w.requests.filter((r) => String(r.agentId) === String(agentId) && r.block <= block).map((r) => r.requestHash);
      },
      requestValidator: async (r) => {
        w.lookupReads += 1;
        w.reads += 1;
        return w.requests.find((x) => x.requestHash === r)?.validator ?? VALIDATOR;
      },
      answerEvents: async (from, to) => {
        w.answerReads += 1;
        if (w.answerReadFails) throw new Error('the node did not answer');
        return w.answerLog.filter((e) => e.validator === w.validatorNow && e.block >= from && e.block <= to);
      },
      spendable: counted((d) => w.spendable[d]),
      earned: counted((d) => w.earned[d]),
      keptRequest: counted((agentId, block) => chain.kept.at(agentId, block) ?? NONE),
      answeredFor: counted((r, block) => chain.answeredFor.at(r, block) ?? NONE),
      liveRequest: counted((d, block) => chain.liveRequest.at(d, block) ?? NONE),
      status: counted((r, block) => chain.answers.at(r, block) ?? { response: 0, tag: '', lastUpdate: 0 }),
      linkHolds: counted((agentId, d) => holds(agentId, d)),
      validatorOwner: async () => w.owner,
      agentWallet: async () => w.agentWallet,
      balance: async () => w.balance,
      pendingTxs: async () => w.pendingTxs,
    },
    signer: {
      address: async () => PUBLISHER,
      send: async (kind, agentId, args) => {
        if (w.failNext) { w.failNext = false; throw new Error('the node did not answer'); }
        encodeCall(kind, args); // the calldata the remote signer would be asked to sign
        if (w.beforeSend) w.beforeSend(kind, String(agentId), args);
        try {
          if (w.refuseNext?.agentId === String(agentId)) {
            const { data } = w.refuseNext;
            w.refuseNext = null;
            throw Object.assign(new Error('execution reverted'), { code: 'CALL_EXCEPTION', data });
          }
          contract[kind](args);
        } catch (err) {
          w.refused.push({ kind, agentId: String(agentId), name: ERRORS.parseError(err.data)?.name ?? 'unknown' });
          throw err;
        }
        w.sends.push({ kind, agentId: String(agentId), args });
        return `0x${String(w.sends.length).padStart(64, '0')}`;
      },
    },
    state,
    log: (line) => logs.push(line),
    pause: async () => {},
  };
  return { w, pass: createValidationPass(deps), state: state.peek, dropState: state.drop, logs, deps };
}

const nextDay = (w) => { w.time += DAY; w.head += 100; };
const decode = (uri) => JSON.parse(Buffer.from(uri.slice(uri.indexOf(',') + 1), 'base64').toString('utf8'));
const event = (w, kind, d) => {
  w.head += 1;
  w.events.push({ kind, didHash: d, block: w.head, logIndex: 0, txHash: `0x${'cd'.repeat(32)}`, evidenceRoot: kind === 'updated' ? `0x${'ef'.repeat(32)}` : null });
};
const slash = (w, d) => {
  w.status[d] = SLASHED;
  w.spendable[d] = 0;
  w.earned[d] = 0;
  event(w, 'zeroed', d);
};

test('shadow mode: works out the answer to the linked agent\'s request, and sends nothing', async () => {
  const { w, pass, state, deps } = setup();
  deps.signer.send = async () => { throw new Error('shadow mode must not send'); };
  const r = await pass.runOnce();
  assert.deepEqual(r.blocked, [], 'every gate passes, and still nothing is sent');
  assert.equal(r.planned.length, 1);
  const p = r.planned[0];
  assert.deepEqual(
    { kind: p.kind, agentId: p.agentId, request: p.request, value: p.value, earned: p.earned, reason: p.reason },
    { kind: 'answer', agentId: '7', request: req(1), value: 47, earned: 52, reason: 'requested' },
  );
  assert.equal(state().shadowAnswers['7'].value, 47);
  assert.deepEqual(state().answers, {}, 'nothing is recorded as really sent');
  assert.equal(w.answerOf(req(1)), undefined);
});

test('an unchanged score sends nothing; a change waits for the next UTC day; an unchanged answer goes again after 7 days', async () => {
  const { w, pass } = setup();
  await pass.runOnce();
  w.head += 5;
  assert.equal((await pass.runOnce()).planned.length, 0, 'nothing new');

  w.spendable[did(1)] = 50;
  event(w, 'updated', did(1));
  assert.equal((await pass.runOnce()).planned.length, 0, 'one answer a day');
  nextDay(w);
  const r = await pass.runOnce();
  assert.deepEqual(r.planned.map((p) => [p.value, p.reason]), [[50, 'updated']]);

  for (let day = 1; day <= 6; day++) {
    nextDay(w);
    assert.equal((await pass.runOnce()).planned.length, 0, `day ${day} after: unchanged`);
  }
  nextDay(w);
  const resent = await pass.runOnce();
  assert.deepEqual(resent.planned.map((p) => [p.value, p.reason]), [[50, 'refresh, unchanged for 7 days']]);
});

test('a request opened before the link is answered once the link is found', async () => {
  const { w, pass } = setup({ agents: {}, claims: {} });
  assert.equal((await pass.runOnce()).planned.length, 0);
  // The operator links 8004 agent 7, and the feedback pass's scan finds the claim this cycle. The
  // request, opened before any claim, is read back from the deployment block.
  w.agents[7] = { names: did(1), owner: OPERATOR };
  w.claims[did(1)] = ['7'];
  w.head += 10;
  const r = await pass.runOnce({ linked: [did(1)] });
  assert.deepEqual(r.planned.map((p) => [p.agentId, p.value, p.reason]), [['7', 47, 'requested']]);
});

test('requests from 8004 agents nobody linked are never read', async () => {
  const requests = Array.from({ length: 50 }, (_, i) => ({ agentId: String(1000 + i), requestHash: req(i + 10), block: 110, logIndex: i }));
  const { w, pass, state } = setup({ requests, agents: {}, claims: {} });
  const r = await pass.runOnce();
  assert.equal(r.planned.length, 0);
  nextDay(w);
  await pass.runOnce();
  assert.equal(w.requestReads, 0, 'no request log is read while no 8004 agent is claimed');
  assert.equal(w.reads, 0, 'nor anything else');
  assert.deepEqual(state().requests, {});
});

test('requests from claimed agents still waiting for their first are read in windows, halved when too big', async () => {
  // Agents 7 and 8 are claimed before either asks, so both are watched in the logs. Then each opens
  // requests in several blocks, more than the node returns in one read.
  const { w, pass, state } = setup({
    requests: [],
    operators: { [did(1)]: OPERATOR, [did(2)]: OPERATOR },
    agents: { 7: { names: did(1), owner: OPERATOR }, 8: { names: did(2), owner: OPERATOR } },
    claims: { [did(1)]: ['7'], [did(2)]: ['8'] },
    spendable: { [did(1)]: 47, [did(2)]: 30 },
    earned: { [did(1)]: 52, [did(2)]: 30 },
  });
  await pass.runOnce();
  assert.deepEqual(state().watching.sort(), ['7', '8']);
  w.requests.push(
    { agentId: '7', requestHash: req(1), block: 300, logIndex: 0 },
    { agentId: '8', requestHash: req(8), block: 400, logIndex: 0 },
    { agentId: '7', requestHash: req(2), block: 500, logIndex: 0 },
    { agentId: '8', requestHash: req(9), block: 600, logIndex: 0 },
  );
  w.maxLogsPerRead = 1;
  w.head = 900;
  const r = await pass.runOnce();
  assert.deepEqual(state().requests, { 7: req(1), 8: req(8) }, 'the first of each is kept');
  assert.ok(w.requestReads > 2, 'the window was halved');
  assert.deepEqual(r.planned.map((p) => p.request).sort(), [req(1), req(8)]);
  assert.deepEqual(state().watching, [], 'neither is watched once its first request is known');
});

test("reads that fail stop no answer already owed: a slash's zero still goes out", async () => {
  // Agent 8 is claimed with no request yet, so it is watched in the logs.
  const { w, pass, state } = setup({
    mode: 'live',
    operators: { [did(1)]: OPERATOR, [did(2)]: OPERATOR, [did(3)]: OPERATOR },
    agents: { 7: { names: did(1), owner: OPERATOR }, 8: { names: did(2), owner: OPERATOR }, 9: { names: did(3), owner: OPERATOR } },
    claims: { [did(1)]: ['7'], [did(2)]: ['8'] },
  });
  await pass.runOnce();
  assert.deepEqual(state().watching, ['8']);
  // Then the watched agent's logs cannot be read, a newly claimed agent cannot be looked up, and did(1)
  // is slashed.
  w.requestReadFails = true;
  w.claims[did(3)] = ['9'];
  w.lookupFails.add('9');
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => [s.kind, s.args[2]]), [['answer', 47], ['answer', 0]]);
  assert.deepEqual(w.answerOf(req(1)), { response: 0, tag: 'sigvara', lastUpdate: T0 });
});

test('a lookup that fails for one agent holds up no other', async () => {
  const { w, pass, state } = setup({
    requests: [{ agentId: '9', requestHash: req(9), block: 110, logIndex: 0 }],
    operators: { [did(1)]: OPERATOR, [did(3)]: OPERATOR },
    agents: { 8: { names: did(1), owner: OPERATOR }, 9: { names: did(3), owner: OPERATOR } },
    claims: { [did(1)]: ['8'], [did(3)]: ['9'] },
    spendable: { [did(1)]: 47, [did(3)]: 10 },
    earned: { [did(1)]: 52, [did(3)]: 10 },
    lookupFails: new Set(['8']),
  });
  const r = await pass.runOnce();
  assert.deepEqual(r.planned.map((p) => p.request), [req(9)]);
  assert.equal(state().requests[8], undefined);
});

test("a request hash of zero is never kept: the agent's next request is answered", async () => {
  // Looked up in the registry's list.
  const listed = setup({
    mode: 'live',
    requests: [
      { agentId: '7', requestHash: NONE, block: 110, logIndex: 0 },
      { agentId: '7', requestHash: req(1), block: 111, logIndex: 0 },
    ],
  });
  await listed.pass.runOnce();
  assert.deepEqual(listed.w.refused, []);
  assert.deepEqual(listed.w.sends.map((s) => s.args[0]), [req(1)]);

  // Read from the logs, for an agent that was watched.
  const watched = setup({ mode: 'live', requests: [] });
  await watched.pass.runOnce();
  assert.deepEqual(watched.state().watching, ['7']);
  watched.w.requests.push(
    { agentId: '7', requestHash: NONE, block: 125, logIndex: 0 },
    { agentId: '7', requestHash: req(1), block: 126, logIndex: 0 },
  );
  watched.w.head = 130;
  await watched.pass.runOnce();
  assert.deepEqual(watched.w.refused, []);
  assert.deepEqual(watched.w.sends.map((s) => s.args[0]), [req(1)]);
});

test("never answers Sigvara's own registration, or an agent left off VALIDATE_ALLOW_AGENT_IDS", async () => {
  const own = setup({
    requests: [{ agentId: SIGVARA_AGENT, requestHash: req(2), block: 110, logIndex: 0 }],
    agents: { [SIGVARA_AGENT]: { names: did(1), owner: OPERATOR } },
    claims: { [did(1)]: [SIGVARA_AGENT] },
  });
  const r1 = await own.pass.runOnce();
  assert.equal(r1.planned.length, 0);
  assert.deepEqual(r1.skipped.map((x) => x.reason), ["Sigvara's own registration"]);

  const other = setup({ cfg: { allowAgentIds: new Set(['8']) } });
  const r2 = await other.pass.runOnce();
  assert.equal(r2.planned.length, 0);
  assert.deepEqual(r2.skipped.map((x) => x.reason), ['not on VALIDATE_ALLOW_AGENT_IDS']);
});

test('live mode: sends the answer the contract accepts, with a file that says what it was read from', async () => {
  const { w, pass } = setup({ mode: 'live' });
  const r = await pass.runOnce();
  assert.deepEqual(w.refused, []);
  assert.equal(r.sent.length, 1);
  const [request, didHash, value, uri, hash] = w.sends[0].args;
  assert.deepEqual([w.sends[0].kind, w.sends[0].agentId, request, didHash, value], ['answer', '7', req(1), did(1), 47]);
  assert.equal(hash, ethers.keccak256(ethers.toUtf8Bytes(JSON.stringify(decode(uri)))));
  const file = decode(uri);
  assert.deepEqual(
    { agentId: file.agentId, validatorAddress: file.validatorAddress, requestHash: file.requestHash, response: file.response, tag: file.tag },
    { agentId: 7, validatorAddress: `eip155:5042002:${VALIDATOR}`, requestHash: req(1), response: 47, tag: 'sigvara' },
  );
  assert.deepEqual(
    { didHash: file.sigvara.didHash, spendable: file.sigvara.spendable, earned: file.sigvara.earned, readAtBlock: file.sigvara.readAtBlock },
    { didHash: did(1), spendable: 47, earned: 52, readAtBlock: 120 },
  );
  assert.deepEqual(w.answerOf(req(1)), { response: 47, tag: 'sigvara', lastUpdate: T0 });

  w.head += 5;
  await pass.runOnce();
  assert.equal(w.sends.length, 1, 'the next run finds it there');
});

test('live mode: a link that ends is retired at the next daily read, and answered again when it comes back', async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  w.agents[7].names = '0x';
  nextDay(w);
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.kind), ['answer', 'retire']);
  assert.deepEqual(w.refused, []);
  assert.deepEqual(w.answerOf(req(1)), { response: 0, tag: 'sigvara-unlinked', lastUpdate: T0 + DAY });
  assert.equal(decode(w.sends[1].args[1]).sigvara.retired, 'the link no longer holds');

  // The operator sets the key again the same day: a new claim, which the scan finds.
  w.agents[7].names = did(1);
  w.head += 5;
  await pass.runOnce({ linked: [did(1)] });
  assert.deepEqual(w.answerOf(req(1)), { response: 47, tag: 'sigvara', lastUpdate: T0 + DAY });
  assert.deepEqual(w.refused, []);
});

test('live mode: a link moved to a newer agent that asked is answered, and the old answer retired in the same run', async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  // The operator links did(1) on a newer 8004 agent 9, which asks. Agent 7 still names did(1), so
  // its link still holds on chain, and the contract refuses to retire it before 9 is answered.
  w.agents[9] = { names: did(1), owner: OPERATOR };
  w.claims[did(1)] = ['9', '7'];
  w.requests.push({ agentId: '9', requestHash: req(9), block: 130, logIndex: 0 });
  w.head = 130;
  const r = await pass.runOnce({ linked: [did(1)] });
  assert.equal(w.sends.length, 1, 'one answer a day for this Sigvara agent: agent 9 waits for tomorrow');
  assert.deepEqual(w.refused, [], 'and agent 7 is not retired before it');
  assert.ok(r.skipped.some((x) => x.agentId === '7' && /retired once the new agent is answered/.test(x.reason)));

  nextDay(w);
  await pass.runOnce();
  // The retire goes in the run that answered agent 9, whose answer lands after the block that run
  // reads at: what the chain's liveRequest says by then is known from the send.
  assert.deepEqual(w.sends.slice(1).map((s) => [s.kind, s.agentId]), [['answer', '9'], ['retire', '7']]);
  assert.deepEqual(w.refused, []);
  assert.equal(w.answerOf(req(9)).response, 47);
  assert.equal(w.answerOf(req(1)).tag, 'sigvara-unlinked');
  assert.equal(decode(w.sends[2].args[1]).sigvara.retired, 'the score moved to agent 9');
});

test('live mode: a link moved to a newer agent that has not asked leaves the old answer as it was', async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  w.agents[9] = { names: did(1), owner: OPERATOR };
  w.claims[did(1)] = ['9', '7'];
  nextDay(w);
  const r = await pass.runOnce({ linked: [did(1)] });
  assert.equal(w.sends.length, 1);
  assert.deepEqual(w.refused, []);
  assert.deepEqual(r.skipped.map((x) => x.reason).sort(), ['link moved; retired once the new agent is answered', 'no validation request']);
});

test('live mode: a slash zeroes the answer at once, the same day, and the zero is never retired', async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => [s.kind, s.args[2]]), [['answer', 47], ['answer', 0]]);
  assert.deepEqual(w.answerOf(req(1)), { response: 0, tag: 'sigvara', lastUpdate: T0 });

  // The link ends after the slash: the zero stays.
  w.agents[7].names = '0x';
  nextDay(w);
  await pass.runOnce();
  nextDay(w);
  await pass.runOnce();
  assert.equal(w.sends.length, 2);
  assert.deepEqual(w.refused, []);
  assert.equal(w.answerOf(req(1)).tag, 'sigvara');
});

test('live mode: a slash zeroes the old agent too when the link had already moved off it', async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  // Agent 7's NFT goes to someone else, so the oracle no longer reads it as linked, but the old
  // answer was never retired (no daily read yet) when the slash lands.
  w.agents[7].owner = SOMEONE;
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => [s.kind, s.agentId, s.args[2]]), [['answer', '7', 47], ['answer', '7', 0]]);
  assert.deepEqual(w.refused, []);
});

test("live mode: a refusal for the new agent does not hold up the old agent's zero", async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  // did(1) moves to a newer 8004 agent 9, whose request the validator refuses (one opened, say, for
  // a contract deployed before this one). Then did(1) is slashed.
  w.agents[9] = { names: did(1), owner: OPERATOR };
  w.claims[did(1)] = ['9', '7'];
  w.requests.push({ agentId: '9', requestHash: req(9), block: 121, logIndex: 0 });
  w.notThisValidator = new Set([req(9)]);
  slash(w, did(1));
  await pass.runOnce({ linked: [did(1)] });
  assert.deepEqual(w.refused.map((x) => [x.agentId, x.name]), [['9', 'NotThisValidator']]);
  assert.deepEqual(w.sends.map((s) => [s.agentId, s.args[2]]), [['7', 47], ['7', 0]], 'agent 7 is zeroed all the same');
});

test('live mode: a refusal about the request itself waits for the next UTC day', async () => {
  const { w, pass, state } = setup({ mode: 'live' });
  await pass.runOnce();
  w.agents[9] = { names: did(1), owner: OPERATOR };
  w.claims[did(1)] = ['9', '7'];
  w.requests.push({ agentId: '9', requestHash: req(9), block: 121, logIndex: 0 });
  w.notThisValidator = new Set([req(9)]);
  nextDay(w);
  await pass.runOnce({ linked: [did(1)] });
  assert.deepEqual(w.refused.map((x) => [x.agentId, x.name]), [['9', 'NotThisValidator']]);
  assert.equal(state().refusals[9].reason, 'NotThisValidator');
  w.head += 5;
  const again = await pass.runOnce({ linked: [did(1)] });
  assert.equal(w.refused.length, 1, 'not tried again the same day');
  assert.ok(again.skipped.some((x) => x.agentId === '9' && /refused earlier today: NotThisValidator/.test(x.reason)));
  nextDay(w);
  await pass.runOnce();
  assert.equal(w.refused.length, 2, 'tried again the next day');
});

test('live mode: a link that changes between the read and the estimate is tried again the next run, not the next day', async () => {
  const { w, pass, state } = setup({ mode: 'live' });
  await pass.runOnce();
  nextDay(w);
  w.spendable[did(1)] = 50;
  event(w, 'updated', did(1));
  // The operator clears agent 7's key in a block after the one the run reads at, before the estimate.
  w.beforeSend = (kind, agentId) => { if (agentId === '7') w.agents[7].names = '0x'; };
  await pass.runOnce();
  assert.deepEqual(w.refused.map((x) => x.name), ['LinkDoesNotHold']);
  assert.equal(state().refusals[7], undefined, 'no day-long wait');
  // The key is set back. The next run, the same day, sends the answer.
  w.beforeSend = null;
  w.agents[7].names = did(1);
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47, 50]);
});

test("live mode: a slash's zero does not wait for a refusal earlier in the day", async () => {
  const { w, pass, state } = setup({ mode: 'live' });
  await pass.runOnce();
  nextDay(w);
  w.spendable[did(1)] = 50;
  event(w, 'updated', did(1));
  // Refused with a plain revert, not one of the contract's errors, which waits for the next day.
  w.refuseNext = { agentId: '7', data: new ethers.Interface(['function Error(string)']).encodeFunctionData('Error', ['busy']) };
  await pass.runOnce();
  assert.equal(state().refusals[7].reason, 'Error("busy")');
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47, 0], 'the zero goes out the same day');
});

test("live mode: a slash's zero goes out when the feedback pass has used the cycle's cap", async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  slash(w, did(1));
  await pass.runOnce({ maxTxs: 0 });
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47, 0]);
});

test('live mode: a score that moves before the answer lands is refused by the contract and answered next run', async () => {
  const { w, pass, state, deps } = setup({ mode: 'live' });
  const read = deps.reads.spendable;
  // The publisher reads 47, then a finalize moves the score to 48 before the answer is mined.
  deps.reads.spendable = async (d) => { const v = await read(d); w.spendable[d] = 48; return v; };
  const r = await pass.runOnce();
  assert.equal(r.sent.length, 0);
  assert.deepEqual(w.refused.map((x) => x.name), ['ScoreMismatch']);
  assert.ok(state().pending[did(1)], 'left pending');
  assert.equal(state().answers[7], undefined, 'and not recorded as sent');

  deps.reads.spendable = read;
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [48]);
});

test('live mode: a send that fails stops the run, and goes again next run', async () => {
  const { w, pass, state } = setup({ mode: 'live' });
  w.failNext = true;
  const r = await pass.runOnce();
  assert.equal(r.sent.length, 0);
  assert.ok(state().pending[did(1)]);
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47]);
});

test('live mode: an earlier answer that never landed is not retired', async () => {
  const { w, pass, state } = setup({ mode: 'live' });
  w.failNext = true;
  await pass.runOnce();
  assert.equal(state().answers[7], undefined, 'a send that failed is not recorded');
  // Before the next run, the NFT moves away: nothing of did(1)'s is live on agent 7 to retire.
  w.agents[7].owner = SOMEONE;
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends, []);
  assert.deepEqual(w.refused, []);
});

test('live mode: nothing is answered until what the validator has answered is read to the block', async () => {
  const { w, pass } = setup({ mode: 'live', answerReadFails: true });
  const r = await pass.runOnce();
  assert.deepEqual(w.sends, []);
  assert.equal(r.planned.length + r.sent.length, 0);
  w.answerReadFails = false;
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47]);
});

test('a claimed agent with many earlier requests is looked up over several runs, a few reads each', async () => {
  const OTHER = '0x5157000000000000000000000000000000000009';
  const requests = Array.from({ length: 30 }, (_, i) => ({ agentId: '7', requestHash: req(100 + i), block: 101 + i, logIndex: 0, validator: OTHER }));
  requests.push({ agentId: '7', requestHash: req(1), block: 140, logIndex: 0 });
  const { w, pass, state } = setup({ requests, head: 150 });
  await pass.runOnce();
  assert.ok(w.lookupReads <= 20, `${w.lookupReads} reads in the first run`);
  assert.equal(state().requests[7], undefined);
  assert.ok(state().lookups[7] > 0, 'it goes on from where it stopped');
  const before = w.lookupReads;
  w.head += 5;
  const r = await pass.runOnce();
  assert.ok(w.lookupReads - before <= 20);
  assert.equal(state().requests[7], req(1));
  assert.deepEqual(r.planned.map((p) => p.request), [req(1)]);
});

test("a lookup that fails does not stop the watched agents' requests being read", async () => {
  const { w, pass, state } = setup({
    requests: [{ agentId: '7', requestHash: req(1), block: 110, logIndex: 0 }],
    operators: { [did(1)]: OPERATOR, [did(2)]: OPERATOR, [did(3)]: OPERATOR },
    agents: { 7: { names: did(1), owner: OPERATOR }, 8: { names: did(2), owner: OPERATOR }, 9: { names: did(3), owner: OPERATOR } },
    claims: { [did(1)]: ['7'], [did(2)]: ['8'] },
    spendable: { [did(1)]: 47, [did(2)]: 30, [did(3)]: 10 },
    earned: { [did(1)]: 52, [did(2)]: 30, [did(3)]: 10 },
  });
  await pass.runOnce();
  assert.deepEqual(state().watching, ['8']);
  // Agent 8 asks; agent 9 is claimed, and the registry does not answer for it.
  w.requests.push({ agentId: '8', requestHash: req(8), block: 125, logIndex: 0 });
  w.claims[did(3)] = ['9'];
  w.lookupFails.add('9');
  w.head = 130;
  const r = await pass.runOnce();
  assert.deepEqual(r.planned.map((p) => p.request), [req(8)]);
});

test('an agent no longer claimed is let go, and looked up again if it is claimed again', async () => {
  const { w, pass, state } = setup({ requests: [], claims: { [did(1)]: ['7'] } });
  await pass.runOnce();
  assert.deepEqual(state().watching, ['7']);
  w.claims = {};
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(state().watching, []);
  w.claims = { [did(1)]: ['7'] };
  w.requests.push({ agentId: '7', requestHash: req(1), block: 128, logIndex: 0 });
  w.head += 5;
  const r = await pass.runOnce({ linked: [did(1)] });
  assert.deepEqual(r.planned.map((p) => p.request), [req(1)], "found in the registry's list, though its log came while it was let go");
});

test('live mode: a lost state file is read back from the chain, so a slashed agent is still zeroed', async () => {
  const { w, pass, dropState } = setup({ mode: 'live' });
  await pass.runOnce();
  dropState();
  // With no record of the answer on agent 7, the agent is slashed after its NFT moved away.
  w.agents[7].owner = SOMEONE;
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => [s.agentId, s.args[2]]), [['7', 47], ['7', 0]]);
  assert.deepEqual(w.refused, []);
});

test('live mode: a lost state file is read back from the chain, so an ended link is still retired', async () => {
  const { w, pass, dropState } = setup({ mode: 'live' });
  await pass.runOnce();
  dropState();
  w.agents[7].names = '0x';
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.kind), ['answer', 'retire']);
  assert.deepEqual(w.refused, []);
});

test("a new SigvaraValidator starts over: the agent's request to it is answered, not the one it kept for the old", async () => {
  const { w, pass, state, deps } = setup({ mode: 'live' });
  await pass.runOnce();
  const NEXT = '0x5157000000000000000000000000000000000003';
  w.newValidator(NEXT);
  w.requests.push({ agentId: '7', requestHash: req(5), block: 130, logIndex: 0, validator: NEXT });
  w.head = 130;
  const next = createValidationPass({ ...deps, cfg: { ...deps.cfg, validator: NEXT, fromBlock: 125 } });
  await next.runOnce();
  assert.deepEqual(w.refused, []);
  assert.deepEqual(w.sends.map((s) => s.args[0]), [req(1), req(5)]);
  assert.equal(state().validator, NEXT);
  assert.deepEqual(state().requests, { 7: req(5) });
});

test('live mode: blocked while SigvaraValidator is owned by another address; nothing owed is lost', async () => {
  const { w, pass, state } = setup({ mode: 'live', owner: SOMEONE });
  const r = await pass.runOnce();
  assert.match(r.blocked.join('; '), /SigvaraValidator's owner is 0x0+b0, not the publisher/);
  assert.equal(r.run, 'blocked', 'which cycle reports as a problem');
  assert.deepEqual(w.sends, []);
  assert.deepEqual(state().answers, {});
  assert.ok(state().pending[did(1)]);
  w.owner = PUBLISHER;
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47]);
});

test('the first request an agent opens is the one answered; a later one never is', async () => {
  const { w, pass } = setup({
    mode: 'live',
    requests: [
      { agentId: '7', requestHash: req(1), block: 110, logIndex: 0 },
      { agentId: '7', requestHash: req(2), block: 111, logIndex: 0 },
    ],
  });
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[0]), [req(1)]);
  assert.deepEqual(w.refused, []);
});

test('nothing is sent when the contract does not see a link the oracle sees, or before the scan reaches the block', async () => {
  const blind = setup({ mode: 'live', blind: true });
  const r = await blind.pass.runOnce();
  assert.deepEqual(blind.w.sends, []);
  assert.deepEqual(blind.w.refused, []);
  assert.deepEqual(r.skipped.map((x) => x.reason), ['SigvaraValidator does not see the link']);

  const behind = setup({ mode: 'live', covers: 119 });
  assert.equal((await behind.pass.runOnce()).sent.length, 0, 'the scan has reached block 119, and the head is 120');
  assert.equal((await behind.pass.runOnce({ readAt: { block: 119, time: T0 } })).sent.length, 1, 'at the block the scan covers, it answers');
});

test('live mode: no more than the transactions left in the cycle; the rest go next run', async () => {
  const { w, pass } = setup({
    mode: 'live',
    requests: [
      { agentId: '7', requestHash: req(1), block: 110, logIndex: 0 },
      { agentId: '8', requestHash: req(8), block: 111, logIndex: 0 },
    ],
    operators: { [did(1)]: OPERATOR, [did(2)]: OPERATOR },
    agents: { 7: { names: did(1), owner: OPERATOR }, 8: { names: did(2), owner: OPERATOR } },
    claims: { [did(1)]: ['7'], [did(2)]: ['8'] },
    spendable: { [did(1)]: 47, [did(2)]: 30 },
    earned: { [did(1)]: 52, [did(2)]: 30 },
  });
  await pass.runOnce({ maxTxs: 0 });
  assert.equal(w.sends.length, 0, 'the feedback pass used the whole cap');
  w.head += 5;
  await pass.runOnce({ maxTxs: 1 });
  assert.equal(w.sends.length, 1);
  w.head += 5;
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.agentId).sort(), ['7', '8']);
});

test("one Sigvara agent's many claims do not use up another's lookups", async () => {
  // did(1)'s operator has claimed 30 8004 agents, none of which has asked. did(2)'s agent 99, claimed
  // after all of them, has: it is looked up in the first run, though the first 30 would use the reads.
  const ids = Array.from({ length: 30 }, (_, i) => String(200 + i));
  const claimBlocks = Object.fromEntries(ids.map((id, i) => [id, 100 + i]));
  claimBlocks[99] = 140;
  const { w, pass, state } = setup({
    requests: [{ agentId: '99', requestHash: req(99), block: 141, logIndex: 0 }],
    operators: { [did(1)]: OPERATOR, [did(2)]: OPERATOR },
    agents: { 99: { names: did(2), owner: OPERATOR } },
    claims: { [did(1)]: [...ids].reverse(), [did(2)]: ['99'] },
    claimBlocks,
    spendable: { [did(1)]: 47, [did(2)]: 30 },
    earned: { [did(1)]: 52, [did(2)]: 30 },
    head: 150,
  });
  const r = await pass.runOnce();
  assert.equal(state().requests[99], req(99));
  assert.deepEqual(r.planned.map((p) => [p.agentId, p.value]), [['99', 30]]);
  assert.ok(w.lookupReads <= 20);
});

test("live mode: a slash's zero goes out while the link scan is behind; anything else waits for it", async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  w.covers = w.head; // the link scan stops here
  w.spendable[did(1)] = 50;
  event(w, 'updated', did(1));
  nextDay(w);
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47], 'the new score waits for the link scan');
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47, 0], 'the zero does not');
  assert.deepEqual(w.refused, []);
});

test("live mode: a slash's zero goes out while the validator's own logs cannot be read", async () => {
  const { w, pass } = setup({ mode: 'live' });
  await pass.runOnce();
  w.answerReadFails = true;
  slash(w, did(1));
  await pass.runOnce();
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47, 0]);
  assert.deepEqual(w.refused, []);
});

test('live mode: a lost state file is read back a bounded number of windows a run', async () => {
  const { w, pass, dropState } = setup({ mode: 'live', cfg: { chunkSize: 10 } });
  await pass.runOnce();
  dropState();
  // 2,000 blocks of the validator's logs to read again, in windows of 10.
  w.head = 2_100;
  w.answerReads = 0;
  w.spendable[did(1)] = 50;
  event(w, 'updated', did(1));
  nextDay(w);
  await pass.runOnce();
  assert.ok(w.answerReads <= 50, `${w.answerReads} windows in one run`);
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47], 'nothing but a zero goes out until the logs are read');
  for (let i = 0; i < 5 && w.sends.length === 1; i++) { w.head += 1; await pass.runOnce(); }
  assert.deepEqual(w.sends.map((s) => s.args[2]), [47, 50], 'then the new score');
});

test('live mode: after a lost state file, the daily read waits until the validator\'s logs are read back', async () => {
  // Agent 7 is answered late in the logs' history. Then its link ends and its claim is gone, so
  // nothing but the validator's own logs says its answer is live, and the state file is lost.
  const { w, pass, dropState } = setup({ mode: 'live', cfg: { chunkSize: 10 }, head: 1_500 });
  // The first live run has 1,400 blocks of the validator's logs to read, 50 windows of 10 a run.
  for (let i = 0; i < 5 && !w.sends.length; i++) { w.head += 1; await pass.runOnce(); }
  assert.deepEqual(w.sends.map((s) => s.kind), ['answer']);
  w.agents[7].names = '0x';
  w.claims = {};
  dropState();
  w.head = 2_100;
  for (let i = 0; i < 6 && !w.sends.some((s) => s.kind === 'retire'); i++) { w.head += 1; await pass.runOnce(); }
  assert.deepEqual(w.sends.map((s) => s.kind), ['answer', 'retire'], 'retired the same day, once the logs are read back');
  assert.deepEqual(w.refused, []);
});

test("shadow mode keeps the validator's own logs read to the block, for a switch to live", async () => {
  const { w, pass, state } = setup();
  await pass.runOnce();
  assert.equal(state().answerCursor.block, w.head + 1);
  assert.ok(w.answerReads >= 1);
});

// The review of 28 November 2026 found that the pass, reading a newer head than the feedback pass's link
// scan had reached, never answered: every block made during the feedback run stopped it. Here the real
// scanner and publisher run with a head that moves on every read, as Arc's does.
test('wiring: a cycle answers at the block the feedback pass read at, while the head moves on', async () => {
  let head = 120;
  const moving = async () => (head += 1);
  const chainReads = {
    readWithBackoff: (_label, fn) => fn(),
    isTransientReadError: () => false,
    getAgentInfo: async () => ({ operator: OPERATOR, status: 0 }),
  };
  const claimLog = { agentId: 7n, value: did(1), blockNumber: 105, logIndex: 0 };
  const external = {
    latestBlock: moving,
    readLinkLogs: async (_key, from, to) => [claimLog].filter((l) => l.blockNumber >= from && l.blockNumber <= to),
    ownerAt: async () => OPERATOR,
    claimHolds: async (agentId, _key, d, operator) => String(agentId) === '7' && d === did(1) && operator === OPERATOR,
  };
  const linkState = memoryState();
  const scanner = createLinkScanner({
    chain: chainReads, external, fromBlock: 100, chunkSize: 1000, getState: linkState.get, setState: linkState.set, persist: () => {},
  });
  const base = {
    head: moving, blockTime: async () => T0, reputationEvents: async () => [], spendable: async () => 47, earned: async () => 52,
    agentWallet: async () => PUBLISHER, balance: async () => 10n ** 18n, pendingTxs: async () => 0,
  };
  const publisher = createPublisher({
    cfg: { ...validationCfg(), fromBlock: 100 }, chain: chainReads, scanner,
    reads: { ...base, liveFeedback: async () => [] }, signer: null, state: memoryState(), log: () => {},
  });
  const validation = createValidationPass({
    cfg: validationCfg(), chain: chainReads, scanner, signer: null, state: memoryState(), log: () => {},
    reads: {
      ...base,
      requestEvents: async () => [],
      agentValidations: async (agentId, block) => (String(agentId) === '7' && block >= 110 ? [req(1)] : []),
      requestValidator: async () => VALIDATOR,
      answerEvents: async () => [],
      keptRequest: async () => NONE, answeredFor: async () => NONE, liveRequest: async () => NONE,
      status: async () => ({ response: 0, tag: '', lastUpdate: 0 }), linkHolds: async () => true, validatorOwner: async () => PUBLISHER,
    },
  });
  const { fed, answered } = await cycle({ publisher, validation, maxTxsPerRun: 20, log: () => {}, warn: () => {} });
  assert.ok(head > fed.readAt.block, 'the head moved on during the cycle');
  assert.deepEqual(answered.planned.map((p) => [p.agentId, p.value, p.block]), [['7', 47, fed.readAt.block]]);
});
