'use strict';

// The publisher's policy signer (signer.js) and the authentication between them (signer-auth.js).

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const net = require('net');
const path = require('path');
const { ethers } = require('ethers');
const { HEADER, authHeader, authProblem } = require('./signer-auth');
const { createPolicy, createSigner, createServer, signedRecord, privateFile, readConfig, main } = require('./signer');
const { remoteSigner } = require('./publisher');
const { encodeCall } = require('./validation');
const { feedbackFile, encodeFeedback } = require('./publisher-policy');
const { agentWalletTypedData, requestSignature } = require('./agent-wallet');

const SECRET = 'cd'.repeat(32);
const REP = '0x8004B663056A597Dffe9eCcC1965A193B7388713';
const ID = '0x8004A818BFB912233c491871b3d84c89A494BD9e';
const OWNER = '0x18CBcE50390f5f6ebe4E20Fc17833F25c8D94811';
const CHAIN = 5042002;
const NOW = 1_793_740_000;
const iface = new ethers.Interface([
  'function giveFeedback(uint256 agentId, int128 value, uint8 valueDecimals, string tag1, string tag2, string endpoint, string feedbackURI, bytes32 feedbackHash)',
  'function revokeFeedback(uint256 agentId, uint64 feedbackIndex)',
  'function transfer(address to, uint256 amount)',
]);

// ---- authentication -------------------------------------------------------------------

test('authProblem: the right MAC on the same body, once, inside the window', () => {
  const seen = new Map();
  const body = '{"a":1}';
  const h = authHeader(SECRET, body, 1000);
  assert.equal(authProblem(SECRET, h, body, 1010, seen), null);
  assert.match(authProblem(SECRET, h, body, 1011, seen), /already seen/, 'a replay is refused');
  assert.match(authProblem(SECRET, authHeader(SECRET, body, 1000), '{"a":2}', 1010, new Map()), /does not match/, 'a changed body is refused');
  assert.match(authProblem('ef'.repeat(32), authHeader(SECRET, body, 1000), body, 1010, new Map()), /does not match/, 'another secret is refused');
  assert.match(authProblem(SECRET, authHeader(SECRET, body, 1000), body, 1100, new Map()), /too old/);
  assert.match(authProblem(SECRET, undefined, body, 1000, new Map()), /no or malformed/);
});

// ---- the policy -----------------------------------------------------------------------

const KEY = ethers.Wallet.createRandom();
const policy = createPolicy({
  address: KEY.address, chainId: CHAIN, reputationRegistry: REP, identityRegistry: ID, agentId: '897764', agentOwner: OWNER,
  maxGas: 400_000n, maxFeeWei: 50n * 10n ** 9n,
});
const CHAIN_NOW = { pendingNonce: 4, time: NOW };
const FILE = Buffer.from('{"value":47}');
const DATA = `data:application/json;base64,${FILE.toString('base64')}`;
const HASH = ethers.keccak256(FILE);
const post = (o = {}) => iface.encodeFunctionData('giveFeedback', [
  o.agentId ?? 7, o.value ?? 47, o.decimals ?? 0, o.tag1 ?? 'sigvara', o.tag2 ?? 'score', o.endpoint ?? '', o.uri ?? DATA, o.hash ?? HASH,
]);
const tx = (o = {}) => ({
  from: KEY.address, to: REP, data: post(), nonce: '0x4', gas: '0x2bf20', chainId: ethers.toQuantity(CHAIN), value: '0x0', type: '0x2',
  maxFeePerGas: ethers.toQuantity(20n * 10n ** 9n), maxPriorityFeePerGas: ethers.toQuantity(10n ** 9n), ...o,
});
const wallet = (o = {}) => {
  const typed = agentWalletTypedData({ chainId: CHAIN, registry: ID, agentId: 897764, newWallet: KEY.address, owner: OWNER, deadline: NOW + 240 });
  return { ...typed, ...o, message: { ...typed.message, ...(o.message ?? {}) }, domain: { ...typed.domain, ...(o.domain ?? {}) } };
};

test('policy: a sigvara/score post and a revoke on the Reputation Registry, at the next nonce, are allowed', () => {
  assert.equal(policy.transaction(tx(), CHAIN_NOW), null);
  assert.equal(policy.transaction(tx({ data: iface.encodeFunctionData('revokeFeedback', [7, 1]) }), CHAIN_NOW), null);
  assert.equal(policy.transaction(tx({ data: post({ value: 0 }) }), CHAIN_NOW), null, 'a zero after a slash');
});

test('policy: anything else is refused, each for its own reason', () => {
  const refused = {
    'from is not': tx({ from: ethers.Wallet.createRandom().address }),
    'only calls to the ERC-8004 Reputation Registry': tx({ to: ID }),
    'no value': tx({ value: '0x1' }),
    'only type-2': [tx({ type: '0x0' }), tx({ type: '0x4' })],
    'no access list or authorization': [tx({ authorizationList: [{ address: REP }] }), tx({ accessList: [{ address: REP, storageKeys: [] }] })],
    'only chain': tx({ chainId: '0x1' }),
    'gas above': tx({ gas: ethers.toQuantity(500_000) }),
    'fee above the cap': tx({ maxFeePerGas: ethers.toQuantity(60n * 10n ** 9n) }),
    'priority fee above the fee': tx({ maxPriorityFeePerGas: ethers.toQuantity(30n * 10n ** 9n) }),
    'only the next nonce': [tx({ nonce: '0x5' }), tx({ nonce: '0x100000' }), tx({ nonce: undefined })],
    'only giveFeedback or revokeFeedback': tx({ data: iface.encodeFunctionData('transfer', [OWNER, 1]) }),
    'not exactly one call': tx({ data: `${post()}00` }),
    'tagged sigvara/score': tx({ data: post({ tag1: 'starred' }) }),
    'a value of 0 to 100': [tx({ data: post({ value: 101 }) }), tx({ data: post({ value: -1 }) }), tx({ data: post({ decimals: 2 }) })],
    'no endpoint': tx({ data: post({ endpoint: 'https://x' }) }),
    'only a data: feedback URI': tx({ data: post({ uri: 'https://example.com/f.json' }) }),
    'does not hold JSON': tx({ data: post({ uri: 'data:application/json;base64,bm90IGpzb24=' }) }),
    'a feedback hash of the file it comes with': tx({ data: post({ hash: ethers.ZeroHash }) }),
  };
  for (const [reason, cases] of Object.entries(refused)) {
    for (const t of [cases].flat()) assert.match(String(policy.transaction(t, CHAIN_NOW)), new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), reason);
  }
});

test('policy: only a current AgentWalletSet for agent 897764, naming this signer, for the registration\'s owner', () => {
  assert.equal(policy.typedData(KEY.address, wallet(), CHAIN_NOW), null);
  const refused = {
    'only agent 897764': wallet({ message: { agentId: '1' } }),
    'only this signer as the new wallet': wallet({ message: { newWallet: OWNER } }),
    "only for the registration's owner": wallet({ message: { owner: '0x000000000000000000000000000000000000dEaD' } }),
    'only a deadline within': [wallet({ message: { deadline: String(NOW + 301) } }), wallet({ message: { deadline: String(NOW - 1) } }), wallet({ message: { deadline: '99999999999' } })],
    'only the ERC-8004 Identity Registry': [wallet({ domain: { verifyingContract: REP } }), wallet({ domain: { chainId: 1 } })],
    'a domain of name, version, chainId and verifyingContract only': wallet({ domain: { salt: ethers.ZeroHash } }),
    'only AgentWalletSet': wallet({ primaryType: 'Permit' }),
  };
  for (const [reason, cases] of Object.entries(refused)) {
    for (const t of [cases].flat()) assert.match(String(policy.typedData(KEY.address, t, CHAIN_NOW)), new RegExp(reason.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), reason);
  }
  assert.match(String(policy.typedData(OWNER, wallet(), CHAIN_NOW)), /not 0x/, 'another signer');
});

test('walletMessage: what is signed is rebuilt from the checked values', () => {
  const { domain, message } = policy.walletMessage(wallet({ message: { extra: 'x' } }));
  assert.deepEqual(Object.keys(domain).sort(), ['chainId', 'name', 'verifyingContract', 'version']);
  assert.deepEqual(Object.keys(message).sort(), ['agentId', 'deadline', 'newWallet', 'owner']);
  assert.equal(message.deadline, BigInt(NOW + 240));
});

test('signedRecord: an hour\'s window, kept across a restart', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigvara-signer-'));
  try {
    const file = path.join(dir, 'state.json');
    const r = signedRecord(file);
    r.add(1000);
    r.add(2000);
    assert.equal(signedRecord(file).since(2100), 2, 'a new process reads what the old one signed');
    assert.equal(signedRecord(file).since(4601), 1, 'the first is more than an hour old');
    assert.equal(signedRecord(file).since(5601), 0);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

// ---- the server, with the publisher and agent-wallet.js as its clients ------------------

async function serve({ allowFrom = new Set(['127.0.0.1']), maxPerHour = 60, warmup = 0, pendingNonce = 4, chain = null, said = undefined, signPolicy = policy } = {}) {
  const logs = [];
  const state = { pendingNonce };
  const handler = createSigner({
    wallet: KEY, policy: signPolicy, secret: SECRET, allowFrom, maxPerHour, chainId: CHAIN, warmup, record: signedRecord(null), log: (l) => logs.push(l),
    chain: chain ?? (async () => ({ pendingNonce: state.pendingNonce, time: Math.floor(Date.now() / 1000) })),
    ...(said ? { said } : {}),
  });
  const server = createServer(handler, allowFrom);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  return { url: `http://127.0.0.1:${port}`, port, logs, state, close: () => new Promise((r) => server.close(r)) };
}

function fakeProvider(s) {
  const broadcast = [];
  return {
    broadcast,
    getFeeData: async () => ({ maxFeePerGas: 20n * 10n ** 9n, maxPriorityFeePerGas: 10n ** 9n }),
    estimateGas: async () => 150_000n,
    getTransactionCount: async () => s.state.pendingNonce,
    // Each transaction that lands moves the account's nonce on, as the chain does.
    broadcastTransaction: async (raw) => { broadcast.push(raw); s.state.pendingNonce += 1; return { hash: ethers.Transaction.from(raw).hash }; },
    getTransactionReceipt: async () => ({ status: 1 }),
  };
}

const client = (s, provider) => remoteSigner({ url: s.url, secret: SECRET, publisher: KEY.address, provider, chainId: CHAIN, to: REP, maxFeeWei: 50n * 10n ** 9n, maxGas: 400_000n });

test('the publisher signs a revoke and a post through it, and agent-wallet.js gets the AgentWalletSet signature', async () => {
  const s = await serve();
  try {
    const provider = fakeProvider(s);
    const signer = client(s, provider);
    assert.equal(await signer.address(), KEY.address);
    await signer.send('revoke', 7, [7, 1]);
    await signer.send('post', 7, [7, 47, 0, 'sigvara', 'score', '', DATA, HASH]);
    assert.equal(provider.broadcast.length, 2);
    assert.deepEqual(provider.broadcast.map((raw) => ethers.Transaction.from(raw).nonce), [4, 5]);

    const now = Math.floor(Date.now() / 1000);
    const typed = agentWalletTypedData({ chainId: CHAIN, registry: ID, agentId: 897764, newWallet: KEY.address, owner: OWNER, deadline: now + 240 });
    const signature = await requestSignature(s.url, typed, SECRET);
    assert.equal(ethers.verifyTypedData(typed.domain, typed.types, typed.message, signature), KEY.address);
    assert.ok(s.logs.some((l) => /signed giveFeedback agent 7 value 47 nonce 5/.test(l)));
  } finally {
    await s.close();
  }
});

test('a request without the secret is turned away, and a stranger\'s connection is dropped before it is read', async () => {
  const s = await serve();
  try {
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_accounts', params: [] });
    assert.equal((await fetch(s.url, { method: 'POST', body })).status, 401);
    assert.equal((await fetch(s.url, { method: 'POST', body, headers: { [HEADER]: authHeader('ef'.repeat(32), body) } })).status, 401);
  } finally {
    await s.close();
  }
  const closed = await serve({ allowFrom: new Set(['10.0.0.1']) });
  try {
    await assert.rejects(fetch(closed.url, { method: 'POST', body: '{}', headers: { [HEADER]: authHeader(SECRET, '{}') } }));
  } finally {
    await closed.close();
  }
});

test('a client that hangs up mid-body costs that request, not the signer', async () => {
  const s = await serve();
  try {
    await new Promise((resolve) => {
      const sock = net.connect(s.port, '127.0.0.1', () => {
        sock.write('POST / HTTP/1.1\r\nHost: x\r\nContent-Type: application/json\r\nContent-Length: 1000\r\n\r\n{"jsonrpc":');
        setTimeout(() => { sock.destroy(); resolve(); }, 50);
      });
    });
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(await client(s, fakeProvider(s)).address(), KEY.address, 'still answering');
  } finally {
    await s.close();
  }
});

test('it signs nothing in its first minute, since the record of used requests starts empty', async () => {
  const s = await serve({ warmup: 60 });
  try {
    await assert.rejects(client(s, fakeProvider(s)).send('revoke', 7, [7, 1]), /starting; signing from 60 s after start/);
  } finally {
    await s.close();
  }
});

// A request is accepted while its time is within MAX_SKEW_SECONDS of this clock, either side, so one sent
// just before a restart, stamped ahead of this clock, can be sent again until twice that after the restart.
// The record of requests used does not survive the restart, so the default warmup covers the whole of it.
test('by default it signs nothing until twice the allowed clock skew has passed since it started', async () => {
  const { MAX_SKEW_SECONDS } = require('./signer-auth');
  let clock = NOW;
  const allowFrom = new Set(['127.0.0.1']);
  const server = createServer(createSigner({
    wallet: KEY, policy, secret: SECRET, allowFrom, maxPerHour: 60, chainId: CHAIN, record: signedRecord(null), log: () => {},
    now: () => clock, chain: async () => ({ pendingNonce: 4, time: clock }),
  }), allowFrom);
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  try {
    clock = NOW + 2 * MAX_SKEW_SECONDS - 1;
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_signTransaction', params: [{}] });
    const res = await fetch(`http://127.0.0.1:${server.address().port}`, { method: 'POST', body, headers: { [HEADER]: authHeader(SECRET, body, clock) } });
    assert.match((await res.json()).error.message, new RegExp(`starting; signing from ${2 * MAX_SKEW_SECONDS} s after start`));
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('it signs no more than SIGNER_MAX_PER_HOUR an hour, and offers no other method', async () => {
  const s = await serve({ maxPerHour: 1 });
  try {
    const signer = client(s, fakeProvider(s));
    await signer.send('revoke', 7, [7, 1]);
    await assert.rejects(signer.send('revoke', 7, [7, 2]), /no more than 1 signatures an hour/);
    const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'eth_sendTransaction', params: [{}] });
    const res = await (await fetch(s.url, { method: 'POST', body, headers: { [HEADER]: authHeader(SECRET, body) } })).json();
    assert.match(res.error.message, /not offered/);
  } finally {
    await s.close();
  }
});

test('new-keystore writes an encrypted keystore, prints only its address, and never overwrites one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigvara-signer-'));
  try {
    const passwordFile = path.join(dir, 'password');
    fs.writeFileSync(passwordFile, 'p'.repeat(40), { mode: 0o600 });
    const keystore = path.join(dir, 'keystore.json');
    const printed = [];
    const log = console.log;
    console.log = (line) => printed.push(line);
    try {
      await main(['new-keystore', keystore], { SIGNER_PASSWORD_FILE: passwordFile });
    } finally {
      console.log = log;
    }
    assert.equal(printed.length, 1);
    const w = await ethers.Wallet.fromEncryptedJson(fs.readFileSync(keystore, 'utf8'), 'p'.repeat(40));
    assert.equal(w.address, printed[0]);
    await assert.rejects(main(['new-keystore', keystore], { SIGNER_PASSWORD_FILE: passwordFile }), /already exists/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('privateFile: a secret readable by others is refused', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'sigvara-signer-'));
  try {
    const file = path.join(dir, 'secret');
    fs.writeFileSync(file, 'x', { mode: 0o644 });
    fs.chmodSync(file, 0o644);
    if (process.platform !== 'win32') assert.throws(() => privateFile(file), /readable by others/);
    fs.chmodSync(file, 0o600);
    assert.equal(privateFile(file), file);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the policy takes what the publisher really builds', () => {
  const { uri, hash } = encodeFeedback(feedbackFile({
    chainId: CHAIN, identityRegistry: ID, agentId: 7, publisher: KEY.address, readAt: { time: NOW, block: 123 },
    spendable: 47, earned: 47, didHash: `0x${'cd'.repeat(32)}`, reputation: REP,
  }));
  assert.equal(policy.transaction(tx({ data: post({ uri, hash }) }), CHAIN_NOW), null);
  assert.match(policy.transaction(tx({ data: post({ uri, hash: ethers.id('another file') }) }), CHAIN_NOW), /a feedback hash/);
});

test('readConfig: listens on this machine alone unless told otherwise', () => {
  const base = {
    SIGNER_KEYSTORE: 'k', SIGNER_PASSWORD_FILE: 'p', SIGNER_SECRET_FILE: 's', SIGNER_ALLOW_FROM: '72.62.41.138', SIGNER_RPC_URL: 'https://r',
    SIGNER_AGENT_OWNER: OWNER, SIGNER_MAX_FEE_GWEI: '50',
  };
  assert.equal(readConfig(base).host, '127.0.0.1');
  assert.equal(readConfig({ ...base, SIGNER_HOST: '0.0.0.0' }).host, '0.0.0.0');
});

test('readConfig: a cap that does not parse is refused, not read as no cap', () => {
  const base = {
    SIGNER_KEYSTORE: 'k', SIGNER_PASSWORD_FILE: 'p', SIGNER_SECRET_FILE: 's', SIGNER_ALLOW_FROM: '72.62.41.138', SIGNER_MAX_FEE_GWEI: '50',
    SIGNER_RPC_URL: 'https://rpc.example', SIGNER_AGENT_OWNER: OWNER,
  };
  assert.equal(readConfig(base).maxPerHour, 60);
  assert.throws(() => readConfig({ ...base, SIGNER_MAX_PER_HOUR: 'lots' }), /SIGNER_MAX_PER_HOUR must be a whole number/);
  assert.throws(() => readConfig({ ...base, SIGNER_ALLOW_FROM: '' }), /SIGNER_ALLOW_FROM is required/);
  assert.throws(() => readConfig({ ...base, SIGNER_AGENT_OWNER: '' }), /SIGNER_AGENT_OWNER is required/);
});

// The signer answered a failed chain read with the provider's own message, which can hold the RPC URL and its key.
test('a failed chain read is answered "chain read failed", and logged without the RPC URL', async () => {
  const { redact } = require('./event-index');
  const { wordsOf } = require('./log-spans');
  const RPC = 'https://rpc.example.invalid/v2/very-secret-key';
  const s = await serve({
    chain: async () => { throw new Error(`request to ${RPC} failed: socket hang up`); },
    said: (err) => redact(wordsOf(err), [RPC]),
  });
  try {
    const signer = client(s, fakeProvider(s));
    await assert.rejects(signer.send('revoke', 7, [7, 1]), (err) => /chain read failed/.test(err.message) && !err.message.includes('very-secret-key'));
    assert.ok(s.logs.some((l) => l.startsWith('[signer] chain read failed')), s.logs.join(' | '));
    assert.ok(s.logs.every((l) => !l.includes('very-secret-key')), s.logs.join(' | '));
  } finally {
    await s.close();
  }
});

// ---- SigvaraValidator (docs/adr/0014) -------------------------------------------------

const VALIDATOR = '0x5157000000000000000000000000000000000002';
const viface = new ethers.Interface([
  'function answer(bytes32 requestHash, bytes32 didHash, uint8 response, string responseURI, bytes32 responseHash)',
  'function retire(bytes32 requestHash, string responseURI, bytes32 responseHash)',
  'function transferOwnership(address newOwner)',
  'function acceptOwnership()',
]);
const withValidator = createPolicy({
  address: KEY.address, chainId: CHAIN, reputationRegistry: REP, identityRegistry: ID, agentId: '897764', agentOwner: OWNER,
  maxGas: 400_000n, maxFeeWei: 50n * 10n ** 9n, validator: VALIDATOR,
});
const REQUEST = `0x${'ab'.repeat(32)}`;
const DID_HASH = `0x${'cd'.repeat(32)}`;
const answerTx = (o = {}) => tx({ to: VALIDATOR, data: viface.encodeFunctionData('answer', [REQUEST, DID_HASH, o.response ?? 47, o.uri ?? DATA, o.hash ?? HASH]), ...(o.tx ?? {}) });
const retireTx = (o = {}) => tx({ to: VALIDATOR, data: viface.encodeFunctionData('retire', [REQUEST, o.uri ?? DATA, o.hash ?? HASH]) });

test('policy: with SIGNER_VALIDATOR_ADDRESS set, an answer and a retire on SigvaraValidator are allowed too', () => {
  assert.equal(withValidator.transaction(answerTx(), CHAIN_NOW), null);
  assert.equal(withValidator.transaction(answerTx({ response: 0 }), CHAIN_NOW), null, 'a slash\'s zero');
  assert.equal(withValidator.transaction(retireTx(), CHAIN_NOW), null);
  assert.equal(withValidator.transaction(tx(), CHAIN_NOW), null, 'feedback as before');
  assert.match(String(policy.transaction(answerTx(), CHAIN_NOW)), /^only calls to the ERC-8004 Reputation Registry$/, 'without the setting, it is any other contract');
});

test('policy: on SigvaraValidator, those two calls only, each with the file it names, under the same caps', () => {
  const refused = {
    'only answer or retire on SigvaraValidator': [
      tx({ to: VALIDATOR, data: viface.encodeFunctionData('transferOwnership', [OWNER]) }),
      tx({ to: VALIDATOR, data: viface.encodeFunctionData('acceptOwnership', []) }),
      tx({ to: VALIDATOR, data: post() }),
    ],
    'only calls to the ERC-8004 Reputation Registry or SigvaraValidator': tx({ to: ID }),
    'not exactly one call': tx({ to: VALIDATOR, data: `${viface.encodeFunctionData('retire', [REQUEST, DATA, HASH])}00` }),
    'only an answer of 0 to 100': answerTx({ response: 101 }),
    'only a data: response URI': [answerTx({ uri: 'https://example.com/a.json' }), retireTx({ uri: 'ipfs://x' })],
    'a response URI that does not hold JSON': answerTx({ uri: 'data:application/json;base64,bm90IGpzb24=' }),
    'a response hash of the file it comes with': [answerTx({ hash: ethers.ZeroHash }), retireTx({ hash: ethers.ZeroHash })],
    'gas above': answerTx({ tx: { gas: ethers.toQuantity(500_000) } }),
    'no value': answerTx({ tx: { value: '0x1' } }),
    'only the next nonce': answerTx({ tx: { nonce: '0x5' } }),
  };
  for (const [reason, cases] of Object.entries(refused)) {
    for (const t of [cases].flat()) assert.ok(String(withValidator.transaction(t, CHAIN_NOW)).includes(reason), `${reason}: ${withValidator.transaction(t, CHAIN_NOW)}`);
  }
});

test('the publisher\'s validation pass signs an answer and a retire through it', async () => {
  const s = await serve({ signPolicy: withValidator });
  try {
    const provider = fakeProvider(s);
    const signer = remoteSigner({
      url: s.url, secret: SECRET, publisher: KEY.address, provider, chainId: CHAIN, to: VALIDATOR, maxFeeWei: 50n * 10n ** 9n, maxGas: 400_000n, encode: encodeCall,
    });
    await signer.send('answer', 7, [REQUEST, DID_HASH, 47, DATA, HASH]);
    await signer.send('retire', 7, [REQUEST, DATA, HASH]);
    const sent = provider.broadcast.map((raw) => ethers.Transaction.from(raw));
    assert.deepEqual(sent.map((t) => [t.to, t.nonce, viface.parseTransaction({ data: t.data }).name]), [[VALIDATOR, 4, 'answer'], [VALIDATOR, 5, 'retire']]);
    assert.ok(s.logs.some((l) => l === `[signer] signed answer request ${REQUEST} value 47 nonce 4`), s.logs.join(' | '));
    assert.ok(s.logs.some((l) => l === `[signer] signed retire request ${REQUEST} nonce 5`), s.logs.join(' | '));
  } finally {
    await s.close();
  }
});

test('readConfig: SIGNER_VALIDATOR_ADDRESS names the validator; unset, it signs for none', () => {
  const base = {
    SIGNER_KEYSTORE: 'k', SIGNER_PASSWORD_FILE: 'p', SIGNER_SECRET_FILE: 's', SIGNER_ALLOW_FROM: '127.0.0.1', SIGNER_MAX_FEE_GWEI: '50',
    SIGNER_RPC_URL: 'https://rpc.example', SIGNER_AGENT_OWNER: OWNER,
  };
  assert.equal(readConfig(base).validator, null);
  assert.equal(readConfig({ ...base, SIGNER_VALIDATOR_ADDRESS: ` ${VALIDATOR.toLowerCase()} ` }).validator, ethers.getAddress(VALIDATOR));
  assert.throws(() => readConfig({ ...base, SIGNER_VALIDATOR_ADDRESS: 'not-an-address' }));
});

// The publisher has a client for each pass. Both started their JSON-RPC ids at 0, so two asking for the
// address in the same second sent the same body, and the signer refused the second as a replay.
test('two publisher clients asking at once are not taken for a replay', async () => {
  const s = await serve();
  try {
    const feedback = client(s, fakeProvider(s));
    const answers = client(s, fakeProvider(s));
    assert.deepEqual(await Promise.all([feedback.address(), answers.address()]), [KEY.address, KEY.address]);
  } finally {
    await s.close();
  }
});
