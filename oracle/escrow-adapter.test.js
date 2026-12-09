'use strict';

// A payment through an escrow adapter, recorded on Arc mainnet and run through the oracle's own code.
//
// The case is ArcBounty's job #4, kept as a fixture with the reporter's agreement in issue #86
// (https://github.com/RunTimeAdmin/Sigvara/issues/86). The poster funded a 2 USDC bounty through the
// BountyAdapter, which escrowed it in an ERC-8183 registry. At settlement the registry paid the 2 USDC
// to the adapter, and the adapter paid 1.98 USDC to ERC-8004 agent #14 and posted feedback for it
// tagged bounty_completed.
//
// test-support/escrow-adapter-arc-mainnet.json holds the node's answer to every read below, taken
// read-only from the public RPC. The provider is the oracle's own rpcProvider with its transport
// swapped for those answers, so ethers formats them as it does in production, and a read that was
// not recorded fails instead of reaching the network.
//
// What the oracle does with this today:
//   - the payer comes from the USDC Transfer log, so the payment is the adapter's, on the attested
//     path and on the scan alike, and the poster appears nowhere;
//   - every job through the adapter is the same counterparty, so together they count for one
//     payer's share under the per-payer cap;
//   - the ERC-8183 reader refuses the job as self-paid: the adapter is its client, provider and
//     evaluator;
//   - the feedback is read and not counted, because bounty_completed is not a tag the oracle reads.
//
// Whether to credit the customer instead is undecided. It would need the customer to be verifiable
// on chain without trusting the adapter's word for who it was. These tests pin today's behaviour and
// change no score; a change to what they expect belongs with that decision.

const test = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const recorded = require('./test-support/escrow-adapter-arc-mainnet.json');
const { rpcProvider } = require('./rpc-provider');
const payments = require('./payments');
const paymentScan = require('./payment-scan');
const jobs = require('./jobs');
const external = require('./external');
const reviewers = require('./reviewers');

// Arc mainnet, chain 5042.
const USDC = '0x3600000000000000000000000000000000000000'; // native USDC's ERC-20 interface, 6 decimals
const SETTLEMENT = '0x73d026991436c92b1700af66f230b64a4004aa96758ce837cb732e6f253867b3';
const CREATE_BOUNTY = '0xc93c2b7b27a1ec473cb1d2b26cb0ca574b1744c1795afbb43a21784450fa59f4';
const CREATED_BLOCK = 21167547; // 16 Sep 2026 13:55:37 UTC
const SETTLEMENT_BLOCK = 21282670; // 17 Sep 2026 06:07:35 UTC
const SETTLED_AT_MS = 1_789_625_255_000;
const POSTER = '0xde427f3967cc7a0BF7A9F891195760cCffC82edA'; // the customer
const ADAPTER = '0x73c617e808ED5c7Ca41413DFC6EE940dDcBb0b8D'; // ArcBounty's BountyAdapter
const ESCROW = '0x64cA39Fc57315D0D488acCaC07c37C6E841CD058'; // the ERC-8183 registry
const AGENT_14 = '0x092F4483526eBc2476c247cB88d166aDb7C3232f'; // owner and wallet of ERC-8004 agent #14
const OTHER_PAYEE = '0xADac7534d3fE868E28c77df5CD930f2635bcb63A'; // gets the other 0.02 USDC at settlement
const IDENTITY = '0x8004A169FB4a3325136EB29fA0ceB6D2e539a432';
const REPUTATION = '0x8004BAa17C55a88189AE136b182e5fdA19dE9b63';
const AGENT_ID = 14;
const JOB_ID = 4; // the bounty's number and the registry's job id
const LOG_SPAN = 10_000; // the widest getLogs range the node accepted
// Agent #14 is not a Sigvara agent. The scan and the external factor are asked about it as if it were.
const DID = ethers.id('ERC-8004 agent #14 on Arc mainnet');

const canon = (params) => JSON.stringify(params, (_, v) => (typeof v === 'string' ? v.toLowerCase() : v));

/** The oracle's provider, answering from the recording only. */
function replay(t) {
  const answers = new Map(recorded.exchanges.map((x) => [`${x.method} ${canon(x.params)}`, x.result]));
  const provider = rpcProvider('http://recorded.invalid', recorded.chainId);
  provider._send = async (payload) => (Array.isArray(payload) ? payload : [payload]).map(({ id, method, params }) => {
    const key = `${method} ${canon(params)}`;
    return answers.has(key)
      ? { id, result: answers.get(key) }
      : { id, error: { code: -32601, message: `not recorded: ${key}` } };
  });
  t.after(() => provider.destroy());
  return provider;
}

/** The scan's credits for agent #14 in the settlement block, and the stored event for the one it credits. */
async function pulled(provider) {
  const logs = await paymentScan.scanRange(
    { readLogs: (filter) => provider.getLogs(filter), asset: USDC, paceMs: 0 },
    [AGENT_14], SETTLEMENT_BLOCK, SETTLEMENT_BLOCK, 2000,
  );
  const plan = paymentScan.planCredits(logs.map((log) => paymentScan.decodeTransfer(log, USDC)), {
    didHashOf: (address) => (address.toLowerCase() === AGENT_14.toLowerCase() ? DID : null),
    operatorOf: () => AGENT_14,
  });
  const [credit] = plan.credits;
  const { timestamp } = await provider.getBlock(credit.blockNumber);
  const event = { txHash: credit.txHash, payer: credit.payer, amount: credit.amount, ts: timestamp * 1000, success: credit.success };
  return { ...plan, event };
}

test('escrow adapter fixture: the recording is job #4 as issue #86 describes it', async (t) => {
  const provider = replay(t);
  const funding = await provider.getTransactionReceipt(CREATE_BOUNTY);
  const settlement = await provider.getTransactionReceipt(SETTLEMENT);
  const moves = (receipt) => receipt.logs
    .map((log) => paymentScan.decodeTransfer(log, USDC))
    .filter(Boolean)
    .map(({ from, to, amount }) => [from, to, amount]);

  assert.equal(funding.blockNumber, CREATED_BLOCK);
  assert.equal(funding.from, POSTER);
  assert.deepEqual(moves(funding), [[POSTER, ADAPTER, '2000000']]);
  // The registry never names the poster. The adapter's own event for bounty 4 does.
  assert.ok(funding.logs.some((log) => log.address === ADAPTER
    && log.topics[1] === ethers.toBeHex(JOB_ID, 32)
    && log.topics[2] === ethers.zeroPadValue(POSTER, 32).toLowerCase()));

  assert.equal(settlement.blockNumber, SETTLEMENT_BLOCK);
  assert.equal(settlement.from, POSTER, 'the poster sent the settlement');
  assert.deepEqual(moves(settlement), [
    [ESCROW, ADAPTER, '2000000'],
    [ADAPTER, OTHER_PAYEE, '20000'],
    [ADAPTER, AGENT_14, '1980000'],
  ]);
});

test('escrow adapter fixture: the attested path takes the adapter as the payer, and the funding paid agent #14 nothing', async (t) => {
  const provider = replay(t);
  const cfg = payments.readConfig({ PAYMENT_VERIFICATION: 'required', PAYMENT_ASSET: USDC });

  const paid = await payments.verifyPayment({ provider, cfg }, SETTLEMENT, AGENT_14);
  assert.deepEqual(paid, {
    payer: ADAPTER,
    amount: 1_980_000n,
    legs: [{ payer: ADAPTER, amount: 1_980_000n }],
    blockNumber: SETTLEMENT_BLOCK,
    settledAt: SETTLED_AT_MS,
    txHash: SETTLEMENT,
  });

  await assert.rejects(payments.verifyPayment({ provider, cfg }, CREATE_BOUNTY, AGENT_14), { code: 'no_transfer' });
});

test('escrow adapter fixture: the scan credits the same payment to the adapter, with no outcome', async (t) => {
  const { credits, skipped } = await pulled(replay(t));
  assert.deepEqual(skipped, []);
  assert.deepEqual(credits, [{
    didHash: DID, txHash: SETTLEMENT, payer: ADAPTER, amount: '1980000', blockNumber: SETTLEMENT_BLOCK, success: null,
  }]);
});

test('escrow adapter fixture: every job through the adapter is one counterparty under the per-payer cap', async (t) => {
  const { event } = await pulled(replay(t));
  const cfg = payments.readConfig({});
  const now = event.ts;
  assert.equal(now, SETTLED_AT_MS);
  assert.deepEqual([...payments.byPayer([event], cfg.halfLifeMs, now).keys()], [ADAPTER.toLowerCase()]);

  // Job #4 alone is far below the cap. A thousand jobs like it through the same adapter, whoever the
  // customers were, are still one payer, and their 1,980 USDC count for the 4 points of feeScore one
  // payer may contribute at the defaults (100 USDC a point, 4 points a payer).
  const jobsLikeIt = Array.from({ length: 1000 }, (_, i) => ({ ...event, txHash: ethers.id(`job ${i}`) }));
  assert.equal(payments.distinctPayers(jobsLikeIt, cfg.halfLifeMs, now), 1);
  const volume = payments.diversifiedVolume(jobsLikeIt, cfg, now);
  assert.equal(volume, cfg.feeUnit * BigInt(cfg.maxPerPayer));
  assert.equal(payments.feeScoreFromVolume(volume, cfg.feeUnit), 4);
});

test('escrow adapter fixture: the ERC-8183 reader refuses the job as self-paid', async (t) => {
  const provider = replay(t);
  const logs = [];
  for (let from = CREATED_BLOCK; from <= SETTLEMENT_BLOCK; from += LOG_SPAN) {
    const to = Math.min(from + LOG_SPAN - 1, SETTLEMENT_BLOCK);
    logs.push(...await provider.getLogs({ address: ESCROW, topics: [null, ethers.toBeHex(JOB_ID, 32)], fromBlock: from, toBlock: to }));
  }
  // Six logs over the job's life. The reader knows five; BudgetSet is not one of its events.
  assert.equal(logs.length, 6);
  const decoded = logs.map(jobs.decodeLog).filter(Boolean);
  assert.deepEqual(decoded.map((d) => d.name), ['JobCreated', 'JobFunded', 'JobSubmitted', 'JobCompleted', 'PaymentReleased']);

  // assembleJobs uses the time of the verdict's block only.
  const verdictBlock = await provider.getBlock(SETTLEMENT_BLOCK);
  const [job, ...others] = jobs.assembleJobs(decoded, new Map([[SETTLEMENT_BLOCK, verdictBlock.timestamp]]));
  assert.deepEqual(others, []);
  assert.deepEqual(
    { jobId: job.jobId, client: job.client, provider: job.provider, evaluator: job.evaluator, verdictBy: job.verdictBy, state: job.state, funded: job.funded, released: job.released },
    { jobId: '4', client: ADAPTER, provider: ADAPTER, evaluator: ADAPTER, verdictBy: ADAPTER, state: 'completed', funded: '2000000', released: '2000000' },
  );
  assert.equal(jobs.rejectionReason(job), 'self_paid');
  assert.deepEqual(jobs.toEvidence([job], ADAPTER), { evidence: [], dropped: [{ jobId: '4', reason: 'self_paid' }] });
  // Agent #14 is no party to the job, so this source holds nothing for it.
  assert.deepEqual(jobs.toEvidence([job], AGENT_14), { evidence: [], dropped: [] });
});

test('escrow adapter fixture: the adapter\'s feedback is read and not counted, because its tag is not on the list', async (t) => {
  const provider = replay(t);
  const { event } = await pulled(provider);
  external.init({ externalRpc: recorded.rpc, externalIdentity: IDENTITY, externalReputation: REPUTATION }, { provider });

  // A reviewer is checked only once it has a rating, so none of these may be reached.
  const unreached = () => { throw new Error('a reviewer check was reached'); };
  let rows;
  let judged;
  const score = await external.externalScoreFor(AGENT_ID, AGENT_14, async (read) => {
    rows = read;
    judged = await reviewers.scoreFeedback(
      read,
      { agent: { operator: AGENT_14, agentAddress: AGENT_14 }, events: [event], nowMs: event.ts },
      { standingOf: unreached, funderOf: unreached, paymentBlock: unreached, snapshotBlock: SETTLEMENT_BLOCK, publicFunders: new Set() },
    );
    return judged.score;
  }, SETTLEMENT_BLOCK, reviewers.payersByAmount([event]));

  // Agent #14's owner matches and the adapter paid it, so the adapter's feedback is read: both of its rows.
  assert.deepEqual(rows, [
    { client: ADAPTER, value: 90, tag: 'bounty_completed' },
    { client: ADAPTER, value: 95, tag: 'bounty_completed' },
  ]);
  assert.equal(Object.hasOwn(external.TAG_NORMALIZERS, 'bounty_completed'), false);
  assert.equal(external.meanRating(rows), null);
  assert.deepEqual(judged, { score: 0, reviewers: 0, clusters: 0, excluded: {} });
  assert.equal(score, 0);
});
