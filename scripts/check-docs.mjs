/**
 * Fails the build when the docs or the website disagree with the contracts.
 *
 * Why this exists. On 19 September the protocol shipped proof of control, which gave
 * registerAgent a third argument. The markdown was updated; site/docs/quickstart.html
 * was not, so the published guide told people to call a function that no longer existed
 * and the landing page still said "contracts pending deployment" three days after they
 * deployed. Nothing failed, because nothing was checking.
 *
 * Generating the HTML from the markdown was the obvious fix and the wrong one: the web
 * pages are deliberately abridged (reputation.html is 1,100 words against the model
 * doc's 2,700) and carry bespoke layout the markdown cannot express. Generating would
 * have doubled the public pages and deleted the design to fix a factual problem.
 *
 * So this checks facts instead, and checks them against src/ rather than against the
 * markdown — the markdown is just another copy that can be wrong. Prose stays free.
 *
 *   node scripts/check-docs.mjs
 */

import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createRequire } from 'node:module';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// ethers lives in the oracle's tree; this script has no package of its own.
const require = createRequire(join(root, 'oracle', 'index.js'));
const { ethers } = require('ethers');

const problems = [];
const fail = (what, detail) => problems.push({ what, detail });
const read = p => readFileSync(join(root, p), 'utf8');

const sources = ['SigvaraIdentity', 'SigvaraReputation', 'SigvaraStaking', 'SigvaraEpochFees', 'SVRToken', 'InflowGuard', 'SigvaraOracleBond']
  .map(n => ({ name: n, text: read(`src/${n}.sol`) }));

// An enum parameter is a uint8 in the ABI (updateStatus takes an AgentStatus).
const enums = new Set(sources.flatMap(({ text }) => [...text.matchAll(/enum\s+(\w+)/g)].map(m => m[1])));

/**
 * The canonical signature of `name`, from the Solidity source.
 *
 * Handles both explicit functions and the getters Solidity generates for public
 * mappings, since the site calls several of those (`identities`, `balance`) and they
 * have selectors exactly like any other.
 */
function signatureOf(name) {
  for (const { text } of sources) {
    const fn = text.match(new RegExp(`function\\s+${name}\\s*\\(([^)]*)\\)`));
    if (fn) {
      const params = fn[1].trim();
      if (!params) return `${name}()`;
      const types = params.split(',').map(p => p.trim().split(/\s+/)[0]).map(t => (enums.has(t) ? 'uint8' : t));
      // A struct parameter needs flattening to be canonical; this script does not
      // attempt it, and says so rather than emitting a wrong selector.
      if (types.some(t => !/^(address|bool|bytes\d*|u?int\d*|string)(\[\d*\])?$/.test(t))) return null;
      return `${name}(${types.join(',')})`;
    }
    const mapping = text.match(new RegExp(`mapping\\s*\\(\\s*(\\w+)\\s*=>[^;]*?\\)\\s*public\\s+${name}\\s*;`));
    if (mapping) return `${name}(${mapping[1]})`;
    // A public scalar generates a getter too, and it takes no arguments. Without this
    // branch `minimumStake` resolves to null and the selector check skips it in
    // silence, which is indistinguishable from not checking it at all. A contract-typed
    // one too (`IERC20 public svr`): its getter takes no arguments either, and leaving it
    // out let a wrong `svr` selector sit in the site unchecked.
    const scalar = text.match(new RegExp(`\\b(?:address|bool|bytes\\d*|u?int\\d*|string|[A-Z]\\w*)\\s+public\\s+(?:constant\\s+|immutable\\s+)?${name}\\s*[;=]`));
    if (scalar) return `${name}()`;
  }
  return null;
}

// ---------------------------------------------------------------------------
// 1. The site's 4-byte selector table must match the deployed functions.
//    This is the check that would have caught registerAgent gaining an argument.
// ---------------------------------------------------------------------------
// ERC-20 and anything not defined in src/ is out of scope for this check.
const externalSelectors = new Set(['approve', 'allowance', 'balanceOf', 'symbol', 'decimals', 'transfer']);

// Every page that calls the contracts directly is checked. A page left off this list
// keeps working until a signature changes and then reads zeros forever, so a new page
// with its own SEL table belongs here on the day it is written.
for (const file of ['site/assets/app.js', 'site/assets/testnet.js', 'site/assets/epochs.js', 'site/assets/explorer.js']) {
  const selBlock = read(file).match(/(?:const|var|let) SEL = \{([\s\S]*?)\};/);
  if (!selBlock) { fail(file, 'could not find the SEL selector table'); continue; }
  for (const [, name, sel] of selBlock[1].matchAll(/(\w+)\s*:\s*"(0x[0-9a-fA-F]{8})"/g)) {
    if (externalSelectors.has(name)) continue;
    const sig = signatureOf(name);
    // Unresolved is a failure, not a skip: a skip is indistinguishable from a pass, and
    // that is how a wrong `svr` selector went unnoticed. A function with struct
    // parameters, or one not defined in src/, belongs in externalSelectors on purpose.
    if (!sig) {
      fail(`${file} SEL`, `${name}: no signature found in src/ to check it against`);
      continue;
    }
    const want = ethers.id(sig).slice(0, 10);
    if (want.toLowerCase() !== sel.toLowerCase()) {
      fail(`${file} SEL`, `${name}: table has ${sel}, ${sig} is ${want}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2. The site's status labels must cover every AgentStatus the contract has.
//    A value added to the enum without a label renders as "?" to every visitor.
// ---------------------------------------------------------------------------
const enumMatch = read('src/SigvaraIdentity.sol').match(/enum AgentStatus \{([^}]*)\}/);
if (!enumMatch) fail('src/SigvaraIdentity.sol', 'could not find the AgentStatus enum');
else {
  const onchain = enumMatch[1].split(',').map(s => s.trim()).filter(Boolean).length;
  for (const file of ['site/assets/app.js', 'site/assets/testnet.js', 'site/assets/epochs.js', 'site/assets/explorer.js']) {
    const labels = read(file).match(/\[\s*"Active"[^\]]*\]/);
    if (!labels) { fail(file, 'could not find the status label list'); continue; }
    const shown = labels[0].split(',').length;
    if (shown !== onchain) {
      fail(`${file} status labels`, `contract has ${onchain} AgentStatus values, the page labels ${shown}`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2b. The event topics the epochs page filters on.
//     A topic is a hash, so a wrong one matches nothing and the page shows an agent with no
//     history rather than an error. Each topic must hash from the signature written beside it,
//     and each signature not marked legacy must be an event SigvaraReputation still emits.
// ---------------------------------------------------------------------------
{
  const file = 'site/assets/epochs.js';
  const block = read(file).match(/const EVENTS = \[([\s\S]*?)\];/);
  if (!block) fail(file, 'could not find the EVENTS table');
  else {
    const emitted = new Set([...read('src/SigvaraReputation.sol').matchAll(/event\s+(\w+)\s*\(([^)]*)\)/g)]
      .map(([, name, params]) => `${name}(${params.split(',').map(p => p.trim().split(/\s+/)[0]).filter(Boolean).join(',')})`));
    const rows = [...block[1].matchAll(/sig:\s*"([^"]+)",\s*topic:\s*"(0x[0-9a-fA-F]{64})"([^}]*)\}/g)];
    if (rows.length === 0) fail(file, 'the EVENTS table has no rows this check can read');
    for (const [, sig, topic, rest] of rows) {
      if (ethers.id(sig) !== topic.toLowerCase()) fail(`${file} EVENTS`, `${sig}: table has ${topic}, the signature hashes to ${ethers.id(sig)}`);
      if (!/legacy:\s*true/.test(rest) && !emitted.has(sig)) fail(`${file} EVENTS`, `${sig} is not an event in src/SigvaraReputation.sol`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2c. The event topics the explorer pages read, from four contracts.
//     Same rule as 2b: each topic must hash from its signature, and each signature not marked
//     legacy must be an event the contract named beside it still emits.
// ---------------------------------------------------------------------------
{
  const file = 'site/assets/explorer.js';
  const contracts = { identity: 'SigvaraIdentity', reputation: 'SigvaraReputation', staking: 'SigvaraStaking', oracleBond: 'SigvaraOracleBond' };
  const eventsOf = (name) => new Set([...read(`src/${name}.sol`).matchAll(/event\s+(\w+)\s*\(([^)]*)\)/g)]
    .map(([, ev, params]) => `${ev}(${params.split(',').map(p => p.trim().split(/\s+/)[0]).filter(Boolean).join(',')})`));
  const block = read(file).match(/const EVENTS = \[([\s\S]*?)\];/);
  if (!block) fail(file, 'could not find the EVENTS table');
  else {
    const rows = [...block[1].matchAll(/sig:\s*"([^"]+)",\s*topic:\s*"(0x[0-9a-fA-F]{64})"([^}]*)\}/g)];
    if (rows.length === 0) fail(file, 'the EVENTS table has no rows this check can read');
    for (const [, sig, topic, rest] of rows) {
      if (ethers.id(sig) !== topic.toLowerCase()) fail(`${file} EVENTS`, `${sig}: table has ${topic}, the signature hashes to ${ethers.id(sig)}`);
      const contract = contracts[(rest.match(/contract:\s*"(\w+)"/) || [])[1]];
      if (!contract) { fail(`${file} EVENTS`, `${sig}: no known contract named beside it`); continue; }
      if (!/legacy:\s*true/.test(rest) && !eventsOf(contract).has(sig)) fail(`${file} EVENTS`, `${sig} is not an event in src/${contract}.sol`);
    }
  }
}

// ---------------------------------------------------------------------------
// 2d. The testnet simulation's address list (docs/simulation.md) is published twice: in
//     deployments/ for the record and in site/ for the explorer, which marks every address on it.
//     A copy that drifts leaves simulated activity unmarked, so the two must be identical.
// ---------------------------------------------------------------------------
{
  const record = 'deployments/5042002.simulation.json', served = 'site/simulation.json';
  if (existsSync(join(root, record)) || existsSync(join(root, served))) {
    if (!existsSync(join(root, record)) || !existsSync(join(root, served))) fail(served, `${record} and ${served} must both exist or neither`);
    else if (read(record) !== read(served)) fail(served, `differs from ${record}; copy it again`);
  }
}

// ---------------------------------------------------------------------------
// 3. Every Arc testnet address published anywhere must match the deployment artifact.
// ---------------------------------------------------------------------------
const deployed = JSON.parse(read('deployments/5042002.json'));
const known = new Map(
  Object.entries(deployed)
    .filter(([, v]) => typeof v === 'string' && v.startsWith('0x'))
    .map(([k, v]) => [k, v.toLowerCase()])
);

function docFiles() {
  const out = [];
  const walk = dir => {
    // Superseded material, kept for its history, says things that were true once.
    if (dir === join('docs', 'archive')) return;
    if (!existsSync(join(root, dir))) return;
    for (const e of readdirSync(join(root, dir), { withFileTypes: true })) {
      if (e.isDirectory()) walk(join(dir, e.name));
      else if (/\.(md|html|js)$/.test(e.name) && !e.name.endsWith('.min.js')) out.push(join(dir, e.name));
    }
  };
  walk('docs'); walk('site');
  out.push('README.md');
  return out;
}

// Addresses that legitimately appear and are not this deployment: the Robinhood Chain
// lineage, CounterAudit's examples, and the burn address.
const allowed = new Set([
  '0xccf2fd69c07edfbc3c215cfd31e2f20fc208a16c', '0xbb0c9c2df28af31905defea04c80372c0909f1bf',
  '0x7281cf35ae9bf56eaf5b1d0c2c8e167e50bcec75', '0xfb38fa3c085fd9d06564524855d00e098ae0c450',
  '0x9a9b6a49f3fe1c02fb1b5cb7f2911add0ce2e2bb', '0x7e44af56d14ebfd16d5d7ba4f011b5206d487d55',
  '0xbcb531b68a87f4bcc3a0394ccd2db95c52bb4e08',
  '0x000000000000000000000000000000000000dead', '0x3600000000000000000000000000000000000000',
  '0x8004a818bfb912233c491871b3d84c89a494bd9e', '0x8004b663056a597dffe9eccc1965a193b7388713',
  '0x0000000000000000000000000000000000000000',
]);

// An address is "ours" if it shares a prefix with a deployed one but is not equal —
// that is a stale copy of a real address, which is the failure worth catching.
for (const f of docFiles()) {
  const text = read(f);
  for (const [, addr] of text.matchAll(/(0x[0-9a-fA-F]{40})/g)) {
    const low = addr.toLowerCase();
    if (allowed.has(low)) continue;
    if ([...known.values()].includes(low)) continue;
    for (const [role, real] of known) {
      if (low.slice(0, 8) === real.slice(0, 8)) {
        fail(f, `${addr} looks like a stale ${role} (deployed: ${deployed[role]})`);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// 3b. What an integrator copies. A snippet naming an old reader still compiles and answers, so
//     nothing else would notice, and it must call a function the reader's interface has.
// ---------------------------------------------------------------------------
for (const file of ['README.md', 'site/integrate.html', 'site/assets/integrate.js']) {
  if (!read(file).includes(deployed.reader)) fail(file, `does not name the deployed reader ${deployed.reader}`);
}
if (!read('src/interfaces/ISigvara.sol').includes('function isTrusted(address agent, uint8 minScore, uint256 minBond)')) {
  fail('src/interfaces/ISigvara.sol', 'no longer has the isTrusted that the integration snippets call');
}

// ---------------------------------------------------------------------------
// 4. Claims that were true once and are now false. Regression guards: each of these
//    shipped to the public site and had to be corrected by hand.
// ---------------------------------------------------------------------------
const banned = [
  ['attestations / 10', 'feeScore is measured payment volume, not a count of attestations'],
  ['floor((successful / total)', 'successScore divides by (total + 5), the shrinkage prior'],
  ['pending deployment', 'the contracts are deployed; deployments/5042002.json is committed'],
  ['maxes at 95', 'all six factors are live, so the ceiling is 100'],
  ['totalFeesUSD', 'feeScore is base units over PAYMENT_FEE_UNIT, not a USD total'],
];
for (const f of docFiles()) {
  if (f.startsWith('archive')) continue;
  const text = read(f);
  for (const [needle, why] of banned) {
    if (text.includes(needle)) fail(f, `"${needle}" — ${why}`);
  }
}

// ---------------------------------------------------------------------------
// 5. SDK methods the website tells people to call.
//
//    site/docs/quickstart.html shipped a snippet calling verifier.getTotalScore(),
//    which SigvaraVerifier did not have. Anyone following the guide got a TypeError
//    on the line the guide said would print their score. Section 1 checks contract
//    selectors and never looked at the SDK, so nothing caught it.
//
//    Checked against packages/sdk/src, which catches a typo or a removed method.
//    It does NOT catch the case that actually happened, where the source has a
//    method and the version on npm does not: the guide says `npm install` with no
//    version, so what users get is whatever was published last. That gap is a
//    release-process problem. The one instance that happened (verifier.getTotalScore)
//    has been in the published SDK since 1.0.0-alpha.9, so its banned-claims entry is
//    gone; a method that is only in the repository is called out in the docs that use it.
// ---------------------------------------------------------------------------
const verifierSrc = read('packages/sdk/src/verifier.ts');
const verifierMethods = new Set(
  [...verifierSrc.matchAll(/^\s{2}(?:async\s+)?([a-zA-Z][\w]*)\s*\(/gm)].map(m => m[1]),
);

for (const f of docFiles()) {
  if (!f.startsWith('site/')) continue;
  const text = read(f);
  // Snippets mark identifiers up, so the call reads
  // verifier.<span class="fn">getIdentity</span>(
  for (const m of text.matchAll(/verifier\.(?:<span class="fn">)?([a-zA-Z]\w*)/g)) {
    const method = m[1];
    if (!verifierMethods.has(method)) {
      fail(f, `verifier.${method}() is not a method on SigvaraVerifier`);
    }
  }
}

// ---------------------------------------------------------------------------
// 6. Factor caps quoted next to a factor read.
//
//    The 20 September reweight swapped feeScore and ageScore, 30/20 becoming 20/30.
//    site/docs/reputation.html kept the old pair in the comments beside its SDK
//    snippet for a day, so the published page told readers feeScore tops out at 30
//    and tenure at 20, both wrong and both plausible.
//
//    Deliberately narrow. The docs discuss the previous weights on purpose when they
//    explain why the reweight happened ("fee activity and success rate were 30 and
//    25"), and that prose is correct. So this only looks at a cap stated as a comment
//    directly after reading the factor, which is the form that is claiming what the
//    value is today rather than what it used to be.
// ---------------------------------------------------------------------------
const repSol = read('src/SigvaraReputation.sol');
const caps = {};
for (const m of repSol.matchAll(/uint8 public constant MAX_(\w+)_SCORE = (\d+);/g)) {
  // MAX_AGE_SCORE guards ageScore, MAX_FEE_SCORE guards feeScore, and so on.
  caps[m[1].toLowerCase() + 'score'] = Number(m[2]);
}

for (const f of docFiles()) {
  if (f.startsWith('archive')) continue;
  const text = read(f);
  // rep.feeScore ... // 0-20   (the dash may be an en dash, and tags may sit between)
  const re = /\b(fee|success|age|external|community|propagation)Score\b[^\n]{0,120}?\/\/[^\n]{0,40}?0\s*[-\u2013]\s*(\d+)/gi;
  for (const m of text.matchAll(re)) {
    const key = m[1].toLowerCase() + 'score';
    const claimed = Number(m[2]);
    const actual = caps[key];
    if (actual !== undefined && claimed !== actual) {
      fail(f, `${m[1]}Score is capped at ${actual}, not ${claimed}`);
    }
  }
}

// ---------------------------------------------------------------------------
// The launch amounts
//
// The published figures for the minimum stake and the oracle bond are written in three places that
// have to say the same thing: docs/token.md, which publishes them; the mainnet deploy scripts, which
// refuse anything under them; and scripts/check-mainnet.sh, which expects them on chain after the
// deploy. They were each right and nothing tied them together, so a change to one would have gone
// unseen until a deploy refused, or passed, on the wrong number.
// ---------------------------------------------------------------------------
{
  const whole = (text, re, where) => {
    const m = text.match(re);
    if (!m) { fail(where, `could not find the launch amount (${re})`); return null; }
    return Number(m[1].replace(/[_,]/g, ''));
  };
  const token = read('docs/token.md');
  const check = read('scripts/check-mainnet.sh');
  const stake = {
    'docs/token.md': whole(token, /`SigvaraStaking\.minimumStake`\s*\|\s*([\d,]+) USDC/, 'docs/token.md'),
    'script/Deploy.s.sol': whole(read('script/Deploy.s.sol'), /MAINNET_MINIMUM_STAKE\s*=\s*([\d_]+)e6;/, 'script/Deploy.s.sol'),
    'scripts/check-mainnet.sh': whole(check, /WANT_MIN_STAKE=\$\(cast parse-units (\d+) 6\)/, 'scripts/check-mainnet.sh'),
  };
  const bond = {
    'docs/token.md': whole(token, /`SigvaraOracleBond\.bondAmount`\s*\|\s*([\d,]+) USDC/, 'docs/token.md'),
    'script/DeployOracleBond.s.sol': whole(read('script/DeployOracleBond.s.sol'), /MAINNET_BOND_AMOUNT\s*=\s*([\d_]+)e6;/, 'script/DeployOracleBond.s.sol'),
    'scripts/check-mainnet.sh': whole(check, /WANT_BOND=\$\(cast parse-units (\d+) 6\)/, 'scripts/check-mainnet.sh'),
  };
  for (const [label, figures] of [['minimum stake', stake], ['oracle bond', bond]]) {
    const values = Object.values(figures);
    if (values.every(v => v !== null) && new Set(values).size > 1) {
      fail('launch amounts', `the ${label} is ${Object.entries(figures).map(([f, v]) => `${v} in ${f}`).join(', ')}`);
    }
  }
}

// ---------------------------------------------------------------------------
if (problems.length === 0) {
  console.log('docs check: ok');
  process.exit(0);
}
console.error(`docs check: ${problems.length} problem(s)\n`);
for (const { what, detail } of problems) console.error(`  ${what}\n    ${detail}`);
console.error('\nThese are facts the site or docs state about the contracts. Fix the text, or');
console.error('if the contract changed on purpose, update the text to match and rerun.');
process.exit(1);
