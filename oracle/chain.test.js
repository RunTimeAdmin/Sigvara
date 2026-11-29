'use strict';

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const chain = require('./chain');
const refusals = require('./test-support/refusals');

const CFG = {
  rpcUrl: 'http://fake',
  privateKey: '0x' + '1'.repeat(64),
  identityAddress: '0xIdentity',
  reputationAddress: '0xReputation',
  fromBlock: 100,
  logChunkSize: 2000, // large enough that all test fixtures fit in one chunk
};

// Minimal fakes covering only the ethers.Contract/Provider surface chain.js
// actually calls — no real network, no real ethers objects.
function makeFakeProvider(latestBlock, timestamp = 1_700_000_000) {
  return {
    getBlockNumber: async () => latestBlock,
    getBlock: async () => ({ timestamp: BigInt(timestamp) }),
    // Every transaction a test sends is mined at once. chain.settle polls for the receipt.
    getTransactionReceipt: async () => ({ status: 1 }),
  };
}

function makeFakeIdentityContract({ events = [], identities = {} } = {}) {
  const asked = [];
  return {
    asked,
    filters: { AgentRegistered: () => 'AgentRegistered-filter' },
    queryFilter: async (_filter, start, end) =>
      events.filter(e => e.blockNumber >= start && e.blockNumber <= end),
    getIdentity: async (didHash, overrides) => {
      asked.push([didHash, overrides?.blockTag]);
      const id = identities[didHash];
      if (!id) throw new Error(`no fake identity configured for ${didHash}`);
      return id;
    },
  };
}

// ADR 0013: an agent is held from its first bond, the block of its first AgentStatusUpdated to Active, as the
// registry had it at the end of that block.
const bondEvent = (didHash, block) => ({ args: { didHash, newStatus: 0n }, blockNumber: block, eventName: 'AgentStatusUpdated' });
const identityOf = (agentAddress, operator = '0xOperator') => ({ operator, agentAddress, ed25519PubKey: '0x00', status: 0n, registeredAt: 1_700_000_000n });

function makeFakeReputationContract({ pending = {}, challengeWindow = 3600 } = {}) {
  const calls = { proposeReputation: [], finalizeReputation: [] };
  const fakeTx = hash => ({ hash, wait: async () => ({}) });
  return {
    calls,
    proposeReputation: async (didHash, data) => {
      calls.proposeReputation.push({ didHash, data });
      return fakeTx('0xproposeTxHash');
    },
    finalizeReputation: Object.assign(async didHash => {
      calls.finalizeReputation.push({ didHash });
      return fakeTx('0xfinalizeTxHash');
    }, { staticCall: async () => {} }),
    getPendingScore: async didHash =>
      pending[didHash] ?? { exists: false, proposedAt: 0n, data: {} },
    challengeWindow: async () => BigInt(challengeWindow),
  };
}

beforeEach(() => {
  chain.reset();
});

// -------------------------------------------------------------------------
// getRegisteredAgents / pruneAgent
// -------------------------------------------------------------------------

test('getRegisteredAgents: returns the agents that bonded since fromBlock, each read at its bond', async () => {
  const events = [bondEvent('0xaaa', 105), bondEvent('0xbbb', 110)];
  const identity = makeFakeIdentityContract({
    events, identities: { '0xaaa': identityOf('0xAgentA', '0xOpA'), '0xbbb': identityOf('0xAgentB', '0xOpB') },
  });
  chain.init(CFG, { provider: makeFakeProvider(120), identityContract: identity, reputationContract: makeFakeReputationContract() });

  const agents = await chain.getRegisteredAgents();

  assert.deepEqual(agents.map(a => a.didHash).sort(), ['0xaaa', '0xbbb']);
  assert.deepEqual(identity.asked, [['0xaaa', 105], ['0xbbb', 110]], 'each as of its bond block');
  assert.deepEqual(chain.knownAgent('0xaaa'), {
    didHash: '0xaaa', agentAddress: '0xAgentA', operator: '0xOpA', blockNumber: 105, bondedBlock: 105,
  });
});

test('knownAgent: what the scan holds, from its first bond, and null for an agent it does not', async () => {
  const events = [bondEvent('0xaaa', 105)];
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract({ events, identities: { '0xaaa': identityOf('0xAgentA') } }),
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(chain.knownAgent('0xaaa'), null, 'not before a scan');
  await chain.getRegisteredAgents();
  assert.equal(chain.knownAgent('0xaaa').blockNumber, 105);
  assert.equal(chain.knownAgent('0xaaa').agentAddress, '0xAgentA');
  assert.equal(chain.knownAgent('0xbbb'), null);
});

test('getRegisteredAgents: second call only scans new blocks but keeps prior agents', async () => {
  const firstBatch = [bondEvent('0xaaa', 105)];
  const identities = { '0xaaa': identityOf('0xAgentA'), '0xbbb': identityOf('0xAgentB') };
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract({ events: firstBatch, identities }),
    reputationContract: makeFakeReputationContract(),
  });
  const firstAgents = await chain.getRegisteredAgents();
  assert.equal(firstAgents.length, 1);

  // Simulate a new agent bonding in a later block, and the chain having advanced.
  const secondBatchContract = makeFakeIdentityContract({ events: [bondEvent('0xbbb', 150)], identities });
  chain.init(CFG, {
    provider: makeFakeProvider(160),
    identityContract: secondBatchContract,
    reputationContract: makeFakeReputationContract(),
  });

  const secondAgents = await chain.getRegisteredAgents();
  assert.equal(secondAgents.length, 2, 'previously known agent should still be present');
  assert.deepEqual(secondAgents.map(a => a.didHash).sort(), ['0xaaa', '0xbbb']);
});

test('getRegisteredAgents: returns empty array when no agents registered', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract({ events: [] }),
    reputationContract: makeFakeReputationContract(),
  });

  const agents = await chain.getRegisteredAgents();
  assert.deepEqual(agents, []);
});

test('pruneAgent: removes an agent from the known set', async () => {
  const events = [bondEvent('0xaaa', 105), bondEvent('0xbbb', 110)];
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract({ events, identities: { '0xaaa': identityOf('0xAgentA'), '0xbbb': identityOf('0xAgentB') } }),
    reputationContract: makeFakeReputationContract(),
  });
  await chain.getRegisteredAgents();

  chain.pruneAgent('0xaaa');

  const agents = await chain.getRegisteredAgents();
  assert.deepEqual(agents.map(a => a.didHash), ['0xbbb']);
});

// -------------------------------------------------------------------------
// getAgentInfo
// -------------------------------------------------------------------------

test('getAgentInfo: converts on-chain fields to numbers', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract({
      identities: { '0xaaa': { registeredAt: 1_700_000_000n, status: 0n } },
    }),
    reputationContract: makeFakeReputationContract(),
  });

  const info = await chain.getAgentInfo('0xaaa');
  assert.equal(info.registeredAt, 1_700_000_000);
  assert.equal(info.status, 0);
  assert.equal(typeof info.registeredAt, 'number');
});

// -------------------------------------------------------------------------
// proposeScore / finalizeScore
// -------------------------------------------------------------------------

test('proposeScore: forwards score fields and returns tx hash', async () => {
  const repContract = makeFakeReputationContract();
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: repContract,
  });

  const scores = { feeScore: 10, successScore: 20, ageScore: 5, externalScore: 0, communityScore: 5, propagationScore: 0, total: 40 };
  const txHash = await chain.proposeScore('0xaaa', scores);

  assert.equal(txHash, '0xproposeTxHash');
  assert.equal(repContract.calls.proposeReputation.length, 1);
  const call = repContract.calls.proposeReputation[0];
  assert.equal(call.didHash, '0xaaa');
  assert.equal(call.data.feeScore, 10);
  assert.equal(call.data.successScore, 20);
});

test('finalizeScore: calls finalizeReputation and returns tx hash', async () => {
  const repContract = makeFakeReputationContract();
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: repContract,
  });

  const txHash = await chain.finalizeScore('0xaaa');

  assert.equal(txHash, '0xfinalizeTxHash');
  assert.deepEqual(repContract.calls.finalizeReputation, [{ didHash: '0xaaa' }]);
});

// -------------------------------------------------------------------------
// getPendingScore / getChallengeWindow
// -------------------------------------------------------------------------

test('getPendingScore: converts proposedAt to a number and preserves exists', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({
      // Shaped like the contract's ReputationData, not an empty object: checker mode
      // compares these, and a fake that omits them would test a shape that cannot occur.
      pending: { '0xaaa': { exists: true, proposedAt: 1_700_000_000n, data: {
        feeScore: 0n, successScore: 7n, ageScore: 0n,
        externalScore: 0n, communityScore: 5n, propagationScore: 0n,
      } } },
    }),
  });

  const pending = await chain.getPendingScore('0xaaa');
  assert.equal(pending.exists, true);
  assert.equal(pending.proposedAt, 1_700_000_000);
  assert.equal(typeof pending.proposedAt, 'number');
});

test('getPendingScore: no pending proposal reports exists=false', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract(),
  });

  const pending = await chain.getPendingScore('0xnotset');
  assert.equal(pending.exists, false);
});

test('getChallengeWindow: converts to a number', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({ challengeWindow: 21600 }),
  });

  const window = await chain.getChallengeWindow();
  assert.equal(window, 21600);
  assert.equal(typeof window, 'number');
});

test('getLatestBlockTimestamp: converts block timestamp to a number', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120, 1_700_000_123),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract(),
  });

  const ts = await chain.getLatestBlockTimestamp();
  assert.equal(ts, 1_700_000_123);
  assert.equal(typeof ts, 'number');
});

// ---- Epoch-fee gating -------------------------------------------------------

function makeFakeFeeContract({ epochFee = 0n, covered = {} } = {}) {
  const calls = { chargeEpoch: [] };
  return {
    calls,
    epochFee: async () => epochFee,
    isCovered: async didHash => covered[didHash] ?? false,
    chargeEpoch: async didHash => {
      calls.chargeEpoch.push(didHash);
      return { hash: '0xchargeTxHash', wait: async () => ({}) };
    },
  };
}

test('fee gating: not configured and helpers are no-ops without a registry', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(1),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(chain.feeGatingConfigured(), false);
  assert.equal(await chain.getEpochFee(), 0n);
  assert.equal(await chain.isCovered('0xaaa'), true);   // everyone covered when off
  assert.equal(await chain.chargeEpoch('0xaaa'), undefined); // no-op
});

test('fee gating: helpers delegate to the registry when configured', async () => {
  const fee = makeFakeFeeContract({ epochFee: 10n, covered: { '0xaaa': true, '0xbbb': false } });
  chain.init(CFG, {
    provider: makeFakeProvider(1),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract(),
    feeContract: fee,
  });
  assert.equal(chain.feeGatingConfigured(), true);
  assert.equal(await chain.getEpochFee(), 10n);
  assert.equal(await chain.isCovered('0xaaa'), true);
  assert.equal(await chain.isCovered('0xbbb'), false);
  await chain.chargeEpoch('0xaaa');
  assert.deepEqual(fee.calls.chargeEpoch, ['0xaaa']);
});

// ---- scan cursor -----------------------------------------------------------

test('restoreScanState: resumes from a saved cursor', () => {
  chain.reset();
  const ok = chain.restoreScanState({
    lastScannedBlock: 62700000,
    agents: [{ didHash: '0xaa', agentAddress: '0xbb', blockNumber: 1 }],
  });
  assert.equal(ok, true);
  const out = chain.getScanState();
  assert.equal(out.lastScannedBlock, 62700000);
  assert.equal(out.agents.length, 1);
  assert.equal(out.agents[0].didHash, '0xaa');
});

test('restoreScanState: ignores missing or malformed state rather than throwing', () => {
  chain.reset();
  assert.equal(chain.restoreScanState(null), false);
  assert.equal(chain.restoreScanState({}), false);
  assert.equal(chain.restoreScanState({ lastScannedBlock: 'soon' }), false);
  assert.equal(chain.getScanState().lastScannedBlock, null, 'left at a full rescan');
});

test('restoreScanState: a cursor with no agents is still a valid resume point', () => {
  // A chain where nothing has registered yet must not be replayed every restart.
  chain.reset();
  assert.equal(chain.restoreScanState({ lastScannedBlock: 500 }), true);
  assert.equal(chain.getScanState().lastScannedBlock, 500);
  assert.equal(chain.getScanState().agents.length, 0);
});

test('reset: clears the cursor so a fresh scan starts from FROM_BLOCK', () => {
  chain.restoreScanState({ lastScannedBlock: 999, agents: [] });
  chain.reset();
  assert.equal(chain.getScanState().lastScannedBlock, null);
});

test('getRegisteredAgents: keeps progress when a chunk fails part way through', async () => {
  chain.reset();
  // Fails for one block range every time it is asked, so the backoff exhausts
  // rather than slipping past a call counter on retry.
  const fakeIdentity = {
    filters: { AgentRegistered: () => ({}) },
    queryFilter: async (_f, start) => {
      if (start === 1200) throw new Error('rate limit exceeded');
      return [bondEvent('0xdid' + start, start)];
    },
    getIdentity: async () => identityOf('0xagent'),
  };
  chain.init(
    { rpcUrl: 'x', privateKey: '0x' + '1'.repeat(64), identityAddress: '0x' + '1'.repeat(40),
      reputationAddress: '0x' + '2'.repeat(40), fromBlock: 1000, logChunkSize: 100 },
    { provider: { getBlockNumber: async () => 1999 }, wallet: {}, identityContract: fakeIdentity,
      reputationContract: {} }
  );

  await assert.rejects(() => chain.getRegisteredAgents(), /rate limit/);

  const state = chain.getScanState();
  assert.equal(state.lastScannedBlock, 1199, 'kept the two chunks that succeeded');
  assert.equal(state.agents.length, 2, 'kept the agents those chunks found');
});

test('getRegisteredAgents: a chunk the node refuses for its size is read in halves, and every agent found', async () => {
  chain.reset();
  const fakeIdentity = {
    filters: { AgentRegistered: () => ({}) },
    queryFilter: async (_f, start, end) => {
      if (end - start + 1 > 30 && start <= 1150 && end >= 1150) throw refusals.arcTooMany();
      return Array.from({ length: end - start + 1 }, (_, i) => bondEvent(`0xdid${start + i}`, start + i));
    },
    getIdentity: async () => identityOf('0xagent'),
  };
  chain.init(
    { rpcUrl: 'x', privateKey: '0x' + '1'.repeat(64), identityAddress: '0x' + '1'.repeat(40),
      reputationAddress: '0x' + '2'.repeat(40), fromBlock: 1100, logChunkSize: 100 },
    { provider: { getBlockNumber: async () => 1199 }, wallet: {}, identityContract: fakeIdentity,
      reputationContract: {} }
  );

  const agents = await chain.getRegisteredAgents();
  assert.equal(agents.length, 100);
  assert.equal(chain.getScanState().lastScannedBlock, 1199);
});

test('getRegisteredAgents: follows an operator change from the first bond, and an agent with none stays as it was', async () => {
  chain.reset();
  const bonded = (n, block) => bondEvent(`0xdid${n}`, block);
  const changed = (n, block, from, to) => ({ args: { didHash: `0xdid${n}`, from, to }, blockNumber: block, eventName: 'OperatorTransferred' });
  const logs = [
    changed(1, 105, '0xz', '0xa'), // before its bond: the registry's answer at the bond says who it was then
    bonded(1, 110),
    bonded(2, 120),
    changed(1, 150, '0xa', '0xc'),
    changed(1, 180, '0xc', '0xd'),
    changed(9, 190, '0xx', '0xy'), // an agent that has not bonded
  ];
  const identities = { '0xdid1': identityOf('0xagent1', '0xa'), '0xdid2': identityOf('0xagent2', '0xb') };
  const fakeIdentity = {
    filters: {},
    queryFilter: async (_f, a, b) => logs.filter((l) => l.blockNumber >= a && l.blockNumber <= b),
    getIdentity: async (did) => identities[did],
  };
  const timesRead = [];
  const getBlock = async (n) => { timesRead.push(n); return { number: n, timestamp: 1_000 + n }; };
  const start = (cfgFrom) => chain.init(
    { rpcUrl: 'x', privateKey: '0x' + '1'.repeat(64), identityAddress: '0x' + '1'.repeat(40),
      reputationAddress: '0x' + '2'.repeat(40), fromBlock: cfgFrom, logChunkSize: 1000 },
    { provider: { getBlockNumber: async () => 199, getBlock }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} },
  );
  start(100);
  const agents = await chain.getRegisteredAgents();
  assert.equal(agents.length, 2, 'a change names nobody new');
  assert.deepEqual(timesRead, [150, 180], 'only the changes of an agent held by then are timed');
  const one = agents.find((a) => a.didHash === '0xdid1');
  assert.equal(one.operator, '0xd');
  assert.deepEqual(one.operators, [
    { fromBlock: 110, operator: '0xa' }, { fromBlock: 150, operator: '0xc', atMs: 1_150_000 }, { fromBlock: 180, operator: '0xd', atMs: 1_180_000 },
  ]);
  const two = agents.find((a) => a.didHash === '0xdid2');
  assert.equal(two.operator, '0xb');
  assert.equal('operators' in two, false, 'the state of an agent that never changed is as it always was');

  // Read again over the same blocks, the list comes out the same and not doubled.
  chain.restoreScanState({ lastScannedBlock: 99, bondsReadTo: 99, agents: JSON.parse(JSON.stringify(agents)) });
  const again = await chain.getRegisteredAgents();
  assert.deepEqual(again.find((a) => a.didHash === '0xdid1').operators, one.operators);

  // And it survives a restart, with what comes after it added on.
  chain.reset();
  chain.restoreScanState(JSON.parse(JSON.stringify({ lastScannedBlock: 199, bondsReadTo: 199, agents })));
  logs.push(changed(1, 210, '0xd', '0xe'));
  const fakeProvider = { getBlockNumber: async () => 220, getBlock };
  chain.init(
    { rpcUrl: 'x', privateKey: '0x' + '1'.repeat(64), identityAddress: '0x' + '1'.repeat(40),
      reputationAddress: '0x' + '2'.repeat(40), fromBlock: 100, logChunkSize: 1000 },
    { provider: fakeProvider, wallet: {}, identityContract: fakeIdentity, reputationContract: {} },
  );
  const later = (await chain.getRegisteredAgents()).find((a) => a.didHash === '0xdid1');
  assert.equal(later.operator, '0xe');
  assert.equal(later.operators.length, 4);
});

test('getRegisteredAgents: asks for status and operator logs by their signatures in the contract, and no registrations', async () => {
  const { ethers } = require('ethers');
  const fs = require('node:fs');
  const path = require('node:path');
  const source = fs.readFileSync(path.join(__dirname, '..', 'src', 'SigvaraIdentity.sol'), 'utf8');
  assert.match(source, /event OperatorTransferred\(bytes32 indexed didHash, address indexed from, address indexed to\);/);
  assert.match(source, /event AgentRegistered\(\s*bytes32 indexed didHash,\s*address indexed operator,\s*address indexed agentAddress,\s*bytes32 ed25519PubKey/);
  assert.match(source, /event AgentStatusUpdated\(bytes32 indexed didHash, AgentStatus newStatus\);/);
  assert.match(source, /enum AgentStatus \{ Active, Suspended, Slashed, PendingBond \}/, 'the status numbers chain.js reads');
  chain.reset();
  let asked;
  const fakeIdentity = { filters: {}, queryFilter: async (f) => { asked = f; return []; } };
  chain.init(
    { rpcUrl: 'x', privateKey: '0x' + '1'.repeat(64), identityAddress: '0x' + '1'.repeat(40),
      reputationAddress: '0x' + '2'.repeat(40), fromBlock: 1, logChunkSize: 10 },
    { provider: { getBlockNumber: async () => 5 }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} },
  );
  await chain.getRegisteredAgents();
  assert.deepEqual(asked, [[
    ethers.id('OperatorTransferred(bytes32,address,address)'),
    ethers.id('AgentStatusUpdated(bytes32,uint8)'),
  ]], 'a registration costs only gas, so a flood of them is not even read');
});

// ADR 0013: an agent's evidence starts at its first bond, the block of its first AgentStatusUpdated to Active.
const registeredLog = (n, block) => ({ args: { didHash: `0xdid${n}`, agentAddress: `0xagent${n}`, operator: '0xop' }, blockNumber: block, eventName: 'AgentRegistered' });
const statusLog = (n, block, newStatus) => ({ args: { didHash: `0xdid${n}`, newStatus: BigInt(newStatus) }, blockNumber: block, eventName: 'AgentStatusUpdated' });
const bondCfg = { rpcUrl: 'x', privateKey: '0x' + '1'.repeat(64), identityAddress: '0x' + '1'.repeat(40), reputationAddress: '0x' + '2'.repeat(40), fromBlock: 100, logChunkSize: 1000 };

test("getRegisteredAgents: an agent's first Active log is its bond, and a later one changes nothing", async () => {
  chain.reset();
  const logs = [
    registeredLog(1, 110), registeredLog(2, 120), // a node that sent them anyway: they hold nobody
    statusLog(1, 130, 0), statusLog(1, 140, 1), statusLog(1, 150, 0),
    statusLog(2, 160, 1), // suspended by its operator without a bond
  ];
  const asked = [];
  const fakeIdentity = {
    filters: {},
    queryFilter: async (_f, a, b) => logs.filter((l) => l.blockNumber >= a && l.blockNumber <= b),
    getIdentity: async (did, overrides) => { asked.push([did, overrides.blockTag]); return identityOf('0xagent1', '0xop'); },
  };
  chain.init(bondCfg, { provider: { getBlockNumber: async () => 199 }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} });
  const agents = await chain.getRegisteredAgents();
  assert.deepEqual(agents.map((a) => a.didHash), ['0xdid1'], 'a registration or a suspension holds nobody');
  assert.equal(chain.knownAgent('0xdid1').bondedBlock, 130);
  assert.equal(chain.knownAgent('0xdid1').blockNumber, 130, 'held from its bond');
  assert.deepEqual(asked, [['0xdid1', 130]], 'read once, at its first bond');
  assert.deepEqual(chain.agentCounts(), { bonded: 1 });
  assert.equal(chain.bondsRead(), 199);
  assert.equal(chain.getScanState().bondsReadTo, 199, 'saved with the scan');
});

test('restoreScanState: a state saved before first bonds were read reads them once, from its oldest registration', async () => {
  chain.reset();
  const { ethers } = require('ethers');
  const logs = [statusLog(1, 130, 0), statusLog(5, 150, 0)]; // 5 was slashed and forgotten before the save
  const asked = [];
  const fakeIdentity = {
    filters: {},
    queryFilter: async (f, a, b) => { asked.push([f, a, b]); return logs.filter((l) => l.blockNumber >= a && l.blockNumber <= b); },
  };
  chain.init(bondCfg, { provider: { getBlockNumber: async () => 199 }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} });
  assert.equal(chain.restoreScanState({
    lastScannedBlock: 199,
    agents: [
      { didHash: '0xdid1', agentAddress: '0xagent1', operator: '0xop', blockNumber: 110 },
      { didHash: '0xdid2', agentAddress: '0xagent2', operator: '0xop', blockNumber: 120 },
    ],
  }), true);
  assert.equal(chain.bondsRead(), 109, 'from the block before its oldest registration');
  const agents = await chain.getRegisteredAgents();
  assert.deepEqual(asked, [[[[ethers.id('AgentStatusUpdated(bytes32,uint8)')]], 110, 199]], 'status logs alone, up to its cursor');
  assert.deepEqual(agents.map((a) => a.didHash), ['0xdid1'], 'the one that never bonded goes, and one it had forgotten does not come back');
  assert.equal(agents[0].bondedBlock, 130);
  assert.equal(agents[0].blockNumber, 130, 'held from its bond, as a scan starting today would hold it');
  assert.equal(chain.getScanState().bondsReadTo, 199);

  asked.length = 0;
  await chain.getRegisteredAgents();
  assert.equal(asked.length, 0, 'once');
  // A state saved with the cursor resumes from it.
  chain.reset();
  chain.restoreScanState(JSON.parse(JSON.stringify({ lastScannedBlock: 199, bondsReadTo: 199, agents })));
  assert.equal(chain.bondsRead(), 199);
  assert.equal(chain.knownAgent('0xdid1').bondedBlock, 130);
});

test('getRegisteredAgents: the catch-up skips the blocks where no agent still without a bond could have bonded', async () => {
  chain.reset();
  const logs = [statusLog(1, 112, 0), statusLog(2, 505, 0)];
  const asked = [];
  const fakeIdentity = {
    filters: {},
    queryFilter: async (_f, a, b) => { asked.push([a, b]); return logs.filter((l) => l.blockNumber >= a && l.blockNumber <= b); },
  };
  chain.init({ ...bondCfg, logChunkSize: 10 }, { provider: { getBlockNumber: async () => 999 }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} });
  chain.restoreScanState({
    lastScannedBlock: 999,
    agents: [
      { didHash: '0xdid1', agentAddress: '0xagent1', operator: '0xop', blockNumber: 110 },
      { didHash: '0xdid2', agentAddress: '0xagent2', operator: '0xop', blockNumber: 500 },
    ],
  });
  await chain.getRegisteredAgents();
  assert.deepEqual(asked, [[110, 119], [500, 509]], 'one read at each registration, not 89 across the span');
  assert.equal(chain.knownAgent('0xdid1').bondedBlock, 112);
  assert.equal(chain.knownAgent('0xdid2').bondedBlock, 505);
  assert.equal(chain.bondsRead(), 999);
});

test("getRegisteredAgents: on Arc testnet's registry, a registration before PendingBond is bonded from its block", async () => {
  chain.reset();
  const TESTNET_IDENTITY = '0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd';
  const PENDING_BOND_FROM = 62914014;
  const logs = [
    registeredLog(1, PENDING_BOND_FROM - 250000), // made Active by the registry of the time, with no status log
    registeredLog(2, PENDING_BOND_FROM + 1000),
    statusLog(2, PENDING_BOND_FROM + 1010, 0),
  ];
  const asked = [];
  const fakeIdentity = {
    filters: {},
    queryFilter: async (_f, a, b) => { asked.push([a, b]); return logs.filter((l) => l.blockNumber >= a && l.blockNumber <= b); },
    getIdentity: async () => identityOf('0xagent2', '0xop'),
  };
  const cfg = { ...bondCfg, identityAddress: TESTNET_IDENTITY, fromBlock: PENDING_BOND_FROM - 300000, logChunkSize: 1_000_000 };
  chain.init(cfg, { provider: { getBlockNumber: async () => PENDING_BOND_FROM + 2000 }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} });
  await chain.getRegisteredAgents();
  assert.equal(chain.knownAgent('0xdid1').bondedBlock, PENDING_BOND_FROM - 250000);
  assert.equal(chain.knownAgent('0xdid2').bondedBlock, PENDING_BOND_FROM + 1010, 'one registered after it waits for its bond');

  // From a state saved before bonds were read: the earlier agent needs no read, so the catch-up starts at the later one.
  chain.reset();
  asked.length = 0;
  chain.init(cfg, { provider: { getBlockNumber: async () => PENDING_BOND_FROM + 2000 }, wallet: {}, identityContract: fakeIdentity, reputationContract: {} });
  chain.restoreScanState({
    lastScannedBlock: PENDING_BOND_FROM + 2000,
    agents: [
      { didHash: '0xdid1', agentAddress: '0xagent1', operator: '0xop', blockNumber: PENDING_BOND_FROM - 250000 },
      { didHash: '0xdid2', agentAddress: '0xagent2', operator: '0xop', blockNumber: PENDING_BOND_FROM + 1000 },
    ],
  });
  await chain.getRegisteredAgents();
  assert.deepEqual(asked, [[PENDING_BOND_FROM + 1000, PENDING_BOND_FROM + 2000]]);
  assert.equal(chain.knownAgent('0xdid1').bondedBlock, PENDING_BOND_FROM - 250000);
  assert.equal(chain.knownAgent('0xdid2').bondedBlock, PENDING_BOND_FROM + 1010);
});

// Security review, 29 November 2026: a registration costs only gas, and holding each one let a flood of them fill the
// oracle's memory. Nothing is held for an agent before its first bond.
test('getRegisteredAgents: a flood of registrations and changes for agents that never bonded holds nothing and reads nothing', async () => {
  chain.reset();
  const logs = [];
  for (let i = 0; i < 20_000; i++) {
    logs.push({ args: { didHash: `0xflood${i}`, agentAddress: `0xagent${i}`, operator: '0xop' }, blockNumber: 110 + (i % 50), eventName: 'AgentRegistered' });
  }
  for (let i = 0; i < 5_000; i++) {
    logs.push({ args: { didHash: `0xflood${i}`, from: '0xop', to: '0xop2' }, blockNumber: 170 + (i % 20), eventName: 'OperatorTransferred' });
  }
  logs.push(bondEvent('0xreal', 195));
  logs.sort((a, b) => a.blockNumber - b.blockNumber);
  const identity = makeFakeIdentityContract({ events: logs, identities: { '0xreal': identityOf('0xagentReal') } });
  let blockReads = 0;
  const provider = { getBlockNumber: async () => 199, getBlock: async (n) => { blockReads += 1; return { number: n, timestamp: 1_000 + n }; } };
  chain.init(bondCfg, { provider, wallet: {}, identityContract: identity, reputationContract: {} });
  const agents = await chain.getRegisteredAgents();
  assert.deepEqual(agents.map((a) => a.didHash), ['0xreal'], 'only the agent that bonded');
  assert.equal(chain.getScanState().agents.length, 1, 'and only it is saved');
  assert.equal(identity.asked.length, 1, 'one read, at the bond');
  assert.equal(blockReads, 0, 'no change of an agent that never bonded is timed');
  assert.deepEqual(chain.agentCounts(), { bonded: 1 });
});

test('getRegisteredAgents: a state saved before is held as a scan starting today would hold it', async () => {
  chain.reset();
  chain.init({ ...bondCfg, fromBlock: 100 }, {
    provider: { getBlockNumber: async () => 500, getBlock: async (n) => ({ number: n, timestamp: 1_000 + n }) },
    wallet: {}, identityContract: makeFakeIdentityContract(), reputationContract: {},
  });
  chain.restoreScanState({
    lastScannedBlock: 500,
    bondsReadTo: 500,
    agents: [
      { didHash: '0xnever', agentAddress: '0xa0', operator: '0xop', blockNumber: 110 },
      { didHash: '0xboth', agentAddress: '0xa1', operator: '0xc', blockNumber: 120, bondedBlock: 140,
        operators: [{ fromBlock: 120, operator: '0xa' }, { fromBlock: 130, operator: '0xb', atMs: 1_130_000 }, { fromBlock: 150, operator: '0xc', atMs: 1_150_000 }] },
      { didHash: '0xbefore', agentAddress: '0xa2', operator: '0xb', blockNumber: 120, bondedBlock: 140,
        operators: [{ fromBlock: 120, operator: '0xa' }, { fromBlock: 130, operator: '0xb', atMs: 1_130_000 }] },
      { didHash: '0xnone', agentAddress: '0xa3', operator: '0xd', blockNumber: 160, bondedBlock: 170 },
      { didHash: '0xdemo', agentAddress: '0xa4', blockNumber: 90, bondedBlock: 90 },
    ],
  });
  const agents = await chain.getRegisteredAgents();
  const held = Object.fromEntries(agents.map((a) => [a.didHash, a]));
  assert.deepEqual(Object.keys(held).sort(), ['0xbefore', '0xboth', '0xdemo', '0xnone'], 'the registration that never bonded goes');
  assert.deepEqual(held['0xboth'], {
    didHash: '0xboth', agentAddress: '0xa1', operator: '0xc', blockNumber: 140, bondedBlock: 140,
    operators: [{ fromBlock: 140, operator: '0xb' }, { fromBlock: 150, operator: '0xc', atMs: 1_150_000 }],
  }, 'from its bond, with the operator it had then and the changes after');
  assert.deepEqual(held['0xbefore'], { didHash: '0xbefore', agentAddress: '0xa2', operator: '0xb', blockNumber: 140, bondedBlock: 140 },
    'a change before the bond is in the operator it had then');
  assert.deepEqual(held['0xnone'], { didHash: '0xnone', agentAddress: '0xa3', operator: '0xd', blockNumber: 170, bondedBlock: 170 });
  assert.deepEqual(held['0xdemo'], { didHash: '0xdemo', agentAddress: '0xa4', blockNumber: 90, bondedBlock: 90 }, 'bonded at registration: as it was');
});

test('bondedBy: whether the agent had bonded by a block, as far as the registry scan has read', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract({ events: [bondEvent('0xaaa', 105)], identities: { '0xaaa': identityOf('0xAgentA') } }),
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(chain.bondedBy('0xaaa', 200), false, 'not before the scan has read it');
  await chain.getRegisteredAgents();
  assert.equal(chain.bondedBy('0xaaa', 104), false);
  assert.equal(chain.bondedBy('0xaaa', 105), true, 'from its bond block on');
  assert.equal(chain.bondedBy('0xAAA', 200), true, 'in either case');
  assert.equal(chain.bondedBy('0xbbb', 200), false);
});

test('getRegisteredAgents: a bond whose agent cannot be read leaves its chunk to be read again whole', async () => {
  chain.reset();
  let refuse = true;
  const identity = makeFakeIdentityContract({ events: [bondEvent('0xaaa', 105), bondEvent('0xbbb', 110)] });
  identity.getIdentity = async (did) => {
    if (did === '0xbbb' && refuse) throw new Error('missing trie node');
    return identityOf(`0xagent-${did}`);
  };
  chain.init(CFG, { provider: makeFakeProvider(120), identityContract: identity, reputationContract: makeFakeReputationContract() });
  await assert.rejects(() => chain.getRegisteredAgents(), /missing trie node/);
  assert.equal(chain.knownAgent('0xaaa'), null, 'nothing of the chunk applied');
  assert.equal(chain.getScanState().lastScannedBlock, null);
  refuse = false;
  assert.deepEqual((await chain.getRegisteredAgents()).map((a) => a.didHash), ['0xaaa', '0xbbb']);
});

test('getRegisteredAgents: a registry with no agent at the block of a bond is refused, not held', async () => {
  chain.reset();
  const identity = makeFakeIdentityContract({ events: [bondEvent('0xaaa', 105)], identities: { '0xaaa': { ...identityOf('0x0'), registeredAt: 0n } } });
  chain.init(CFG, { provider: makeFakeProvider(120), identityContract: identity, reputationContract: makeFakeReputationContract() });
  await assert.rejects(() => chain.getRegisteredAgents(), /holds no agent 0xaaa at block 105/);
  assert.equal(chain.knownAgent('0xaaa'), null);
});

// ---------------------------------------------------------------- didHash derivation --

const { ethers } = require('ethers');

// Verified against the deployed registry on Arc testnet: computeDidHash for this agent
// address returns exactly this hash. Pinned so a change to the derivation, the packing
// or the chain id fails here rather than silently scoring every counterparty as unknown.
const REAL_AGENT = '0xCc52Cd92963f8A86d04dB29a4810d1e01D193910';
const REAL_DID   = '0x8414ce0bf4f1e1695193623e0a656a9439e356f8bed0b8bf249b179fe77c7e19';

test('didHashOf reproduces what the deployed registry computes', () => {
  assert.equal(chain.didHashOf(REAL_AGENT, 5042002), REAL_DID);
  // Checksummed or not, the address packs the same.
  assert.equal(chain.didHashOf(REAL_AGENT.toLowerCase(), 5042002), REAL_DID);
  // The chain id is part of the identity: the same key elsewhere is a different DID.
  assert.notEqual(chain.didHashOf(REAL_AGENT, 1), REAL_DID);
});

test('verifyDidHashDerivation enables local derivation only when the registry agrees', async () => {
  chain.reset();
  chain.init(CFG, {
    provider: { ...makeFakeProvider(1), getNetwork: async () => ({ chainId: 5042002n }) },
    wallet: {},
    identityContract: {
      ...makeFakeIdentityContract(),
      computeDidHash: async addr => chain.didHashOf(addr, 5042002),
    },
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(await chain.verifyDidHashDerivation(), true);
});

test('a registry that disagrees leaves the oracle reading the chain', async () => {
  chain.reset();
  chain.init(CFG, {
    provider: { ...makeFakeProvider(1), getNetwork: async () => ({ chainId: 5042002n }) },
    wallet: {},
    identityContract: {
      ...makeFakeIdentityContract(),
      // A registry using some other scheme. Deriving locally here would resolve every
      // counterparty to an unregistered DID and quietly flatten the web of trust, so the
      // check has to fail closed rather than assume.
      computeDidHash: async () => ethers.ZeroHash,
    },
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(await chain.verifyDidHashDerivation(), false);
});

test('an unreachable registry also leaves it reading the chain', async () => {
  chain.reset();
  chain.init(CFG, {
    provider: { ...makeFakeProvider(1), getNetwork: async () => { throw new Error('rpc down'); } },
    wallet: {},
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(await chain.verifyDidHashDerivation(), false);
});

test('getPendingScore: returns the factors for checker mode to compare', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({
      pending: { '0xaaa': { exists: true, proposedAt: 1_700_000_000n, data: {
        feeScore: 3n, successScore: 7n, ageScore: 2n,
        externalScore: 1n, communityScore: 5n, propagationScore: 4n,
      } } },
    }),
  });
  const pending = await chain.getPendingScore('0xaaa');
  assert.deepEqual(pending.data, {
    feeScore: 3, successScore: 7, ageScore: 2,
    externalScore: 1, communityScore: 5, propagationScore: 4,
  });
});

test('getPendingScore: returns the deadline the contract fixed when the proposal was made', async () => {
  // finalizableAt is the proposal's own deadline. Judging readiness against proposedAt plus the window in force
  // now moves it whenever the window is changed, which the contract does not.
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({
      pending: { '0xaaa': { exists: true, proposedAt: 1_700_000_000n, finalizableAt: 1_700_021_600n, data: {
        feeScore: 0n, successScore: 7n, ageScore: 0n, externalScore: 0n, communityScore: 5n, propagationScore: 0n,
      } } },
    }),
  });
  const pending = await chain.getPendingScore('0xaaa');
  assert.equal(pending.finalizableAt, 1_700_021_600);
  assert.equal(typeof pending.finalizableAt, 'number');
});

test('getPendingScore: a proposal from before the deadline was stored reads zero, and an empty slot does too', async () => {
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({
      pending: { '0xaaa': { exists: true, proposedAt: 1_700_000_000n, finalizableAt: 0n, data: {
        feeScore: 0n, successScore: 7n, ageScore: 0n, externalScore: 0n, communityScore: 5n, propagationScore: 0n,
      } } },
    }),
  });
  assert.equal((await chain.getPendingScore('0xaaa')).finalizableAt, 0);
  assert.equal((await chain.getPendingScore('0xnotset')).finalizableAt, 0);
});

test('getPendingScore: a deadline that does not decode throws instead of reading as zero', async () => {
  // Zero means "judge it against the live window", which is exactly the behaviour this field replaces. A value the
  // ABI could not read must stop the agent with a reason, not quietly bring the old arithmetic back.
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({
      pending: { '0xaaa': { exists: true, proposedAt: 1_700_000_000n, finalizableAt: 'soon', data: {
        feeScore: 0n, successScore: 7n, ageScore: 0n, externalScore: 0n, communityScore: 5n, propagationScore: 0n,
      } } },
    }),
  });
  await assert.rejects(() => chain.getPendingScore('0xaaa'), /finalizableAt did not decode to a number/);
});

test('the pending-score ABI carries the whole struct, so finalizableAt is decoded and not ignored', () => {
  // ethers ignores returned data the ABI does not describe, which is how the oracle came to read a struct
  // that had grown two fields and never see either. Decode a struct built the way the contract returns it.
  const { ethers } = require('ethers');
  const iface = new ethers.Interface(chain.REPUTATION_ABI.filter((f) => f.includes('getPendingScore')));
  const data = ethers.AbiCoder.defaultAbiCoder().encode(
    ['tuple(tuple(uint8,uint8,uint8,uint8,uint8,uint8,uint256),uint256,bool,bytes32,address,uint256)'],
    [[[1, 2, 3, 4, 5, 6, 7], 1_700_000_000, true, ethers.ZeroHash, ethers.ZeroAddress, 1_700_021_600]],
  );
  const [decoded] = iface.decodeFunctionResult('getPendingScore', data);
  assert.equal(decoded.finalizableAt, 1_700_021_600n);
  assert.equal(decoded.proposedAt, 1_700_000_000n);
});

test('getPendingScore: a factor that does not decode throws instead of reading as zero', async () => {
  // SigvaraReputation is upgradeable; inserting a field into ReputationData would shift
  // everything after it. A checker that treated an undecodable factor as 0 would quietly
  // start agreeing with scores it can no longer read, which is the worst failure it has.
  chain.init(CFG, {
    provider: makeFakeProvider(120),
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract({
      pending: { '0xaaa': { exists: true, proposedAt: 1_700_000_000n, data: {
        feeScore: 3n, successScore: 7n, ageScore: 2n, externalScore: 1n, communityScore: 5n,
      } } },
    }),
  });
  await assert.rejects(
    () => chain.getPendingScore('0xaaa'),
    /propagationScore did not decode to a number/,
  );
});

// ---- readWithBackoff -------------------------------------------------------
//
// The failure this exists for: a log-scan burst exhausts a free-tier RPC's request
// budget, the per-agent reads that follow inherit the throttling, and every agent fails
// with CALL_EXCEPTION. The epoch then logs "0 proposed, 0 finalized, 0 diverged" and
// exits zero, which is indistinguishable from agreement. Observed on QuickNode,
// 20 Sep 2026, on the first checker bring-up.

const callException = (data = null) =>
  Object.assign(new Error('missing revert data (action="call", data=null)'), {
    code: 'CALL_EXCEPTION', data,
  });

test('readWithBackoff: returns the value when the call works first time', async () => {
  let calls = 0;
  const out = await chain.readWithBackoff('x', async () => { calls++; return 42; });
  assert.equal(out, 42);
  assert.equal(calls, 1, 'a working call must not be retried');
});

test('readWithBackoff: retries a CALL_EXCEPTION that carries no revert data', async () => {
  // A view over plain storage cannot revert for a well-formed didHash, so no-data is
  // the node declining to execute, not the contract rejecting the input.
  let calls = 0;
  const out = await chain.readWithBackoff('x', async () => {
    if (++calls < 3) throw callException(null);
    return 'recovered';
  });
  assert.equal(out, 'recovered');
  assert.equal(calls, 3);
});

test('readWithBackoff: rethrows a genuine revert immediately', async () => {
  // err.data carrying a payload is the contract talking. Retrying it would turn one
  // clear failure into four slow ones.
  let calls = 0;
  await assert.rejects(
    () => chain.readWithBackoff('x', async () => { calls++; throw callException('0x08c379a0'); }),
    /missing revert data/,
  );
  assert.equal(calls, 1, 'a real revert must not be retried');
});

test('readWithBackoff: retries rate limiting', async () => {
  let calls = 0;
  const out = await chain.readWithBackoff('x', async () => {
    if (++calls < 2) throw new Error('429 too many requests');
    return 'ok';
  });
  assert.equal(out, 'ok');
  assert.equal(calls, 2);
});

test('readWithBackoff: retries transport failures by ethers error code', async () => {
  for (const code of ['SERVER_ERROR', 'NETWORK_ERROR', 'TIMEOUT']) {
    let calls = 0;
    const out = await chain.readWithBackoff('x', async () => {
      if (++calls < 2) throw Object.assign(new Error('boom'), { code });
      return code;
    });
    assert.equal(out, code, `${code} should be retried`);
  }
});

test('readWithBackoff: does not retry an error that is nobody\'s fault but ours', async () => {
  let calls = 0;
  await assert.rejects(
    () => chain.readWithBackoff('x', async () => { calls++; throw new TypeError('bad argument'); }),
    TypeError,
  );
  assert.equal(calls, 1);
});

test('readWithBackoff: gives up after the attempt cap rather than looping forever', async () => {
  let calls = 0;
  await assert.rejects(
    () => chain.readWithBackoff('x', async () => { calls++; throw callException(null); }, 3),
    /missing revert data/,
  );
  assert.equal(calls, 3, 'should stop at the cap, not retry indefinitely');
});

test('getLatestBlockTimestamp: a throttled read is retried, rather than costing the epoch', async () => {
  let calls = 0;
  chain.init(CFG, {
    provider: {
      getBlock: async () => {
        calls++;
        if (calls === 1) throw Object.assign(new Error('429 too many requests'), { code: 'SERVER_ERROR' });
        return { timestamp: 1_700_000_123n };
      },
    },
    identityContract: makeFakeIdentityContract(),
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(await chain.getLatestBlockTimestamp(), 1_700_000_123);
  assert.equal(calls, 2);
});

// ---- isSlotTaken -----------------------------------------------------------
//
// A checker proposes only to cover a silent primary. If the primary comes back and wins
// the race, proposeIfEmpty reverts with ScoreAlreadyPending — which is the system working,
// not a failure. Counting it as a propose error would make a healthy handover look like
// an incident and bury real errors in the same metric.

test('isSlotTaken: recognises the decoded custom error', () => {
  assert.equal(chain.isSlotTaken({ errorName: 'ScoreAlreadyPending' }), true);
});

test('isSlotTaken: recognises it under ethers v6 revert shape', () => {
  assert.equal(chain.isSlotTaken({ revert: { name: 'ScoreAlreadyPending', args: [] } }), true);
});

test('isSlotTaken: falls back to the message when the node did not decode it', () => {
  // Some nodes return the revert without enough ABI context for ethers to name it.
  assert.equal(chain.isSlotTaken(new Error('execution reverted: ScoreAlreadyPending(0x..., 123)')), true);
  assert.equal(chain.isSlotTaken({ shortMessage: 'execution reverted (ScoreAlreadyPending)' }), true);
});

test('isSlotTaken: a real failure is not mistaken for a lost race', () => {
  // The dangerous direction. Swallowing these would make the checker silently stop
  // proposing while reporting nothing wrong.
  assert.equal(chain.isSlotTaken(new Error('insufficient funds for gas')), false);
  assert.equal(chain.isSlotTaken({ errorName: 'ScoreOutOfRange' }), false);
  assert.equal(chain.isSlotTaken({ revert: { name: 'OracleNotBonded' } }), false);
  assert.equal(chain.isSlotTaken(new Error('AgentNotScorable')), false);
  assert.equal(chain.isSlotTaken(null), false);
  assert.equal(chain.isSlotTaken(undefined), false);
});

// ---- isProposerNotAuthorized and isAlreadyCharged ---------------------------
//
// Two refusals the contracts now make that are not failures. A pending proposal whose
// proposer has lost its authority cannot be finalized by anyone, and the proposal made
// next replaces it. An agent already charged in this calendar epoch has paid for it. Each
// is matched on the decoded name, the ethers v6 revert shape, and the message, like
// isSlotTaken, and for the same reason: getting the match wrong in either direction is
// costly, so both directions are pinned.

test('isProposerNotAuthorized: recognises the decoded error, the v6 revert shape and the message', () => {
  assert.equal(chain.isProposerNotAuthorized({ errorName: 'ProposerNotAuthorized' }), true);
  assert.equal(chain.isProposerNotAuthorized({ revert: { name: 'ProposerNotAuthorized', args: [] } }), true);
  assert.equal(chain.isProposerNotAuthorized(new Error('execution reverted: ProposerNotAuthorized(0x..., 0x...)')), true);
  assert.equal(chain.isProposerNotAuthorized({ shortMessage: 'execution reverted (ProposerNotAuthorized)' }), true);
});

test('isProposerNotAuthorized: any other failure is not mistaken for a stranded proposal', () => {
  // The dangerous direction. Reading a throttled node or an empty wallet as "the proposer is
  // gone" would send a fresh proposal over one that was about to be finalized, and restart
  // its challenge window.
  assert.equal(chain.isProposerNotAuthorized({ errorName: 'ChallengeWindowActive' }), false);
  assert.equal(chain.isProposerNotAuthorized({ revert: { name: 'OperatorNotBonded' } }), false);
  assert.equal(chain.isProposerNotAuthorized(new Error('insufficient funds for gas')), false);
  assert.equal(chain.isProposerNotAuthorized(new Error('429 Too Many Requests')), false);
  assert.equal(chain.isProposerNotAuthorized(new Error('ScoreAlreadyPending')), false);
  assert.equal(chain.isProposerNotAuthorized(null), false);
  assert.equal(chain.isProposerNotAuthorized(undefined), false);
});

test('isAlreadyCharged: recognises the decoded error, the v6 revert shape and the message', () => {
  assert.equal(chain.isAlreadyCharged({ errorName: 'AlreadyCharged' }), true);
  assert.equal(chain.isAlreadyCharged({ revert: { name: 'AlreadyCharged', args: [] } }), true);
  assert.equal(chain.isAlreadyCharged(new Error('execution reverted: AlreadyCharged(0x..., 123)')), true);
  assert.equal(chain.isAlreadyCharged({ shortMessage: 'execution reverted (AlreadyCharged)' }), true);
});

test('isAlreadyCharged: a charge that failed for another reason is not read as paid', () => {
  // The dangerous direction. A charge that failed because the operator cannot pay must not
  // be read as "already paid": the agent would be scored for nothing.
  assert.equal(chain.isAlreadyCharged({ errorName: 'EpochLengthNotSet' }), false);
  assert.equal(chain.isAlreadyCharged({ revert: { name: 'OperatorNotBonded' } }), false);
  assert.equal(chain.isAlreadyCharged(new Error('ERC20InsufficientBalance')), false);
  assert.equal(chain.isAlreadyCharged(new Error('insufficient funds for gas')), false);
  assert.equal(chain.isAlreadyCharged(null), false);
  assert.equal(chain.isAlreadyCharged(undefined), false);
});

test('the three named refusals do not overlap', () => {
  const stranded = { revert: { name: 'ProposerNotAuthorized' } };
  const charged = { revert: { name: 'AlreadyCharged' } };
  const taken = { revert: { name: 'ScoreAlreadyPending' } };
  assert.deepEqual(
    [stranded, charged, taken].map((e) => [chain.isProposerNotAuthorized(e), chain.isAlreadyCharged(e), chain.isSlotTaken(e)]),
    [[true, false, false], [false, true, false], [false, false, true]],
  );
});

// -------------------------------------------------------------------------
// getAgentScore — counterparty standing, and why it is not the total
//
// This feeds two things: the per-payer cap in diversifiedVolume, and
// propagationScore. It had no tests, and it carries the anti-laundering property
// the whole web of trust rests on.
//
// Returning a counterparty's TOTAL would let a farmed score launder into someone
// else's: a sybil that wash-traded to 100 would raise its target's per-payer cap and
// count as a fully trusted voucher. The code comment records that measured as scored
// sybils maxing the fee factor with four payers instead of six. So it returns the
// HARD part only, externalScore, which counts only feedback from reviewers reviewers.js
// accepts, so a single party cannot fill it from fresh wallets.
//
// The consequence is worth stating plainly, because it is not obvious from either
// call site: propagationScore is gated on counterparties having ERC-8004 standing.
// Until that exists anywhere in the network, propagation is 0 for every agent no
// matter how many counterparties it has. The 25 external points and the 5 propagation
// points are one dependency, not two independent gaps.
// -------------------------------------------------------------------------

function makeStandingContracts({ registeredAt = 1, status = 0, externalScore = 0, total = 0 } = {}) {
  return {
    identityContract: {
      computeDidHash: async () => '0xdeadbeef',
      getIdentity: async () => ({ registeredAt: BigInt(registeredAt), status }),
    },
    reputationContract: {
      getReputation: async () => ({ externalScore: BigInt(externalScore) }),
      getTotalScore: async () => BigInt(total),
    },
  };
}

test('getAgentScore: returns the external part, not the total', async () => {
  // The laundering guard. A counterparty sitting on 100 points of self-generated
  // volume vouches for nothing.
  chain.init(CFG, { provider: makeFakeProvider(1), ...makeStandingContracts({ externalScore: 0, total: 100 }) });
  assert.equal(await chain.getAgentScore('0xPayer'), 0);
});

test('getAgentScore: external standing counts, up to the matured total', async () => {
  chain.init(CFG, { provider: makeFakeProvider(1), ...makeStandingContracts({ externalScore: 20, total: 60 }) });
  assert.equal(await chain.getAgentScore('0xPayer'), 20);
});

test('getAgentScore: capped by the matured total, so linked standing is not instantly spendable', async () => {
  // An identity cannot link an 8004 history and propagate it the same epoch: maturity
  // still applies, and a handover restarts it.
  chain.init(CFG, { provider: makeFakeProvider(1), ...makeStandingContracts({ externalScore: 25, total: 4 }) });
  assert.equal(await chain.getAgentScore('0xPayer'), 4);
});

test('getAgentScore: every read is made at the block it is given, and at the latest without one', async () => {
  // The epoch reads standings at the day's snapshot block, where they cannot change, and keeps them for
  // the day. A read that went to the latest block instead would be cached as the snapshot's.
  const asked = [];
  const note = (name, value) => async (...args) => {
    const last = args[args.length - 1];
    asked.push([name, last && typeof last === 'object' ? last.blockTag : 'latest']);
    return value;
  };
  chain.init(CFG, {
    provider: makeFakeProvider(1),
    identityContract: {
      computeDidHash: async () => '0xdeadbeef',
      getIdentity: note('getIdentity', { registeredAt: 1n, status: 0 }),
    },
    reputationContract: {
      getReputation: note('getReputation', { externalScore: 20n }),
      getTotalScore: note('getTotalScore', 60n),
    },
  });
  assert.equal(await chain.getAgentScore('0xPayer', 4242), 20);
  assert.deepEqual(asked.sort(), [['getIdentity', 4242], ['getReputation', 4242], ['getTotalScore', 4242]]);
  asked.length = 0;
  await chain.getAgentScore('0xPayer');
  assert.deepEqual(asked.sort(), [['getIdentity', 'latest'], ['getReputation', 'latest'], ['getTotalScore', 'latest']]);
});

test('getAgentScore: an unregistered counterparty has no standing', async () => {
  chain.init(CFG, { provider: makeFakeProvider(1), ...makeStandingContracts({ registeredAt: 0, externalScore: 25, total: 90 }) });
  assert.equal(await chain.getAgentScore('0xStranger'), 0);
});

test('getAgentScore: a slashed counterparty has no standing', async () => {
  chain.init(CFG, { provider: makeFakeProvider(1), ...makeStandingContracts({ status: chain.STATUS_SLASHED, externalScore: 25, total: 90 }) });
  assert.equal(await chain.getAgentScore('0xSlashed'), 0);
});

test('getAgentScore: an error that is not the node\'s reads as no standing, never throws', async () => {
  // A failure about the counterparty or the question, not about reaching the node, has always
  // meant no standing. One such payer costs a factor, not the epoch.
  chain.init(CFG, {
    provider: makeFakeProvider(1),
    identityContract: { computeDidHash: async () => { throw new Error('rpc down'); }, getIdentity: async () => ({}) },
    reputationContract: { getReputation: async () => ({}), getTotalScore: async () => 0n },
  });
  assert.equal(await chain.getAgentScore('0xUnreachable'), 0);
});

// A failure of the node is not "no standing". Read as zero it lowers the score this oracle proposes,
// and the checker, whose own reads succeeded, records a divergence against an honest primary. So a
// throttled or dropped read is retried, and when it still fails the call rejects and the caller skips
// the agent for this epoch.

test('getAgentScore: a throttled read is retried and the standing comes back', async () => {
  let calls = 0;
  chain.init(CFG, {
    provider: makeFakeProvider(1),
    identityContract: {
      computeDidHash: async () => '0xdeadbeef',
      getIdentity: async () => {
        if (++calls < 2) throw Object.assign(new Error('429 too many requests'), { code: 'SERVER_ERROR' });
        return { registeredAt: 1n, status: 0 };
      },
    },
    reputationContract: {
      getReputation: async () => ({ externalScore: 20n }),
      getTotalScore: async () => 60n,
    },
  });
  assert.equal(await chain.getAgentScore('0xPayer'), 20, 'the real standing, not zero');
  assert.equal(calls, 2);
});

test('getAgentScore: a node that keeps failing is not no standing, it rejects', async () => {
  let calls = 0;
  chain.init(CFG, {
    provider: makeFakeProvider(1),
    identityContract: {
      computeDidHash: async () => '0xdeadbeef',
      getIdentity: async () => { calls++; throw Object.assign(new Error('boom'), { code: 'SERVER_ERROR' }); },
    },
    reputationContract: { getReputation: async () => ({}), getTotalScore: async () => 0n },
  });
  await assert.rejects(() => chain.getAgentScore('0xPayer'), /boom/);
  assert.equal(calls, 4, 'retried to the attempt cap first');
});

test('isTransientReadError: the node\'s failures, and only those', () => {
  const callException = (data) => Object.assign(new Error('x'), { code: 'CALL_EXCEPTION', data });
  for (const err of [
    new Error('429 too many requests'), new Error('rate limit exceeded'), new Error('connect ETIMEDOUT'),
    Object.assign(new Error('x'), { code: 'SERVER_ERROR' }), Object.assign(new Error('x'), { code: 'NETWORK_ERROR' }),
    Object.assign(new Error('x'), { code: 'TIMEOUT' }), callException(null), callException(undefined),
  ]) assert.equal(chain.isTransientReadError(err), true, String(err.code || err.message));
  for (const err of [
    callException('0x08c379a0'), new TypeError('bad argument'), new Error('rpc down'), Object.assign(new Error('x'), { code: 'BAD_DATA' }),
  ]) assert.equal(chain.isTransientReadError(err), false, String(err.code || err.message));
});

// Throttling is not a failure to propose, and must not be counted as one.
//
// A rate-limited eth_sendRawTransaction arrives as an ethers wrapper whose message is a
// wall of JSON-RPC payload, and it fell past isSlotTaken into the generic branch. So the
// counter that should mean "something is wrong with this operator" also counted "the RPC
// provider said slow down", and the log line was unreadable. The checker's logs show this
// happening on a live operator, so the distinction is not hypothetical.
//
// Writes are deliberately not retried here: proposeScore and finalizeScore race other
// parties for one slot. This only classifies the error; it does not resend anything.
test('isRateLimited: recognises a throttled send without matching real failures', () => {
  // Shape ethers actually produces, from the checker's own logs.
  const coalesced = new Error(
    'could not coalesce error (error={ "code": -32005, "message": "rate limit exceeded" }, ' +
    'payload={ "method": "eth_sendRawTransaction" }, code=UNKNOWN_ERROR, version=6.17.0)'
  );
  assert.equal(chain.isRateLimited(coalesced), true, 'the -32005 wall of text is throttling');
  assert.equal(chain.isRateLimited({ error: { code: -32005 } }), true, 'or a structured code');
  assert.equal(chain.isRateLimited(new Error('429 Too Many Requests')), true);
  assert.equal(chain.isRateLimited(new Error('rate limit exceeded')), true);

  // Must not swallow anything meaningful.
  assert.equal(chain.isRateLimited(null), false);
  assert.equal(chain.isRateLimited(new Error('execution reverted: ScoreAlreadyPending')), false);
  assert.equal(chain.isRateLimited(new Error('insufficient funds for gas')), false);
  assert.equal(chain.isRateLimited(new Error('nonce too low')), false);
});

test('isRateLimited and isSlotTaken do not overlap', () => {
  const taken = new Error('execution reverted: ScoreAlreadyPending');
  assert.equal(chain.isSlotTaken(taken), true);
  assert.equal(chain.isRateLimited(taken), false);
});

// An epoch's per-agent steps, /score and /evidence each read the chain's clock one round trip at a time.
test('getLatestBlockTimestamp reuses a reading up to maxAgeMs old, and reads afresh without one', async () => {
  let reads = 0;
  chain.init(CFG, {
    provider: { getBlock: async (tag) => { assert.equal(tag, 'latest'); reads += 1; return { timestamp: 1000 + reads }; } },
    identityContract: makeFakeIdentityContract({ events: [] }),
    reputationContract: makeFakeReputationContract(),
  });
  assert.equal(await chain.getLatestBlockTimestamp(), 1001);
  assert.equal(await chain.getLatestBlockTimestamp({ maxAgeMs: 5_000 }), 1001, 'a reading under 5 s old is reused');
  assert.equal(reads, 1);
  assert.equal(await chain.getLatestBlockTimestamp(), 1002, 'without maxAgeMs the chain is read');
  assert.equal(reads, 2);
});

// The checker's node answers a burst with HTTP 429 and -32005. ethers used to retry that inside each try, for minutes;
// since rpc-provider.js stopped it, four tries over 3.5 s left 2 to 4 agents an hourly epoch unread (16 November 2026).
const throttled429 = () => Object.assign(
  new Error('server response 429 Too Many Requests (responseBody="{\\"jsonrpc\\":\\"2.0\\",\\"error\\":{\\"code\\":-32005,\\"message\\":\\"rate limit exceeded\\"}}")'),
  { code: 'SERVER_ERROR' },
);

test('readWithBackoff: a refusal for the rate limit is tried on a longer schedule, its waits jittered and capped', async () => {
  const waits = [];
  let calls = 0;
  const out = await chain.readWithBackoff('x', async () => {
    if (++calls < 7) throw throttled429();
    return 'read';
  }, 4, undefined, { pause: async (ms) => { waits.push(ms); }, random: () => 1 });
  assert.equal(out, 'read');
  assert.equal(calls, 7);
  assert.deepEqual(waits, [500, 1000, 2000, 4000, 8000, 8000], 'doubling to 8 s');
  const low = [];
  let tries = 0;
  await chain.readWithBackoff('x', async () => { if (++tries < 3) throw throttled429(); return 1; },
    4, undefined, { pause: async (ms) => { low.push(ms); }, random: () => 0 });
  assert.deepEqual(low, [250, 500], 'each wait at least half its step');
});

test('readWithBackoff: a rate limit nested as -32005 counts, and the longer schedule still ends', async () => {
  let calls = 0;
  const nested = () => Object.assign(new Error('missing revert data'), { code: 'CALL_EXCEPTION', data: null, info: { error: { code: -32005, message: 'rate limit exceeded' } } });
  await assert.rejects(
    chain.readWithBackoff('x', async () => { calls += 1; throw nested(); }, 4, undefined, { pause: async () => {} }),
    /missing revert data/,
  );
  assert.equal(calls, 7, 'seven tries, then the failure');
  let other = 0;
  await assert.rejects(
    chain.readWithBackoff('x', async () => { other += 1; throw Object.assign(new Error('boom'), { code: 'SERVER_ERROR' }); }, 4, undefined, { pause: async () => {} }),
    /boom/,
  );
  assert.equal(other, 4, 'any other failure keeps its four tries');
});
