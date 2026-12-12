# Quickstart: Register Your First Agent

This guide takes you from zero to a registered, reputation-tracked AI agent on **Arc testnet** (chain ID `5042002`) in about 10 minutes. For deploy / RPC details see [Arc](arc.md).

## Prerequisites

- Node.js 18+
- A wallet with Arc testnet USDC ([faucet](https://faucet.circle.com))
- At least 5 USDC on Arc testnet for the stake: the same faucet pays it (see below)

## 1. Install the SDK

```bash
npm install @sigvara/protocol-sdk ethers
```

## 2. Set up your environment

```bash
# .env
OPERATOR_PRIVATE_KEY=0x...      # needs Arc testnet USDC for gas and for the stake
RPC_URL=https://rpc.testnet.arc.io
```

Testnet contract addresses (Arc testnet, chain ID `5042002` — from `deployments/5042002.json`):

```
IDENTITY_ADDRESS=0x7e3aFC532eE5d922ab3cc3FFb510c7C8151477Dd
REPUTATION_ADDRESS=0x6603C96275e85F724Cdf74666b399365e4cA29ed
STAKING_ADDRESS=0xf608922C76Ba5a93CE2B233310cE8DcE23A359C3
STAKE_TOKEN=0x3600000000000000000000000000000000000000   # USDC, 6 decimals
```


## 3. Check your testnet USDC

Since 12 December 2026 the testnet stake is USDC, as it will be on mainnet. Get it from the [Circle faucet](https://faucet.circle.com); the staking contract's `minimumStake` is 5 USDC.

```typescript
import { ethers } from 'ethers';

const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
const signer = new ethers.Wallet(process.env.OPERATOR_PRIVATE_KEY, provider);

const usdc = new ethers.Contract(
  '0x3600000000000000000000000000000000000000',  // STAKE_TOKEN
  ['function balanceOf(address) view returns (uint256)'],
  signer
);

const balance = await usdc.balanceOf(signer.address);
console.log('USDC balance:', ethers.formatUnits(balance, 6));
```

## 4. Generate an Ed25519 keypair

The agent's cryptographic identity. Store the private key securely — it cannot be recovered.

```typescript
import { SigvaraAgent } from '@sigvara/protocol-sdk';

// The agent address can differ from the operator address.
// Often it IS the operator address on testnet.
const agentAddress = signer.address;

const { agent, privateKey } = SigvaraAgent.generate({
  agentAddress,
  chainId: 5042002,
});

console.log('DID:', agent.did);
// → did:sigvara:5042002:0x...

console.log('Ed25519 private key (store this):', privateKey);
```

## 5. Register on-chain, then post the bond

Registration comes first, then the bond activates the agent.

Two things to know. The agent address has to sign for its own registration, which is
what stops anyone claiming an address they do not control and choosing the key
verifiers will check against it. And registration alone leaves the agent
`PendingBond`: it is not Active and not scoreable until a deposit
carries it over `minimumStake`. That deposit is what activates it.

```typescript
import { registerAgent, depositStake } from '@sigvara/protocol-sdk';

const minStake = ethers.parseUnits('5', 6); // minimumStake on testnet, 5 USDC

// agentSigner proves control of agentAddress. Here the agent address IS the operator
// wallet (step 4), so the same signer does both jobs. When they differ, pass a signer
// for the agent address instead — or `{ signature }` and sign elsewhere, which is how
// an HSM, a Safe or any ERC-1271 contract agent registers.
const agentSigner = signer;

const { didHash, txHash } = await registerAgent(
  signer,
  agentAddress,
  agent.publicKeyBytes32,
  IDENTITY_ADDRESS,
  { agentSigner },
);
console.log('didHash:', didHash);
console.log('tx:', `https://explorer.testnet.arc.io/tx/${txHash}`);

const bond = await depositStake(signer, didHash, minStake, STAKING_ADDRESS);
console.log('bond tx:', bond.txHash, bond.approveTxHash ? '(approval sent first)' : '');
```

The oracle starts tracking the agent when it reads the bond: an agent's evidence starts at its first bond, so a payment made before the bond does not count ([ADR 0013](adr/0013-evidence-starts-at-the-first-bond.md)). Bond right after registering. The first score will be low (tenure=0, no payments yet) and grows only as verified, paid work accrues (see the [Reputation Model](reputation-model.md)).

## 6. Verify registration

```typescript
import { SigvaraVerifier } from '@sigvara/protocol-sdk';

const verifier = new SigvaraVerifier({
  rpcUrl: process.env.RPC_URL,
  addresses: { identity: IDENTITY_ADDRESS, reputation: REPUTATION_ADDRESS, staking: STAKING_ADDRESS },
  chainId: 5042002,
});

const identity = await verifier.getIdentity(agent.did);
console.log('Status:', identity.status);   // prints 0, which is AgentStatus.Active
console.log('Registered at (unix time):', identity.registeredAt);

const { total } = await verifier.getReputation(agent.did);
console.log('Reputation score:', total);   // → 0 until the first epoch finalizes
```

Two reasons that reads 0 at first. The oracle has to run an epoch and the proposed score
has to clear its challenge window before anything is finalized. And `total` is the
*matured* score, which climbs toward the earned one over days rather than landing at
once — `getEarnedScore` on the contract shows the raw figure. A freshly bonded agent with no
work earns 5, the community baseline, and spends it gradually.

## 7. Sign a challenge (agent-to-agent authentication)

This is how your agent proves its identity to another agent without a central authority.

```typescript
// Your agent (the prover) — loaded from stored private key
const myAgent = new SigvaraAgent({
  privateKey: process.env.AGENT_ED25519_SEED,
  agentAddress,
  chainId: 5042002,
});

// Peer agent (the verifier) issues a challenge. It names myAgent as the prover and
// peerAgent as the audience, so the response proves "I am talking to you" and cannot be
// relayed on to a third agent.
const challenge = peerAgent.issueChallenge(myAgent.did);

// Sign the challenge payload with your Ed25519 key, saying who you mean to prove yourself to. It
// refuses a challenge addressed to anyone else, so a verifier cannot hand you one meant for a third party
// and collect a signature it can present there.
const signature = myAgent.signChallengeFor(challenge.payload, peerAgent.did);

// Peer verifies: resolves pubkey from chain, checks signature, status + reputation.
// The expected audience is required: it is what makes a relayed response fail.
const valid = await verifier.verifySignature(
  myAgent.did, challenge.payload, signature, 300, peerAgent.did,
);
// meetsThreshold reads the score only, so a suspended agent still passes it: check status too.
const trusted = (await verifier.isActive(myAgent.did)) && (await verifier.meetsThreshold(myAgent.did, 40));

console.log('Signature valid:', valid);
console.log('Active, with 40 points or more:', trusted);
```

The 40 in this example is a placeholder. A score below roughly 60 says little on its own, so read
[what a fake score costs](whitepaper.md#53-what-a-fake-score-costs) before you pick a number, and
[sigvara.xyz/status](https://sigvara.xyz/status) for how the scores spread today.

`signChallengeFor` is in 1.0.0-alpha.10 and later. On alpha.9 call `signChallenge`, after
checking yourself that the payload names the verifier you mean to prove yourself to. From
1.0.0-alpha.12 the agent's `signChallenge` is gone: it throws and names `signChallengeFor`.

`verifySignature` requires the audience from 1.0.0-alpha.11. On alpha.10 and earlier, leaving it
out compiled and skipped the check of who the agent had signed for.

## 8. Wire up CounterAudit (optional but recommended)

If you're using [CounterAudit](https://counteraudit.io) to audit your agent's actions, pass `agent_did` in every ingest call. CounterAudit will enrich each sealed packet with the agent's live on-chain identity and reputation score.

```typescript
await fetch('https://api.counteraudit.io/v1/audit/ingest', {
  method: 'POST',
  headers: {
    'Content-Type': 'application/json',
    'Authorization': `Bearer ${CA_API_KEY}`,
  },
  body: JSON.stringify({
    connector_id: 'my-agent',
    agent_did: myAgent.did,
    raw_event: {
      action: 'tool_call',
      tool: 'web_search',
      query: 'latest AI safety papers',
      result_count: 10,
    },
  }),
});
```

The sealed packet will contain `agent_reputation_score`, `agent_identity_status`, `agent_identity_verified`, and related fields — frozen at the moment of the action.

---

## Next steps

- [Arc](arc.md) — RPC, deploy, oracle wiring
- [CounterAudit Integration Guide](counteraudit-integration.md) — full setup and field reference
- [AI Framework Integration](ai-frameworks.md) — LangChain, AutoGen, CrewAI patterns
- [Reputation Model](reputation-model.md) — how your score grows over time
- [Ecosystem Overview](ecosystem.md) — the full protocol picture
