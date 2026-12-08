'use strict';

// End-to-end tests for POST /attest, run against the real index.js with only the chain
// stubbed (test-support/). The route had no test of any kind, and the first one written found
// that every payment-backed attestation threw a ReferenceError: a variable declared inside an
// `if` block and read after it. Nothing since 25 September had been able to credit a payment
// or an outcome through this route.

const fs = require('node:fs');
const path = require('node:path');
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { World, startOracle, runToExit, wallet, ASSET } = require('./test-support/oracle-harness');

const USDC = 1_000_000n;
const ADMIN = 'a'.repeat(64);
const AUDITOR = 'c'.repeat(64);
const MIN = 10_000n; // one cent of 6-decimal USDC

const REQUIRED_ENV = {
  PAYMENT_VERIFICATION: 'required',
  PAYMENT_ASSET: ASSET,
  PAYMENT_MIN_AMOUNT: String(MIN),
  PAYMENT_MAX_PER_PAYER: '4',
  ORACLE_ADMIN_TOKEN: ADMIN,
  ORACLE_TOKEN_COUNTERAUDIT: AUDITOR,
};

let world;
let oracle;

before(async () => {
  world = new World();
  oracle = await startOracle({ world, env: REQUIRED_ENV });
});

after(async () => {
  await oracle.stop();
});

const attest = (didHash, txHash, { success, token, packetId } = {}) => oracle.call(
  'POST',
  '/attest',
  {
    didHash,
    ...(success === undefined ? {} : { success }),
    payment: { txHash },
    ...(packetId === undefined ? {} : { packetId }),
  },
  token,
);
const evidence = async (didHash) => (await oracle.call('GET', `/evidence/${didHash}`)).body.evidence;
const score = async (didHash) => (await oracle.call('GET', `/score/${didHash}`)).body;

// ---- a payer the node cannot answer for ------------------------------------------------

test('/score does not serve a number built on a payer it could not read', async () => {
  const agent = world.addAgent();
  const payer = wallet();
  const tx = world.addTx([{ from: payer, to: agent.agentAddress, value: 5n * USDC }]);
  assert.equal((await attest(agent.didHash, tx, { success: true })).status, 200);

  // The node throttles the read of that payer's standing. Scored as "no standing" this would have been a
  // lower number than the true one, and a checker that read it successfully would flag it as a divergence.
  world.set('standingFails', { [payer.toLowerCase()]: true });
  const failed = await oracle.call('GET', `/score/${agent.didHash}`);
  assert.equal(failed.status, 502, failed.text);
  assert.equal(failed.body.code, 'rpc_error');

  world.set('standingFails', {});
  const ok = await oracle.call('GET', `/score/${agent.didHash}`);
  assert.equal(ok.status, 200, ok.text);
});

// ---- the route works -------------------------------------------------------------------

test('a payment-backed attestation from a stranger is accepted and credits the payment', async () => {
  const agent = world.addAgent();
  const customer = wallet();
  const tx = world.addTx([{ from: customer, to: agent.agentAddress, value: 5n * USDC }]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 200, r.text); // was 400 "info is not defined"
  assert.equal(r.body.attester, customer, 'the payer comes off the chain');
  assert.equal(r.body.payment.amount, String(5n * USDC));
  const ev = await evidence(agent.didHash);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].payer, customer);
});

test('a stranger records the payment and no outcome, however they put it', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.outcomeRecorded, false, 'the response says so');
  assert.equal((await evidence(agent.didHash))[0].success, null);
  const s = await score(agent.didHash);
  assert.equal(s.weighted.attestations.total, 0, 'it never reaches the success ratio');
});

test('a credential holder\'s outcome is recorded, negative or positive', async () => {
  const bad = world.addAgent();
  const good = world.addAgent();
  const txBad = world.addTx([{ from: wallet(), to: bad.agentAddress, value: 5n * USDC }]);
  const txGood = world.addTx([{ from: wallet(), to: good.agentAddress, value: 5n * USDC }]);

  const rb = await attest(bad.didHash, txBad, { success: false, token: AUDITOR });
  const rg = await attest(good.didHash, txGood, { success: true, token: AUDITOR });

  assert.equal(rb.status, 200, rb.text);
  assert.equal(rg.status, 200, rg.text);
  assert.equal(rb.body.outcomeRecorded, true);
  assert.equal((await evidence(bad.didHash))[0].success, false);
  assert.equal((await evidence(good.didHash))[0].success, true);
  const sg = await score(good.didHash);
  assert.ok(sg.weighted.attestations.successful > 0, 'the success counts toward the ratio');
  const sb = await score(bad.didHash);
  assert.ok(sb.weighted.attestations.total > 0 && sb.weighted.attestations.successful === 0);
});

test('a credential holder can give a stranger-credited payment its outcome', async () => {
  const agent = world.addAgent();
  const customer = wallet();
  const tx = world.addTx([{ from: customer, to: agent.agentAddress, value: 5n * USDC }]);

  // The agent's operator files it first, as a stranger, claiming success.
  assert.equal((await attest(agent.didHash, tx, { success: true })).status, 200);
  assert.equal((await evidence(agent.didHash))[0].success, null);

  // The auditor's report is not refused as a replay, and is not held up by a cooldown.
  const r = await attest(agent.didHash, tx, { success: false, token: AUDITOR });
  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.outcomeRecorded, true);
  const ev = await evidence(agent.didHash);
  assert.equal(ev.length, 1, 'the same payment, not a second one');
  assert.equal(ev[0].success, false);
});

// ---- packetId --------------------------------------------------------------------------

const PACKET_A = '56ccbfd3-3868-4b98-8e56-97faa0aec031';
const PACKET_B = '6a311b56-bf03-43cd-86b2-9357f5685080';

test('a credential holder\'s packetId is served beside the payment it credits', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);

  const r = await attest(agent.didHash, tx, { success: true, token: AUDITOR, packetId: PACKET_A });

  assert.equal(r.status, 200, r.text);
  assert.equal((await evidence(agent.didHash))[0].counterauditPacketId, PACKET_A);
});

test('the evidence response names the packetId as unverified, outside what the root commits to', async () => {
  // Only its shape is checked: a token holder can attach any UUID, so the response has to say
  // the oracle never confirmed the packet records this payment or outcome.
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);
  await attest(agent.didHash, tx, { success: true, token: AUDITOR, packetId: PACKET_A });

  const body = (await oracle.call('GET', `/evidence/${agent.didHash}`)).body;
  assert.deepEqual(body.unverifiedFields, ['counterauditPacketId']);
  assert.ok(!body.committedFields.includes('counterauditPacketId'));
});

test('a stranger\'s packetId is ignored, as their outcome is', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);

  const r = await attest(agent.didHash, tx, { success: true, packetId: PACKET_A });

  assert.equal(r.status, 200, r.text);
  const ev = await evidence(agent.didHash);
  assert.equal(ev.length, 1, 'the payment is still credited');
  assert.equal(ev[0].counterauditPacketId, undefined);
});

test('the auditor\'s packetId goes on with the outcome it gives a payment credited without one', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);
  // Filed first by a stranger naming a packet of their choosing, which left the payment
  // with no outcome and, before this, with the stranger's packet for good. A payment the
  // scan found is credited the same way, with neither.
  assert.equal((await attest(agent.didHash, tx, { success: true, packetId: PACKET_A })).status, 200);

  const r = await attest(agent.didHash, tx, { success: true, token: AUDITOR, packetId: PACKET_B });

  assert.equal(r.status, 200, r.text);
  assert.equal(r.body.outcomeRecorded, true);
  const ev = await evidence(agent.didHash);
  assert.equal(ev.length, 1);
  assert.equal(ev[0].success, true);
  assert.equal(ev[0].counterauditPacketId, PACKET_B);
});

test('an outcome, once recorded, cannot be changed', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);
  assert.equal((await attest(agent.didHash, tx, { success: false, token: AUDITOR })).status, 200);

  const again = await attest(agent.didHash, tx, { success: true, token: AUDITOR });

  assert.equal(again.status, 409);
  assert.equal(again.body.code, 'outcome_recorded');
  assert.equal((await evidence(agent.didHash))[0].success, false, 'the audited result stands');
});

// The first outcome on a payment is final, and any credential with `attest` could give one to any agent's payment.
// A second service holding `attest` could file ahead of the auditor, whose own report was then refused.
test('attack: a credential confined to other agents cannot file an outcome ahead of the auditor', async () => {
  const w = new World();
  const own = w.addAgent();
  const audited = w.addAgent();
  const TOOLING = 'd'.repeat(64);
  const o = await startOracle({
    world: w,
    env: { ...REQUIRED_ENV, ORACLE_TOKEN_TOOLING: TOOLING, ORACLE_AGENTS_TOOLING: own.didHash },
  });
  const report = (didHash, txHash, success, token) => o.call('POST', '/attest', { didHash, success, payment: { txHash } }, token);
  try {
    const tx = w.addTx([{ from: wallet(), to: audited.agentAddress, value: 5n * USDC }]);
    const early = await report(audited.didHash, tx, false, TOOLING);
    assert.equal(early.status, 403, early.text);

    const auditor = await report(audited.didHash, tx, true, AUDITOR);
    assert.equal(auditor.status, 200, auditor.text);
    assert.equal(auditor.body.outcomeRecorded, true, 'the auditor\'s outcome is the one recorded');
    assert.match(o.logs(), new RegExp(`outcome success on ${audited.didHash} for ${tx} by counteraudit`, 'i'));

    const ownTx = w.addTx([{ from: wallet(), to: own.agentAddress, value: 5n * USDC }]);
    const mine = await report(own.didHash, ownTx, false, TOOLING);
    assert.equal(mine.status, 200, mine.text);
    assert.equal(mine.body.outcomeRecorded, true, 'its own agent still takes its outcome');
  } finally {
    await o.stop();
  }
});

// ---- replays and cooldowns -------------------------------------------------------------

test('a refused replay does not lock the payer out of the agent', async () => {
  const agent = world.addAgent();
  const payer = wallet();
  const tx1 = world.addTx([{ from: payer, to: agent.agentAddress, value: 5n * USDC }]);
  const tx2 = world.addTx([{ from: payer, to: agent.agentAddress, value: 6n * USDC }]);
  assert.equal((await attest(agent.didHash, tx1, { success: true, token: AUDITOR })).status, 200);

  // A stranger replays the payer's public settlement. It is refused...
  const replay = await attest(agent.didHash, tx1, { success: true });
  assert.equal(replay.status, 409);
  assert.equal(replay.body.code, 'replayed');

  // ...and the refusal must not have armed the payer's cooldown, or this is a 429.
  const next = await attest(agent.didHash, tx2, { success: true });
  assert.equal(next.status, 200, next.text);
});

// A save writes and fsyncs the whole state, about 2.8 s at the ledger's caps, and every accepted /attest had its own.
test('attestations that arrive together share a save, and each is answered after it', async () => {
  const saves = async () => Number((await oracle.call('GET', '/metrics')).text.match(/^sigvara_oracle_state_saves_total (\d+)$/m)[1]);
  const posts = Array.from({ length: 5 }, () => {
    const agent = world.addAgent();
    return [agent.didHash, world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }])];
  });
  const before = await saves();

  const answers = await Promise.all(posts.map(([didHash, tx]) => attest(didHash, tx, { success: true, token: AUDITOR })));

  for (const r of answers) assert.equal(r.status, 200, r.text);
  const used = (await saves()) - before;
  assert.ok(used >= 1 && used <= 2, `${used} saves for 5 attestations`);
});

// Anyone can copy a credited settlement from /evidence, and each replay used to cost six chain reads before its 409.
test('a replayed settlement is refused before the chain is read, and an auditor can still give it an outcome', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);
  assert.equal((await attest(agent.didHash, tx, { success: true })).status, 200);
  const receiptReads = () => oracle.calls().filter((c) => c.name === 'receipt' && c.args[0] === tx.toLowerCase()).length;
  const before = receiptReads();

  const replay = await attest(agent.didHash, tx.toUpperCase().replace('0X', '0x'), { success: true });
  assert.equal(replay.status, 409, replay.text);
  assert.equal(replay.body.code, 'replayed');
  assert.equal(receiptReads(), before, 'refused without reading the payment');

  // An outcome is something to add, so the auditor's report goes through the full check and is recorded.
  const audited = await attest(agent.didHash, tx, { success: false, token: AUDITOR });
  assert.equal(audited.status, 200, audited.text);
  assert.equal(audited.body.outcomeRecorded, true);
  assert.equal(receiptReads(), before + 1);
});

test('a stranger is held to the cooldown, and the refusal does not burn the receipt', async () => {
  const agent = world.addAgent();
  const payer = wallet();
  const tx1 = world.addTx([{ from: payer, to: agent.agentAddress, value: 5n * USDC }]);
  const tx2 = world.addTx([{ from: payer, to: agent.agentAddress, value: 6n * USDC }]);
  assert.equal((await attest(agent.didHash, tx1, { success: true })).status, 200);

  const second = await attest(agent.didHash, tx2, { success: true });
  assert.equal(second.status, 429, 'the same payer, the same agent, within the hour');

  // tx2 was not spent by the refusal: a credential holder can still file it.
  const filed = await attest(agent.didHash, tx2, { success: true, token: AUDITOR });
  assert.equal(filed.status, 200, filed.text);
});

// ---- what counts as a payment ----------------------------------------------------------

test('the operator\'s own leg inside a customer\'s transaction is skipped, not credited', async () => {
  const agent = world.addAgent();
  const customer = wallet();
  // The customer is the largest sender, so the attestation stands; the operator's leg is not
  // arm's-length trade. The per-leg check for exactly this is the line that used to throw.
  const tx = world.addTx([
    { from: customer, to: agent.agentAddress, value: 5n * USDC },
    { from: agent.operator, to: agent.agentAddress, value: 3n * USDC },
  ]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 200, r.text);
  const ev = await evidence(agent.didHash);
  assert.deepEqual(ev.map((e) => e.payer), [customer]);
});

test('an attestation whose largest sender is the operator is refused', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([
    { from: agent.operator, to: agent.agentAddress, value: 5n * USDC },
    { from: wallet(), to: agent.agentAddress, value: 3n * USDC },
  ]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 402);
  assert.equal(r.body.code, 'self_payment');
});

test('zero-value legs riding on a real payment are not credited as counterparties', async () => {
  const agent = world.addAgent();
  const customer = wallet();
  const named = [wallet(), wallet(), wallet(), wallet(), wallet()];
  for (const a of named) world.setStanding(a, 25); // full standing, as a forger would pick
  const tx = world.addTx([
    { from: customer, to: agent.agentAddress, value: 5n * USDC },
    ...named.map((from) => ({ from, to: agent.agentAddress, value: 0n })),
  ]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 200, r.text);
  const ev = await evidence(agent.didHash);
  assert.deepEqual(ev.map((e) => e.payer), [customer], 'only the sender who paid is evidence');
  const s = await score(agent.didHash);
  assert.equal(s.scores.propagationScore, 0, 'nobody vouched by naming full-standing agents');
});

test('a transaction of only zero-value transfers is not a payment', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 0n }]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 402);
  assert.equal(r.body.code, 'no_transfer');
  assert.equal((await evidence(agent.didHash)).length, 0);
});

test('a payment under the minimum is refused', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: MIN - 1n }]);

  const r = await attest(agent.didHash, tx, { success: true });

  assert.equal(r.status, 402);
  assert.equal(r.body.code, 'below_minimum');
});

// ---- authorisation and input -----------------------------------------------------------

test('a negative attestation still needs a token', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);

  const r = await attest(agent.didHash, tx, { success: false });

  assert.equal(r.status, 401);
  assert.equal((await evidence(agent.didHash)).length, 0);
});

test('success must be a boolean, so the string "false" cannot count as a success', async () => {
  const agent = world.addAgent();
  const tx = world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);

  const r = await attest(agent.didHash, tx, { success: 'false', token: AUDITOR });

  assert.equal(r.status, 400);
  assert.match(r.body.error, /success must be/);
  assert.equal((await evidence(agent.didHash)).length, 0, 'nothing was credited');
  const s = await score(agent.didHash);
  assert.equal(s.attestations.successful, 0);
});

test('an unregistered agent is refused', async () => {
  const tx = world.addTx([{ from: wallet(), to: wallet(), value: 5n * USDC }]);
  const r = await attest(`0x${'ab'.repeat(32)}`, tx, { success: true });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /unknown didHash/);
});

// ---- the browser preflight ---------------------------------------------------------------

test('OPTIONS /attest is answered, so a browser goes on to send its POST', async () => {
  // A browser posting JSON to another origin asks first, and sends nothing unless the answer is a 2xx.
  // The proxy in front adds the CORS headers; the oracle has to answer the request at all.
  const r = await oracle.call('OPTIONS', '/attest');
  assert.equal(r.status, 204, r.text);
  assert.equal(r.text, '');
  // Only that path: a route that serves GET still answers a preflight with nothing.
  assert.equal((await oracle.call('OPTIONS', '/health')).status, 404);
});

// ---- tenure ----------------------------------------------------------------------------

test('an agent that was never paid scores no tenure, however long ago it registered', async () => {
  const idle = world.addAgent({ registeredDaysAgo: 400 });
  const s = await score(idle.didHash);
  assert.equal(s.scores.ageScore, 0, 'a year on the registry is not work');
});

// ---- startup ---------------------------------------------------------------------------

test('the oracle refuses to start with verification on and no minimum payment', async () => {
  const { code, log } = await runToExit({
    world: new World(),
    env: { ...REQUIRED_ENV, PAYMENT_MIN_AMOUNT: '0' },
  });
  assert.equal(code, 1);
  assert.match(log, /PAYMENT_MIN_AMOUNT above 0/);

  const unset = await runToExit({
    world: new World(),
    env: { ...REQUIRED_ENV, PAYMENT_MIN_AMOUNT: '' },
  });
  assert.equal(unset.code, 1, 'an unset minimum is a zero minimum');
});

// ---- verification off: the old path is unchanged -----------------------------------------

test('with verification off, attestations keep their tally and their cooldown', async () => {
  const offWorld = new World();
  const off = await startOracle({
    world: offWorld,
    env: { PAYMENT_VERIFICATION: 'off', ORACLE_ADMIN_TOKEN: ADMIN },
  });
  try {
    const agent = offWorld.addAgent();
    const post = (body, token) => off.call('POST', '/attest', body, token);

    const stranger = await post({ didHash: agent.didHash, success: true, attester: 'x' });
    assert.equal(stranger.status, 401, 'without verification every attestation needs the token');

    const first = await post({ didHash: agent.didHash, success: true, attester: 'x' }, ADMIN);
    assert.equal(first.status, 200, first.text);
    assert.deepEqual([first.body.successful, first.body.total], [1, 1]);

    const second = await post({ didHash: agent.didHash, success: true, attester: 'x' }, ADMIN);
    assert.equal(second.status, 429, 'the cooldown still applies to a credential holder here');

    const other = await post({ didHash: agent.didHash, success: false, attester: 'y' }, ADMIN);
    assert.equal(other.status, 200, other.text);
    assert.deepEqual([other.body.successful, other.body.total], [1, 2]);
  } finally {
    await off.stop();
  }
});

// ---- a save that failed -----------------------------------------------------------------------

test('an attestation is not called saved while the state file cannot be written, and is once it can', async () => {
  // A full disk, a permissions change, a volume that went read-only. The oracle keeps what it was told in memory
  // and saves it at the next write that works, but a restart before that loses it, and an attested outcome is on
  // no chain to be found again. So the reply must not say "counted" as though it were safe.
  const w = new World();
  const agent = w.addAgent();
  const first = w.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);
  const second = w.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }]);
  const o = await startOracle({ world: w, env: REQUIRED_ENV });
  try {
    // A directory where the oracle writes its temporary file: every save fails until it is gone.
    const blocker = path.join(o.dir, 'state.json.tmp');
    fs.mkdirSync(blocker);

    const unsaved = await o.call('POST', '/attest', { didHash: agent.didHash, success: true, payment: { txHash: first } });
    assert.equal(unsaved.status, 202, unsaved.text);
    assert.equal(unsaved.body.durable, false);
    assert.equal(unsaved.body.payment.txHash, first, 'what was accepted is still reported');

    const health = await o.call('GET', '/health');
    assert.equal(health.status, 503);
    assert.equal(health.body.statePersisted, false);
    assert.equal('statePersistError' in health.body, false, 'what the filesystem said is for the log');
    assert.equal(/state\.json|EISDIR|ENOENT|EACCES/.test(health.text), false, health.text);
    const metrics = (await o.call('GET', '/metrics')).text;
    assert.match(metrics, /sigvara_oracle_attest_total\{result="accepted_not_durable"\} 1/);
    assert.match(metrics, /sigvara_oracle_attest_total\{result="accepted"\} 0/);

    fs.rmdirSync(blocker);
    const saved = await o.call('POST', '/attest', { didHash: agent.didHash, success: true, payment: { txHash: second } });
    assert.equal(saved.status, 200, saved.text);
    assert.equal('durable' in saved.body, false, 'a saved attestation says nothing extra');
    const onDisk = JSON.parse(o.files()['state.json']);
    assert.equal(Object.values(onDisk.paymentEvents)[0].length, 2, 'the earlier one was saved with it');
    assert.equal((await o.call('GET', '/health')).status, 200);
  } finally {
    await o.stop();
  }
});

test('a payment made before the agent registered is refused, however it is reported', async () => {
  const registeredBlock = world.data.head - 100;
  const agent = world.addAgent({ registeredBlock });
  const pay = (blockNumber) => world.addTx([{ from: wallet(), to: agent.agentAddress, value: 5n * USDC }], { blockNumber });
  const report = (txHash) => oracle.call('POST', '/attest', { didHash: agent.didHash, success: true, payment: { txHash } }, AUDITOR);

  const early = await report(pay(registeredBlock - 1));
  assert.equal(early.status, 402, early.text);
  assert.equal(early.body.code, 'before_registration');
  assert.equal((await oracle.call('GET', `/evidence/${agent.didHash}`)).body.count, 0);

  const sameBlock = await report(pay(registeredBlock));
  assert.equal(sameBlock.status, 200, sameBlock.text);
  assert.equal((await oracle.call('GET', `/evidence/${agent.didHash}`)).body.count, 1);
});

// ---- a settlement older than the ledger keeps -------------------------------------------

const DAY_SEC = 86_400;
// Past what pruning keeps at the default 90-day half-life: 90 x log2(1000), about 897 days.
const PRUNED_AGE_DAYS = 900;

/** A payment to `agent`, settled `days` before the chain's clock, in a block no other test uses. */
let oldBlocks = 0;
function paidDaysAgo(w, agent, payer, days) {
  const block = w.data.head - 5_000 - ++oldBlocks;
  w.set('blockTimes', { ...(w.data.blockTimes || {}), [block]: w.data.nowSec - days * DAY_SEC });
  return { tx: w.addTx([{ from: payer, to: agent.agentAddress, value: 5n * USDC }], { blockNumber: block }), block };
}

test('a settlement older than the ledger keeps is refused, and nothing is credited', async () => {
  const agent = world.addAgent({ registeredDaysAgo: 1_000 });
  const { tx } = paidDaysAgo(world, agent, wallet(), PRUNED_AGE_DAYS);
  for (const token of [undefined, AUDITOR]) {
    const r = await attest(agent.didHash, tx, { success: true, token });
    assert.equal(r.status, 402, r.text);
    assert.equal(r.body.code, 'settlement_too_old');
  }
  assert.equal((await oracle.call('GET', `/evidence/${agent.didHash}`)).body.count, 0);
  // A day younger than the cutoff is still taken.
  const { tx: recent } = paidDaysAgo(world, agent, wallet(), PRUNED_AGE_DAYS - 4);
  assert.equal((await attest(agent.didHash, recent, { success: true, token: AUDITOR })).status, 200);
});

test('attack: a payment pruned from the ledger cannot be credited again, though its replay key went with it', async () => {
  // Pruning kept every key for good, so the replay set only grew. The key now goes with its payment, and what
  // refuses the same settlement afterwards is its age.
  const w = new World();
  const agent = w.addRegisteredAgent({ registeredDaysAgo: 1_000 });
  const payer = wallet();
  const { tx, block } = paidDaysAgo(w, agent, payer, PRUNED_AGE_DAYS);
  const key = `${tx}|${agent.didHash}|${payer}`.toLowerCase();
  const credited = {
    txHash: tx.toLowerCase(), ts: (w.data.nowSec - PRUNED_AGE_DAYS * DAY_SEC) * 1000, amount: String(5n * USDC),
    payer, success: true, blockNumber: block,
  };
  const legacy = `0x${'ab'.repeat(32)}`;
  const state = { schemaVersion: 1, paymentEvents: { [agent.didHash]: [credited] }, usedPaymentTxs: [key, legacy] };
  const o = await startOracle({ world: w, env: REQUIRED_ENV, files: { 'state.json': JSON.stringify(state) } });
  try {
    await o.waitForLog(/epoch done/);
    const saved = JSON.parse(o.files()['state.json']);
    assert.equal(saved.paymentEvents[agent.didHash], undefined, 'the epoch pruned the payment');
    assert.deepEqual(saved.usedPaymentTxs, [legacy], 'and its key with it, leaving a key that names no sender');
    assert.equal(saved.schemaVersion, 4, 'which a build without the age limit refuses to load');
    for (const token of [undefined, AUDITOR]) {
      const r = await o.call('POST', '/attest', { didHash: agent.didHash, success: true, payment: { txHash: tx } }, token);
      assert.equal(r.status, 402, r.text);
      assert.equal(r.body.code, 'settlement_too_old');
    }
    assert.equal((await o.call('GET', `/evidence/${agent.didHash}`)).body.count, 0, 'not credited a second time');
  } finally {
    await o.stop();
  }
});
