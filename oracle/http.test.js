'use strict';

// End-to-end tests for the HTTP layer: what the listener refuses, how it meters callers, what
// a bad request costs, and what the watcher does when it cannot read the checker. The real
// index.js and watcher.js run as child processes with the chain stubbed (test-support/).

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const net = require('node:net');
const os = require('node:os');
const {
  World, startOracle, runToExit, startWatcher, webhookSink,
} = require('./test-support/oracle-harness');

const ADMIN = 'a'.repeat(64);
const AUDITOR = 'c'.repeat(64);
const DID = `0x${'ab'.repeat(32)}`;
const BACKSLASH = String.fromCharCode(92);

const FLAGGER = 'f'.repeat(64);

const ENV = {
  ORACLE_ADMIN_TOKEN: ADMIN,
  ORACLE_TOKEN_COUNTERAUDIT: AUDITOR,
  ORACLE_SCOPES_COUNTERAUDIT: 'attest',
  ORACLE_TOKEN_FLAGGER: FLAGGER,
  ORACLE_SCOPES_FLAGGER: 'flag',
};

let world;
let oracle;

before(async () => {
  world = new World();
  oracle = await startOracle({ world, env: ENV });
});

after(async () => {
  await oracle.stop();
});

const metricsText = async () => (await oracle.call('GET', '/metrics')).text;
const counter = (text, name) => Number((text.match(new RegExp(`^${name.replace(/[{}"=]/g, '\\$&')} (\\d+)`, 'm')) || [])[1]);

// ---- request targets -------------------------------------------------------------------

test('a request target that is not a canonical path is refused, and the process survives', async () => {
  const targets = [
    'GET http://[ HTTP/1.1',                 // new URL() threw on this and the process exited
    `GET //evidence/metrics HTTP/1.1`,       // read as host "evidence", path "/metrics"
    `GET //metrics HTTP/1.1`,
    `GET /evidence/../metrics HTTP/1.1`,     // collapsed by the URL parser, not by a proxy
    `GET /%2e%2e/metrics HTTP/1.1`,
    `GET /health/. HTTP/1.1`,
    'GET * HTTP/1.1',
  ];
  for (const line of targets) {
    const status = await oracle.raw(line);
    assert.match(status, / 400 /, `${line} => ${status}`);
  }
  assert.ok(oracle.alive(), 'the oracle is still running');
  const health = await oracle.call('GET', '/health');
  assert.equal(health.status, 200);
  const text = await metricsText();
  assert.ok(counter(text, 'sigvara_oracle_http_refused_total{reason="bad_target"}') >= 3, text);
});

// The watcher judges a checker that has never finished an epoch by how long it has been up, so /health has to
// say both, in these fields. This pins the contract between index.js and watcher-policy.js.
test('/health before the first epoch says so: no last epoch, a null gap, and an uptime', async () => {
  const health = (await oracle.call('GET', '/health')).body;
  assert.equal(health.lastSuccessfulEpochMs, 0);
  assert.equal(health.timeSinceLastEpochMs, null);
  assert.equal(typeof health.uptimeSeconds, 'number');
});

// A failover lands the RPC on another chain. Every epoch aborts from then on, and /health kept naming the
// chain it had last verified, the expected one, so nothing outside could tell until scoring went stale.
test('/health names the chain the node is on now, even one every epoch refuses', async () => {
  const w = new World();
  const o = await startOracle({ world: w, env: { ...ENV, EXPECTED_CHAIN_ID: '5042' } });
  const health = async () => (await o.call('GET', '/health')).body;
  try {
    while ((await health()).chainId !== 5042) await new Promise((r) => setTimeout(r, 50));
    w.set('chainId', 1);
    while ((await o.call('POST', '/epoch', undefined, ADMIN)).status !== 202) await new Promise((r) => setTimeout(r, 50));
    await o.waitForLog(/epoch aborted: EXPECTED_CHAIN_ID is 5042 but the RPC reports chain 1/);
    const h = await health();
    assert.equal(h.chainId, 1);
    assert.equal(h.expectedChainId, 5042);
  } finally {
    await o.stop();
  }
});

// /health asked the ERC-8004 feed to check its chain only while it read as unreachable, so after one good
// check it said `configured` for as long as the process ran, whatever became of the feed.
test('/health has a configured ERC-8004 feed checked again once its last check is five minutes old', async () => {
  world.set('externalChainId', 5042);
  world.set('recordExternalRefresh', true);
  try {
    const health = (await oracle.call('GET', '/health')).body;
    assert.equal(health.externalFeed, 'configured');
    assert.ok(
      oracle.calls().some((c) => c.name === 'externalRefresh' && c.args[0] === 5 * 60_000),
      JSON.stringify(oracle.calls().filter((c) => c.name === 'externalRefresh')),
    );
  } finally {
    world.set('recordExternalRefresh', false);
    world.set('externalChainId', undefined);
  }
});

test('an ordinary request is still answered', async () => {
  assert.match(await oracle.raw('GET /health HTTP/1.1'), / 200 /);
  assert.match(await oracle.raw(`GET /evidence/${DID} HTTP/1.1`), / 200 /);
  assert.match(await oracle.raw(`GET /score/${DID} HTTP/1.1`), / 200 /);
});

test('a handler that throws costs one request, not the process', async () => {
  world.set('explodeHealth', true);
  const r = await oracle.call('GET', '/health');
  assert.equal(r.status, 500);
  assert.deepEqual(r.body, { error: 'internal error' }, 'the error text is not sent to the caller');
  assert.ok(!/stub/.test(r.text));
  assert.ok(oracle.alive(), 'the process is still running');
  assert.match(oracle.logs(), /request failed: GET "\/health"/, 'it is logged, with the target quoted');

  world.set('explodeHealth', false);
  assert.equal((await oracle.call('GET', '/health')).status, 200);
  assert.ok(counter(await metricsText(), 'sigvara_oracle_http_refused_total{reason="handler_error"}') >= 1);
});

// ---- rate limiting ---------------------------------------------------------------------

test('a flood on one kind of read does not use up the allowance of another', async () => {
  const client = '198.51.100.20';
  let last;
  for (let i = 0; i < 61; i++) last = await oracle.call('GET', `/evidence/${DID}`, undefined, undefined, { client });
  assert.equal(last.status, 429, 'the 61st evidence read is refused');

  // The same client, now asking for the divergence list the watcher polls: not refused.
  // (A primary answers 404 not_a_checker; what matters is that it is not a 429.)
  const divergence = await oracle.call('GET', '/divergence', undefined, undefined, { client });
  assert.equal(divergence.status, 404);
  assert.equal(divergence.body.error, 'not_a_checker');
  assert.equal((await oracle.call('GET', `/score/${DID}`, undefined, undefined, { client })).status, 200);
});

test('writes are metered before they are authorised, so guessing a token is throttled too', async () => {
  const client = '198.51.100.21';
  const statuses = [];
  for (let i = 0; i < 62; i++) {
    statuses.push((await oracle.call('POST', '/flag', { didHash: DID }, undefined, { client })).status);
  }
  assert.equal(statuses[0], 401);
  assert.equal(statuses[59], 401);
  assert.equal(statuses[60], 429, 'the 61st attempt is refused, not answered 401 again');
});

// The proxy case itself. Every other request in this file reaches the oracle from loopback, which
// is always trusted, so none of them can tell whether TRUSTED_PROXIES is wired up. This one
// connects from the machine's own network address, as a proxy on another interface would.
function lanAddress() {
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) {
      if (i.family === 'IPv4' && !i.internal) return i.address;
    }
  }
  return null;
}

function getFrom(lan, port, forwardedFor) {
  return new Promise((resolve, reject) => {
    const req = http.get({
      host: lan,
      port,
      path: `/score/${DID}`,
      localAddress: lan,
      agent: false,
      headers: { 'x-forwarded-for': forwardedFor },
    }, (res) => { res.resume(); resolve(res.statusCode); });
    req.on('error', reject);
  });
}

test('behind a listed proxy each visitor has a bucket of their own; behind an unlisted one they share', async (t) => {
  const lan = lanAddress();
  if (!lan) return t.skip('this machine has no non-loopback network interface');
  const listed = await startOracle({
    world: new World(),
    env: { HOST: '0.0.0.0', ORACLE_ADMIN_TOKEN: ADMIN, TRUSTED_PROXIES: `${lan}/32` },
  });
  const unlisted = await startOracle({
    world: new World(),
    env: { HOST: '0.0.0.0', ORACLE_ADMIN_TOKEN: ADMIN },
  });
  try {
    const a = [];
    const b = [];
    for (let i = 1; i <= 62; i++) {
      a.push(await getFrom(lan, listed.port, `198.51.100.${i}`));
      b.push(await getFrom(lan, unlisted.port, `198.51.100.${i}`));
    }
    assert.ok(a.every((s) => s === 200), `62 different visitors, none refused: ${[...new Set(a)]}`);
    // Without the setting the proxy is the only address the oracle sees, so the 61st request
    // is refused no matter who sent it. That is the outage this setting exists to prevent.
    assert.equal(b[59], 200);
    assert.equal(b[60], 429);
  } finally {
    await listed.stop();
    await unlisted.stop();
  }
});

// ---- writes validate what they store -----------------------------------------------------

test('/flag refuses a didHash that is not a 32-byte hash, and one bad body does not break saving', async () => {
  for (const didHash of [{ toString: 1 }, 'x'.repeat(5000), `0x${'z'.repeat(64)}`, 7, null, undefined]) {
    const r = await oracle.call('POST', '/flag', { didHash }, ADMIN);
    assert.equal(r.status, 400, JSON.stringify(didHash)?.slice(0, 40));
  }
  // The state file must still be writable: this is what the object key used to break.
  const ok = await oracle.call('POST', '/flag', { didHash: DID }, ADMIN);
  assert.equal(ok.status, 200, ok.text);
  assert.equal(ok.body.flags, 1);
  const health = (await oracle.call('GET', '/health')).body;
  assert.equal(health.statePersisted, true, 'the last save of the state file worked');
  assert.equal('statePath' in health, false, 'and where this host keeps it is not public');
});

test('/flag files the flag under the one stored spelling of the hash', async () => {
  const mixed = `0x${'Cd'.repeat(32)}`;
  const r = await oracle.call('POST', '/flag', { didHash: mixed }, ADMIN);
  assert.equal(r.status, 200, r.text);
  const s = await oracle.call('GET', `/score/0x${'cd'.repeat(32)}`);
  assert.equal(s.body.flags, 1, 'a score reads the flag, which a mixed-case key would hide');
});

// A flag or a resolve whose reply was lost cannot be told apart from one that never arrived, and sending it
// again raised a second flag or cleared another one. Sent with a requestId, the second one is answered with
// the first one's reply and changes nothing.
test('/flag and /flag/resolve sent again with the same requestId are answered once and applied once', async () => {
  const did = `0x${'7e'.repeat(32)}`;
  const flag = (requestId, token = FLAGGER) => oracle.call('POST', '/flag', { didHash: did, requestId }, token);
  const first = await flag('lost-reply-1');
  const again = await flag('lost-reply-1');
  assert.equal(first.body.flags, 1);
  assert.equal(again.status, 200, again.text);
  assert.equal(again.body.flags, 1, 'not a second flag');
  assert.equal(again.body.replayed, true);
  assert.equal((await flag('lost-reply-2')).body.flags, 2, 'a new requestId is a new flag');
  assert.equal((await flag('lost-reply-1', ADMIN)).body.flags, 3, 'another credential\'s requestId is its own');

  const resolve = () => oracle.call('POST', '/flag/resolve', { didHash: did, requestId: 'lost-reply-3' }, FLAGGER);
  assert.equal((await resolve()).body.after, 2);
  const resolvedAgain = await resolve();
  assert.equal(resolvedAgain.body.after, 2, 'not another flag cleared');
  assert.equal(resolvedAgain.body.replayed, true);
  assert.equal((await oracle.call('GET', `/score/${did}`)).body.flags, 2);
});

test('/flag refuses a requestId that is not a short string', async () => {
  for (const requestId of [7, '', 'x'.repeat(129), { a: 1 }]) {
    const r = await oracle.call('POST', '/flag', { didHash: `0x${'7f'.repeat(32)}`, requestId }, FLAGGER);
    assert.equal(r.status, 400, JSON.stringify(requestId));
  }
  assert.equal((await oracle.call('GET', `/score/0x${'7f'.repeat(32)}`)).body.flags, 0);
});

test('/score reads the stored spelling whatever case the caller writes the hash in', async () => {
  const lower = `0x${'9e'.repeat(32)}`;
  assert.equal((await oracle.call('POST', '/flag', { didHash: lower }, ADMIN)).status, 200);
  const s = await oracle.call('GET', `/score/0x${'9E'.repeat(32)}`);
  assert.equal(s.status, 200, s.text);
  assert.equal(s.body.flags, 1, 'the flag is found from an upper-case request');
  assert.equal(s.body.didHash, lower, 'and the hash is answered in the stored spelling');
});

test('GET /jobs/:address answers from the job registry when one is configured', async () => {
  // The scan bound used to be declared inside the epoch function, out of the handler's
  // reach, so every /jobs request threw a ReferenceError and answered 502.
  const jobsWorld = new World();
  const withJobs = await startOracle({ world: jobsWorld, env: { ...ENV, JOBS_REGISTRY_ADDRESS: `0x${'44'.repeat(20)}` } });
  try {
    const r = await withJobs.call('GET', `/jobs/0x${'55'.repeat(20)}`);
    assert.equal(r.status, 200, r.text);
    assert.equal(r.body.counts.jobsSeen, 0);
    assert.deepEqual(
      [r.body.window.fromBlock, r.body.window.toBlock],
      [jobsWorld.data.head - 50_000, jobsWorld.data.head],
      'bounded to the default JOBS_MAX_SPAN',
    );
  } finally {
    await withJobs.stop();
  }
});

test("GET /jobs/:address names the registry's chain once its node answers, after a first read that failed", async () => {
  const jobsWorld = new World();
  jobsWorld.set('jobs', { networkFails: true });
  const withJobs = await startOracle({ world: jobsWorld, env: { ...ENV, JOBS_REGISTRY_ADDRESS: `0x${'44'.repeat(20)}` } });
  try {
    const first = await withJobs.call('GET', `/jobs/0x${'55'.repeat(20)}`);
    assert.equal(first.status, 200, first.text);
    assert.equal(first.body.chainId, null, 'unknown while the node does not say');
    jobsWorld.set('jobs', {});
    const second = await withJobs.call('GET', `/jobs/0x${'55'.repeat(20)}`);
    assert.equal(second.body.chainId, 5042, 'asked again, not left unknown for the life of the process');
  } finally {
    await withJobs.stop();
  }
});

test('/flag/resolve and /link refuse a didHash that is not a 32-byte hash', async () => {
  for (const [path, body] of [
    ['/flag/resolve', { didHash: 'nope' }],
    ['/flag/resolve', { didHash: { a: 1 } }],
    ['/link', { didHash: 'nope', agentId: 1 }],
    ['/link', { didHash: { a: 1 }, agentId: 1 }],
  ]) {
    const r = await oracle.call('POST', path, body, ADMIN);
    assert.equal(r.status, 400, `${path} ${JSON.stringify(body)}`);
    assert.match(r.body.error, /32-byte/);
  }
});

// A didHash nobody registered reads with no operator, so the ownership check compared the 8004 agent's owner
// with the zero address and the refusal blamed ownership, sending the caller to look at the wrong thing.
test('/link on a didHash that is not a registered agent says so', async () => {
  world.set('externalOwns', false);
  try {
    const r = await oracle.call('POST', '/link', { didHash: `0x${'5a'.repeat(32)}`, agentId: 7 }, ADMIN);
    assert.equal(r.status, 403);
    assert.match(r.body.error, /not a registered Sigvara agent/);
  } finally {
    world.set('externalOwns', undefined);
  }
});

// ---- request bodies --------------------------------------------------------------------

const MAX_BODY = 1024 * 1024;

// POSTs `bytes` of body with no declared length, so the oracle can only learn the size by counting, and
// keeps writing whatever the oracle answers, as a client that has not noticed yet would. Resolves to the
// status the oracle answered (null if it never did) and whether it ended the connection before the whole
// body was sent. A client library hides both: it stops sending once it has the answer.
function postChunked(port, urlPath, token, bytes, client) {
  const crlf = String.fromCharCode(13, 10);
  const size = 64 * 1024;
  const chunk = Buffer.concat([Buffer.from(size.toString(16) + crlf), Buffer.alloc(size, 120), Buffer.from(crlf)]);
  const head = [
    `POST ${urlPath} HTTP/1.1`,
    'Host: localhost',
    'Content-Type: application/json',
    'Transfer-Encoding: chunked',
    `Authorization: Bearer ${token}`,
    `X-Forwarded-For: ${client}`,
    '',
    '',
  ].join(crlf);
  return new Promise((resolve) => {
    const result = { status: null, cut: true };
    const socket = net.connect(port, '127.0.0.1');
    const timer = setTimeout(() => socket.destroy(), 15_000);
    let reply = '';
    let sentAll = false;
    socket.on('data', (d) => {
      reply += d;
      if (result.status === null && reply.includes(crlf)) result.status = Number(reply.split(' ')[1]);
      if (sentAll && result.status !== null) socket.destroy();
    });
    socket.on('error', () => {});
    socket.on('close', () => { clearTimeout(timer); resolve(result); });

    let sent = 0;
    const pump = () => {
      while (sent < bytes) {
        sent += size;
        if (!socket.write(chunk)) return socket.once('drain', pump);
      }
      socket.write(`0${crlf}${crlf}`, (err) => {
        if (err) return socket.destroy();
        result.cut = false; // the last chunk went out: nothing cut the body short
        sentAll = true;
        if (result.status !== null) socket.destroy(); // otherwise the answer is still to come
      });
    };
    socket.write(head);
    pump();
  });
}

test('a body over the 1 MB limit is answered 413 on every route that reads one', async () => {
  const pad = 'x'.repeat(MAX_BODY + 1);
  for (const [path, token, body] of [
    ['/attest', AUDITOR, { didHash: DID, success: true, attester: 'counteraudit', pad }],
    ['/flag', FLAGGER, { didHash: DID, pad }],
    ['/flag/resolve', ADMIN, { didHash: DID, pad }],
    ['/link', ADMIN, { didHash: DID, agentId: 1, pad }],
  ]) {
    const r = await oracle.call('POST', path, body, token);
    assert.equal(r.status, 413, `${path}: ${r.text.slice(0, 120)}`);
    assert.equal(r.body.error, 'Request body too large');
  }
});

test('POST /attest takes at most 32 KB (the loopback routes keep 1 MB, tested below)', async () => {
  // /attest is public. At a megabyte, every request a client left unfinished held a megabyte of the
  // oracle until Node's five-minute request timeout.
  const room = 32 * 1024 - JSON.stringify({ didHash: DID, success: true, attester: 'counteraudit', pad: '' }).length;
  const over = await oracle.call('POST', '/attest', { didHash: DID, success: true, attester: 'counteraudit', pad: 'x'.repeat(room + 1) }, AUDITOR);
  assert.equal(over.status, 413, over.text.slice(0, 120));
  assert.equal(over.body.error, 'Request body too large');
});

test('the limit is 1 MB to the byte', async () => {
  const unflagged = `0x${'12'.repeat(32)}`;
  const room = MAX_BODY - JSON.stringify({ didHash: unflagged, pad: '' }).length;
  const atLimit = await oracle.call('POST', '/flag/resolve', { didHash: unflagged, pad: 'x'.repeat(room) }, ADMIN);
  assert.equal(atLimit.status, 200, atLimit.text.slice(0, 120));
  const over = await oracle.call('POST', '/flag/resolve', { didHash: unflagged, pad: 'x'.repeat(room + 1) }, ADMIN);
  assert.equal(over.status, 413, over.text.slice(0, 120));
});

test('a declared length over the limit is answered 413 before any of the body is sent', async () => {
  const crlf = String.fromCharCode(13, 10);
  const head = [
    'POST /flag HTTP/1.1',
    'Host: localhost',
    `Authorization: Bearer ${ADMIN}`,
    'X-Forwarded-For: 10.9.0.3',
    `Content-Length: ${5 * MAX_BODY}`,
    'Connection: close',
    '',
    '',
  ].join(crlf);
  const statusLine = await new Promise((resolve) => {
    const socket = net.connect(oracle.port, '127.0.0.1', () => socket.write(head)); // no body follows
    socket.setTimeout(5_000, () => socket.destroy());
    let data = '';
    socket.on('data', (d) => { data += d; });
    socket.on('close', () => resolve(data.split(crlf)[0]));
    socket.on('error', () => {});
  });
  assert.match(statusLine, / 413 /);
});

test('a client still writing an oversize body with no declared length gets the 413, not a reset', async () => {
  const r = await postChunked(oracle.port, '/flag', ADMIN, 3 * MAX_BODY, '10.9.0.1');
  assert.deepEqual(r, { status: 413, cut: false });
});

test('a body far past the limit is cut off, and the oracle carries on', async () => {
  const r = await postChunked(oracle.port, '/flag', ADMIN, 64 * MAX_BODY, '10.9.0.2');
  assert.equal(r.cut, true, 'the oracle read all 64 MB');
  assert.ok(oracle.alive(), 'the oracle is still running');
  assert.equal((await oracle.call('GET', '/health')).status, 200);
});

// ---- the evidence cache ----------------------------------------------------------------

test('an agent with no payments is served the same under every spelling, and none is cached', async () => {
  const lower = `0x${'ef'.repeat(32)}`;
  const upper = `0x${'EF'.repeat(32)}`;
  const mixed = `0x${'Ef'.repeat(32)}`;
  const entriesBefore = counter(await metricsText(), 'sigvara_oracle_evidence_cache_entries');

  const bodies = [];
  for (const spelling of [lower, upper, mixed]) {
    const r = await oracle.call('GET', `/evidence/${spelling}`);
    assert.equal(r.status, 200);
    bodies.push(r.text);
  }

  assert.equal(new Set(bodies).size, 1, 'one body, under the stored spelling');
  assert.equal(JSON.parse(bodies[0]).didHash, lower);
  // One stored for every didHash anyone asked about pushed out the bodies worth keeping. The keying is checked on
  // an agent with payments in evidence-body.test.js.
  assert.equal(counter(await metricsText(), 'sigvara_oracle_evidence_cache_entries'), entriesBefore);
});

// ---- credential scopes -----------------------------------------------------------------

test('a credential restricted to attest cannot run an epoch, flag, resolve or link', async () => {
  const forbidden = [
    ['/epoch', {}],
    ['/flag', { didHash: DID }],
    ['/flag/resolve', { didHash: DID }],
    ['/link', { didHash: DID, agentId: 1 }],
  ];
  for (const [path, body] of forbidden) {
    const restricted = await oracle.call('POST', path, body, AUDITOR);
    assert.equal(restricted.status, 403, `${path} with the restricted token`);
    const stranger = await oracle.call('POST', path, body);
    assert.equal(stranger.status, 401, `${path} with no token`);
  }
  // The admin credential is never restricted.
  assert.equal((await oracle.call('POST', '/flag', { didHash: DID }, ADMIN)).status, 200);
});

test('a credential restricted to attest can still attest', async () => {
  const r = await oracle.call('POST', '/attest', { didHash: DID, success: true, attester: 'counteraudit' }, AUDITOR);
  assert.equal(r.status, 200, r.text);
});

test('a credential restricted to other scopes is refused at /attest, not treated as a stranger', async () => {
  const r = await oracle.call('POST', '/attest', { didHash: DID, success: true, attester: 'x' }, FLAGGER);
  assert.equal(r.status, 403);
  assert.equal((await oracle.call('POST', '/flag', { didHash: DID }, FLAGGER)).status, 200, 'its own scope works');
});

test('an unrestricted credential keeps every scope', async () => {
  const open = new World();
  const free = await startOracle({ world: open, env: { ORACLE_ADMIN_TOKEN: ADMIN, ORACLE_TOKEN_COUNTERAUDIT: AUDITOR } });
  try {
    assert.equal((await free.call('POST', '/flag', { didHash: DID }, AUDITOR)).status, 200);
  } finally {
    await free.stop();
  }
});

// One `flag` scope covers raising and clearing, and a flag recorded nobody, so a service that could flag
// could clear the flags the operator had raised.
test('attack: a flag credential cannot clear a flag another credential raised', async () => {
  const did = `0x${'6d'.repeat(32)}`;
  assert.equal((await oracle.call('POST', '/flag', { didHash: did }, ADMIN)).status, 200);
  const theirs = await oracle.call('POST', '/flag/resolve', { didHash: did }, FLAGGER);
  assert.equal(theirs.status, 200, theirs.text);
  assert.equal(theirs.body.resolved, 0, 'the operator\'s flag stands');
  assert.equal(theirs.body.after, 1);

  assert.equal((await oracle.call('POST', '/flag', { didHash: did }, FLAGGER)).body.flags, 2);
  const own = await oracle.call('POST', '/flag/resolve', { didHash: did, count: 5 }, FLAGGER);
  assert.equal(own.body.resolved, 1, 'its own flag, and only that one');
  assert.equal(own.body.after, 1);

  const operator = await oracle.call('POST', '/flag/resolve', { didHash: did }, ADMIN);
  assert.equal(operator.body.resolved, 1, 'the operator clears any flag');
  assert.equal((await oracle.call('GET', `/score/${did}`)).body.flags, 0);
});

test('a credential confined to some agents is refused on every other agent, and admin is never confined', async () => {
  const own = `0x${'5c'.repeat(32)}`;
  const TOOLING = 'd'.repeat(64);
  const confined = await startOracle({
    world: new World(),
    env: { ORACLE_ADMIN_TOKEN: ADMIN, ORACLE_TOKEN_TOOLING: TOOLING, ORACLE_AGENTS_TOOLING: own },
  });
  try {
    for (const [path, body] of [
      ['/attest', { didHash: DID, success: false, attester: 'tooling' }],
      ['/flag', { didHash: DID }],
      ['/flag/resolve', { didHash: DID }],
      ['/link', { didHash: DID, agentId: 1 }],
    ]) {
      const r = await confined.call('POST', path, body, TOOLING);
      assert.equal(r.status, 403, `${path}: ${r.text}`);
    }
    assert.equal((await confined.call('POST', '/flag', { didHash: own }, TOOLING)).status, 200, 'its own agent');
    const attested = await confined.call('POST', '/attest', { didHash: own, success: false, attester: 'tooling' }, TOOLING);
    assert.equal(attested.status, 200, attested.text);
    assert.equal((await confined.call('POST', '/flag', { didHash: DID }, ADMIN)).status, 200);
    assert.match(confined.logs(), /credentials confined to agents: tooling=1/);
    assert.match(confined.logs(), new RegExp(`outcome failure on ${own} by tooling`));
  } finally {
    await confined.stop();
  }
});

test('the oracle refuses to start on a scope or proxy setting it cannot read', async () => {
  const base = { ORACLE_ADMIN_TOKEN: ADMIN, ORACLE_TOKEN_COUNTERAUDIT: AUDITOR };
  const cases = [
    [{ ORACLE_SCOPES_COUNTERAUDIT: 'atest' }, /unknown scope atest/],
    [{ ORACLE_SCOPES_COUNTERAUDT: 'attest' }, /does not exist/],
    [{ ORACLE_AGENTS_COUNTERAUDIT: `${DID},0x1234` }, /0x1234 is not a didHash/],
    [{ ORACLE_AGENTS_COUNTERAUDT: DID }, /confines a credential that does not exist/],
    [{ TRUSTED_PROXIES: 'banana' }, /TRUSTED_PROXIES/],
    [{ TRUSTED_PROXIES: '172.16.0.0/40' }, /prefix/],
  ];
  for (const [extra, pattern] of cases) {
    const { code, log } = await runToExit({ world: new World(), env: { ...base, ...extra } });
    assert.equal(code, 1, JSON.stringify(extra));
    assert.match(log, pattern, JSON.stringify(extra));
  }
});

test('the oracle warns of open write routes only when they are open', async () => {
  const open = await startOracle({ world: new World(), env: { ORACLE_ADMIN_TOKEN: '' } });
  try {
    assert.match(open.logs(), /no write credential is set, so \/attest, \/flag, and \/epoch are UNAUTHENTICATED/);
  } finally {
    await open.stop();
  }
  const named = await startOracle({ world: new World(), env: { ORACLE_ADMIN_TOKEN: '', ORACLE_TOKEN_COUNTERAUDIT: ADMIN } });
  try {
    assert.equal(/UNAUTHENTICATED/.test(named.logs()), false, 'a named token is a credential too');
  } finally {
    await named.stop();
  }
});

test('the oracle says so at startup when it has been given no proxy network or a short token', async () => {
  const loud = await startOracle({
    world: new World(),
    env: { HOST: '0.0.0.0', ORACLE_ADMIN_TOKEN: 'short' },
  });
  try {
    assert.match(loud.logs(), /TRUSTED_PROXIES is unset/);
    assert.match(loud.logs(), /credential\(s\) admin shorter than 32/);
    assert.ok(!loud.logs().includes('short\n'), 'the token itself is never printed');
  } finally {
    await loud.stop();
  }
  const quiet = await startOracle({
    world: new World(),
    env: { HOST: '0.0.0.0', ORACLE_ADMIN_TOKEN: ADMIN, TRUSTED_PROXIES: '172.16.0.0/12' },
  });
  try {
    assert.ok(!/TRUSTED_PROXIES is unset/.test(quiet.logs()));
    assert.ok(!/shorter than/.test(quiet.logs()));
  } finally {
    await quiet.stop();
  }
});

// ---- the watcher -----------------------------------------------------------------------

const CHECKER_ENV = {
  ORACLE_MODE: 'checker',
  DIVERGENCE_TOLERANCE: '3',
  EPOCH_HOURS: '1',
  ORACLE_ADMIN_TOKEN: ADMIN,
};

async function waitFor(predicate, ms) {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, 100));
  }
  return predicate();
}

test('a checker says when the watcher last read its list, so a stopped watcher can be noticed from outside', async () => {
  const checker = await startOracle({ world: new World(), env: CHECKER_ENV });
  let watcher;
  try {
    const seen = async () => (await checker.call('GET', '/health')).body.watcherSeenMs;
    assert.equal(await seen(), null, 'not since it started');
    await checker.call('GET', '/divergence');
    assert.equal(await seen(), null, 'another client reading the list is not the watcher');

    const before = Date.now();
    watcher = startWatcher({ env: { CHECKER_URL: `http://127.0.0.1:${checker.port}` } });
    let at = null;
    for (const end = Date.now() + 15_000; at === null && Date.now() < end;) {
      await new Promise((r) => setTimeout(r, 150));
      at = await seen();
    }
    assert.ok(at !== null, `the watcher's poll was not recorded:\n${watcher.logs()}`);
    assert.ok(at >= before, 'recorded at its poll');
  } finally {
    if (watcher) await watcher.stop();
    await checker.stop();
  }
});

test('the watcher raises an alert when the checker answers /health but refuses /divergence', async () => {
  const checker = await startOracle({ world: new World(), env: CHECKER_ENV });
  const sink = await webhookSink();
  let watcher;
  try {
    // Use up the allowance of the key the watcher will be seen as: loopback, no forwarded
    // address. This is what any client sharing the watcher's bucket could do to it.
    let last;
    for (let i = 0; i < 61; i++) last = await checker.call('GET', '/divergence', undefined, undefined, { client: '127.0.0.1' });
    assert.equal(last.status, 429, 'the bucket is spent');
    assert.equal((await checker.call('GET', '/health')).status, 200, '/health is not metered');

    watcher = startWatcher({ env: { CHECKER_URL: `http://127.0.0.1:${checker.port}`, WEBHOOK_URL: sink.url } });
    assert.ok(await waitFor(() => sink.received.length > 0, 15_000), `no alert was sent:\n${watcher.logs()}`);

    const alert = JSON.parse(sink.received[0].body);
    assert.equal(alert.title, 'the checker is not checking');
    assert.match(alert.lines[0], /divergence list could not be read/);
    assert.match(alert.lines[0], /429/);
  } finally {
    if (watcher) await watcher.stop();
    await sink.close();
    await checker.stop();
  }
});

test('the watcher stays quiet when the checker is healthy and has nothing to report', async () => {
  const checker = await startOracle({ world: new World(), env: CHECKER_ENV });
  const sink = await webhookSink();
  let watcher;
  try {
    watcher = startWatcher({ env: { CHECKER_URL: `http://127.0.0.1:${checker.port}`, WEBHOOK_URL: sink.url } });
    assert.ok(await waitFor(() => /watching /.test(watcher.logs()), 10_000), watcher.logs());
    await new Promise((r) => setTimeout(r, 2_500)); // long enough for the first poll to finish
    assert.equal(sink.received.length, 0, `unexpected alert: ${sink.received[0]?.body}`);
    assert.ok(!/fetch failed|poll error/.test(watcher.logs()), watcher.logs());
  } finally {
    if (watcher) await watcher.stop();
    await sink.close();
    await checker.stop();
  }
});

test('the watcher does not follow a redirect from the checker', async () => {
  const hits = [];
  const target = http.createServer((req, res) => { hits.push(req.url); res.writeHead(200); res.end('{}'); });
  await new Promise((r) => target.listen(0, '127.0.0.1', r));
  const redirector = http.createServer((req, res) => {
    res.writeHead(302, { Location: `http://127.0.0.1:${target.address().port}/internal` });
    res.end();
  });
  await new Promise((r) => redirector.listen(0, '127.0.0.1', r));
  const sink = await webhookSink();
  let watcher;
  try {
    watcher = startWatcher({
      env: { CHECKER_URL: `http://127.0.0.1:${redirector.address().port}`, WEBHOOK_URL: sink.url },
    });
    assert.ok(await waitFor(() => sink.received.length > 0, 15_000), watcher.logs());
    assert.equal(hits.length, 0, 'the redirect target was never fetched');
    assert.match(JSON.parse(sink.received[0].body).lines[0], /unreachable/);
  } finally {
    if (watcher) await watcher.stop();
    await sink.close();
    redirector.close();
    target.close();
  }
});
