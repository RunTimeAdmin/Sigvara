'use strict';

// The identity registry's stake view can be repointed (SigvaraIdentity.setStakeView, which logs StakeViewSet), as Arc
// testnet's will be when its stake moves to a new staking contract (docs/adr/0015-agent-stake-in-usdc.md, section 7,
// step 4). These pin how the oracle reads bonds across that: a reviewer's bond at a past snapshot through the view that
// block had, and a repointing seen in the bond logs, after which the head's view is read again and every agent's bond
// is read again.

const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { ethers } = require('ethers');
const chain = require('./chain');

const IDENTITY = '0x0000000000000000000000000000000000000001';
const OLD = '0x00000000000000000000000000000000000000a1';
const NEW = '0x00000000000000000000000000000000000000b2';
const REVIEWER = '0x0000000000000000000000000000000000000042';
const DID = '0x' + '42'.repeat(32);
const NEW_DEPLOYED = 450; // the new staking contract has code from this block
const SWITCH_BLOCK = 500; // setStakeView(NEW)

const STAKE_VIEW_SET = ethers.id('StakeViewSet(address)');
const DEPOSITED = ethers.id('StakeDeposited(bytes32,address,uint256)');
const word = (address) => ethers.zeroPadValue(address, 32);

// The two staking contracts: the old one holds the reviewer's bond, the new one holds none yet. A read of the new one at
// a block before it existed fails, as a call to an address with no code does.
function stakingContracts(asked) {
  const bonded = { [OLD]: true, [NEW]: false };
  return (address) => ({
    getAddress: async () => address,
    hasMinimumStake: async (_didHash, overrides) => {
      const block = overrides?.blockTag;
      asked.push([address, block ?? 'head']);
      if (address === NEW && block !== undefined && block < NEW_DEPLOYED) {
        throw new Error('could not decode result data (value="0x")');
      }
      return bonded[address];
    },
  });
}

function setUp(state, asked, logs = [], makeStakeView = stakingContracts(asked)) {
  const provider = {
    getLogs: async ({ address, topics, fromBlock, toBlock }) => logs.filter((l) =>
      l.address === address && topics[0].includes(l.topics[0]) && l.blockNumber >= fromBlock && l.blockNumber <= toBlock),
  };
  const identityContract = {
    stakeView: async (overrides) => ((overrides?.blockTag ?? state.head) >= SWITCH_BLOCK ? NEW : OLD),
    computeDidHash: async () => DID,
    getIdentity: async () => ({ operator: '0x0000000000000000000000000000000000000077', status: 0n, registeredAt: 1_700_000_000n }),
  };
  chain.init({ rpcUrl: 'unused', identityAddress: IDENTITY, reputationAddress: '0x0000000000000000000000000000000000000002', logChunkSize: 2000 }, {
    provider, wallet: provider, identityContract, reputationContract: { getTotalScore: async () => 60n },
    makeStakeView,
  });
}

beforeEach(() => {
  chain.reset();
});

test('a reviewer standing at a snapshot before the repointing reads the view that block had', async () => {
  const asked = [];
  setUp({ head: 600 }, asked);
  const before = await chain.getReviewerStanding(REVIEWER, 400);
  assert.equal(before.bonded, true, 'the old staking contract held its bond at block 400');
  assert.deepEqual(asked, [[OLD, 400]], 'and only the view of block 400 was asked, not the one at the head');

  const after = await chain.getReviewerStanding(REVIEWER, 600);
  assert.equal(after.bonded, false, 'at block 600 the new contract holds no bond for it yet');
  assert.deepEqual(asked.at(-1), [NEW, 600]);
});

test('a repointing in the bond logs counts as a change for every agent, and the head view is read again', async () => {
  const asked = [];
  const state = { head: 490 };
  setUp(state, asked, [{ address: IDENTITY, blockNumber: SWITCH_BLOCK, topics: [STAKE_VIEW_SET, word(NEW)] }]);
  assert.equal(await chain.isBonded(DID), true, 'before the switch the head view is the old contract');

  state.head = 520;
  const changes = await chain.readBondChanges(480, 520);
  assert.equal(changes.minimumChanged, true, 'a new view can move every bond at once, as a new minimum does');
  assert.equal(changes.agents.size, 0, "the log's indexed address is the view, not an agent");
  assert.equal(await chain.isBonded(DID), false, 'and the head view is now the new contract');
  assert.deepEqual(asked.map(([address]) => address), [OLD, NEW]);
});

test('without a repointing, a deposit names its agent and the head view stays', async () => {
  const asked = [];
  const agent = '0x' + 'ab'.repeat(32);
  setUp({ head: 400 }, asked, [
    { address: OLD, blockNumber: 300, topics: [DEPOSITED, agent, word('0x0000000000000000000000000000000000000077')] },
  ]);
  const changes = await chain.readBondChanges(200, 400);
  assert.equal(changes.minimumChanged, false);
  assert.deepEqual([...changes.agents], [agent]);
  assert.equal(await chain.isBonded(DID), true);
  assert.deepEqual(asked, [[OLD, 'head']]);
});

// On 1 January 2027 one batch of ten bond reads failed on the primary. All ten agents had no bond, were taken for
// bonded, and went on to a finalize the contract refused.
test('a bond read the node refuses for its rate limit is asked again, not taken for a bond', async () => {
  let reads = 0;
  setUp({ head: 600 }, [], [], () => ({
    hasMinimumStake: async () => {
      if (++reads === 1) throw Object.assign(new Error('429 Too Many Requests'), { code: 'SERVER_ERROR' });
      return false;
    },
  }));
  assert.equal(await chain.isBonded(DID), false);
  assert.equal(reads, 2);
});

test('a bond that cannot be read still leaves the decision to the contract', async () => {
  setUp({ head: 600 }, [], [], () => ({
    hasMinimumStake: async () => { throw new Error('could not decode result data (value="0x")'); },
  }));
  assert.equal(await chain.isBonded(DID), true);
});
