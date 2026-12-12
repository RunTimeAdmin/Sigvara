"use strict";
// Operators: every address that has bonded in the oracle bond contract, its bond, status and
// signing key, how the two known oracle endpoints are running, and what the checker disagreed
// with. Sources are in explorer.js.

const X = window.SigvaraExplorer;
const $ = (id) => document.getElementById(id);
const DIVERGENCES_SHOWN = 15;
const HISTORY_SHOWN = 30;
// Each operator's newest proposal: every proposal from the event index, or, when it does not
// answer, those over this many blocks from the chain (about 14 hours, ten log reads).
// ScoreProposed does not name its proposer, so the sender of each proposal's transaction is
// asked for, newest first, up to PROPOSALS_CHECKED of them.
const PROPOSAL_BLOCKS = 100000;
const PROPOSALS_CHECKED = 60;
const PROPOSED = X.EVENTS.find((e) => e.name === "ScoreProposed").topic;

function setCard(id, html) {
  $(id).querySelector(".card-body").innerHTML = html;
  $(id).classList.remove("u-hidden");
}
const plural = (n, one, many = one + "s") => `${n} ${n === 1 ? one : many}`;
const nameOf = (op) => X.OPERATORS[op.address] || (op.signer && X.OPERATORS[op.signer]) || null;

async function load() {
  setCard("operatorsCard", X.READING_HISTORY);
  const [history, primary, checker, divergence] = await Promise.allSettled([
    X.contractLogs([X.OLD_ORACLE_BOND, X.ORACLE_BOND], X.BOND_EVENTS),
    X.getJson(`${X.PRIMARY}/health`),
    X.getJson(`${X.CHECKER}/health`),
    X.getJson(`${X.CHECKER}/divergence`),
  ]);
  let bonded = null, disagreed = null;
  try { bonded = await renderOperators(history, { primary, checker }); } catch (e) { setCard("operatorsCard", X.failed("the operators", e)); }
  try { disagreed = await renderDivergence(divergence); } catch (e) { setCard("divergenceCard", X.failed("the disagreements", e)); }
  if (bonded) {
    publish(bonded, history.value.logs, { primary, checker }, disagreed);
    keepHealthFresh(window.SigvaraOperatorsData.health);
  }
  try { renderHistory(history); } catch (e) { setCard("bondHistoryCard", X.failed("the bond history", e)); }
}

// What the room's clocks need from an operator's /health, or null when it was not read.
const healthOf = (h) => (h.status === "fulfilled" && h.value
  ? { epochMs: Number(h.value.epochMs) || 0, last: Number(h.value.lastSuccessfulEpochMs) || 0, commit: h.value.commit } : null);

// The clocks count down to each operator's next run from /health as it was read. Once that run is
// due, the page reads /health again, while the tab is visible, and updates the objects the room
// draws from: an operator that ran on time is not drawn as overdue only because this page's reading
// has aged. One still late after the read stays late, and is read again a minute later.
function keepHealthFresh(health) {
  let timer = null;
  const schedule = () => {
    clearTimeout(timer);
    const due = [health.primary, health.checker]
      .filter((h) => h && h.last > 0 && h.epochMs > 0).map((h) => h.last + h.epochMs);
    if (!due.length) return;
    timer = setTimeout(refresh, Math.max(60000, Math.min(...due) - Date.now() + 60000));
  };
  const refresh = async () => {
    if (document.hidden) {
      document.addEventListener("visibilitychange", refresh, { once: true });
      return;
    }
    const [primary, checker] = await Promise.allSettled([X.getJson(`${X.PRIMARY}/health`), X.getJson(`${X.CHECKER}/health`)]);
    for (const [held, read] of [[health.primary, primary], [health.checker, checker]]) {
      const now = healthOf(read);
      if (held && now) Object.assign(held, now);
    }
    schedule();
  };
  schedule();
}

// The room at the top of the page (operators-scene.js) draws from what this page has already
// read. It is a module, so it may load before or after this.
function publish({ ops, bondAmount }, logs, health, disagreed) {
  window.SigvaraOperatorsData = {
    ops: ops.map((o) => Object.assign(o, { name: nameOf(o) })),
    bondAmount,
    deposits: logs.filter((l) => l.name === "BondDeposited" && l.data.length >= 66 && X.same(l.contract, X.ORACLE_BOND))
      .map((l) => ({ operator: X.topicAddr(l.topics[1]), amount: BigInt(X.word(l.data, 0)), time: l.time, tx: l.tx })),
    health: { primary: healthOf(health.primary), checker: healthOf(health.checker) },
    // null when the checker's list could not be read: the room says so rather than drawing none.
    divergences: disagreed ? disagreed.shown : null,
    divergenceTotal: disagreed ? disagreed.total : null,
  };
  document.dispatchEvent(new Event("sigvara-operators-data"));
}

async function renderOperators(history, health) {
  if (history.status === "rejected") {
    return setCard("operatorsCard", X.failed("the bond contract's history from the explorer", history.reason) + healthList(health));
  }
  // The table is the current bond contract's, in USDC. Bonds in the retired SVR contract are in the history below.
  const addresses = [...new Set(history.value.logs.filter((l) => X.same(l.contract, X.ORACLE_BOND)).map((l) => X.topicAddr(l.topics[1])))].filter(X.isAddr);
  if (!addresses.length) {
    // A history the chain could not fill in can read as none, so its notes are said here too.
    return setCard("operatorsCard", "<p>No operator has bonded yet.</p>"
      + (history.value.truncated ? '<p class="pill-warn">The explorer has more history than this page reads, so the newest entries may be missing.</p>' : "")
      + X.historyNote(history.value) + healthList(health));
  }
  const reads = await X.ethCalls([
    { to: X.ORACLE_BOND, data: X.SEL.bondAmount },
    { to: X.ORACLE_BOND, data: X.SEL.slashBeneficiary },
    ...addresses.flatMap((a) => [
      { to: X.ORACLE_BOND, data: X.SEL.operators + X.pad32(a) },
      { to: X.ORACLE_BOND, data: X.SEL.signerOf + X.pad32(a) },
    ]),
  ]);
  const bondAmount = BigInt(reads[0]);
  const beneficiary = X.wordAddr(reads[1], 0);
  // Every key an operator has signed with, so a proposal from one it has since rotated out
  // still counts as its own.
  const signedWith = (a) => history.value.logs.filter((l) => l.name === "SignerSet" && X.same(X.topicAddr(l.topics[1]), a))
    .map((l) => X.topicAddr(l.topics[2]));
  const ops = addresses.map((address, i) => {
    const op = reads[2 + i * 2], signer = X.wordAddr(reads[3 + i * 2], 0);
    return {
      address,
      bond: BigInt(X.word(op, 0)),
      status: Number(BigInt(X.word(op, 1))),
      unbondingAt: Number(BigInt(X.word(op, 2))),
      signer: /^0x0{40}$/.test(signer) ? null : signer,
      keys: new Set([address, ...signedWith(address)].map((k) => k.toLowerCase())),
    };
  });
  ops.sort((a, b) => b.status - a.status || (b.bond > a.bond ? 1 : b.bond < a.bond ? -1 : 0));
  const active = ops.filter((o) => o.status === 2).length;
  let html = `<p><b>${plural(active, "active operator")}</b> of ${plural(ops.length, "address", "addresses")} that ever bonded. An operator is active while its bond is at least <b>${X.esc(X.fmtUsdc(bondAmount))}</b>.`
    + " Both operators named below are run by the Sigvara team, so they are two machines, not two independent parties. Independence is what a second operator is for, and it is not here yet.</p>";
  html += `<div class="ex-scroll"><table class="ex-table"><thead><tr><th>Operator</th><th>Status</th><th>Bond</th><th>Signs with</th><th>Last proposal</th></tr></thead><tbody>`;
  for (const o of ops) {
    const name = nameOf(o);
    html += `<tr>
      <td>${X.addrLink(o.address)}${name ? `<div class="ex-note">the ${X.esc(name)} oracle</div>` : ""}</td>
      <td>${X.esc(X.BOND_STATUS[o.status] ?? "?")}${o.status === 3 && o.unbondingAt ? `<div class="ex-note">since ${X.esc(X.fmtWhen(o.unbondingAt))}</div>` : ""}</td>
      <td class="num">${X.esc(X.fmtUsdc(o.bond))}</td>
      <td>${o.signer ? X.addrLink(o.signer) : '<span class="ex-note">the operator address itself</span>'}</td>
      <td data-proposal="${o.address}"><span class="ex-note">reading the chain…</span></td>
    </tr>`;
  }
  html += "</tbody></table></div>";
  html += '<p class="netnote">Last proposal is the newest score proposal sent by the operator or a signing key it has set, with the sender of each proposal read from its transaction on the chain. A checker proposes only when the primary has left a slot empty for its grace period, so a healthy primary leaves it none to make.</p><div id="proposalNote"></div>';
  html += X.historyNote(history.value);
  html += `<p class="netnote">A slashed operator bond goes to the slash beneficiary, ${X.addrLink(beneficiary)}, not to a burn. The bond contract's slash takes no evidence and has no appeal window; see <a href="slashes">Slashes</a>.</p>`;
  html += healthList(health);
  setCard("operatorsCard", html);
  const cells = [...document.querySelectorAll("[data-proposal]")];
  lastProposals(ops).then((found) => {
    for (const td of cells) {
      const p = found.newest.get(td.getAttribute("data-proposal"));
      const op = ops.find((o) => o.address === td.getAttribute("data-proposal"));
      if (op) op.lastProposal = p;
      td.innerHTML = p
        ? `${X.esc(X.fmtWhen(p.at))}<div class="ex-note">${X.txLink(p.tx)}</div>`
        : `<span class="ex-note">${found.since === null ? "none on record" : `none since ${X.esc(X.fmtWhen(found.since))}`}</span>`;
    }
    // What the index and the chain could not cover, since the bond history's note is about another read.
    const note = $("proposalNote");
    if (note && found.tail) note.innerHTML = X.historyNote({ tail: found.tail });
  }).catch((e) => { for (const td of cells) td.innerHTML = X.failed("the proposals", e); });
  return { ops, bondAmount };
}

// The newest proposal each operator sent, as { at, tx }, and how far back the search reached:
// `since` is null when every proposal on record was checked. `tail` is how the index's read went.
async function lastProposals(ops) {
  let found, from = null, tail = null;
  try {
    ({ rows: found, tail } = await X.indexLogs([X.REPUTATION], { topic0: [PROPOSED] }));
  } catch (_) {
    const to = await X.blockNumber();
    from = Math.max(0, to - PROPOSAL_BLOCKS + 1);
    found = await X.chainLogs([X.REPUTATION], [PROPOSED], from, to, { times: false });
  }
  const blockOf = (r) => parseInt(r.blockNumber, 16), indexOf = (r) => parseInt(r.logIndex, 16) || 0;
  const rows = found
    .filter((r) => X.same(r.address, X.REPUTATION) && X.isHash(r.transactionHash) && /^0x[0-9a-fA-F]*$/.test(r.data))
    .sort((a, b) => blockOf(b) - blockOf(a) || indexOf(b) - indexOf(a));
  const all = [...new Set(rows.map((r) => r.transactionHash.toLowerCase()))];
  const txs = all.slice(0, PROPOSALS_CHECKED);
  const got = await X.rpcMany([
    ...(from === null ? [] : [["eth_getBlockByNumber", ["0x" + from.toString(16), false]]]),
    ...txs.map((h) => ["eth_getTransactionByHash", [h]]),
  ]);
  const start = from === null ? null : got.shift();
  const sender = new Map(txs.map((h, i) => [h, String(got[i]?.from ?? "").toLowerCase()]));
  const newest = new Map();
  let since = from === null ? null : Number(BigInt(start?.timestamp ?? 0));
  for (const r of rows) {
    const tx = r.transactionHash.toLowerCase(), by = sender.get(tx);
    // Past the senders read, the search reaches back only to the oldest one that was.
    if (by === undefined) break;
    const w = X.word(r.data, 0), at = w.length === 66 ? Number(BigInt(w)) : 0;
    if (all.length > txs.length) since = at;
    const op = ops.find((o) => o.keys.has(by));
    if (op && !newest.has(op.address)) newest.set(op.address, { at, tx });
  }
  return { newest, since, tail };
}

function healthList(health) {
  const line = (label, url, h) => {
    if (h.status === "rejected") return `<dt>${label}</dt><dd class="prose">${X.failed("its health", h.reason)}</dd>`;
    const v = h.value || {};
    const last = Number(v.lastSuccessfulEpochMs);
    return `<dt>${label}</dt><dd class="prose"><a href="${url}/health" target="_blank" rel="noopener">${X.esc(url.replace("https://", ""))}</a> runs ${X.commitLink(v.commit)}`
      + (Number(v.epochMs) ? `, one epoch every ${Math.round(Number(v.epochMs) / 60000)} min` : "")
      + (last ? `, last completed ${X.esc(X.fmtWhen(Math.floor(last / 1000)))}` : ", no epoch completed yet")
      + (v.paymentScan ? `; payment scanning ${X.esc(v.paymentScan)}` : "") + ".</dd>";
  };
  return `<h3>Running now</h3><dl class="kv">${line("Primary", X.PRIMARY, health.primary)}${line("Checker", X.CHECKER, health.checker)}</dl>`;
}

async function renderDivergence(divergence) {
  if (divergence.status === "rejected") {
    return setCard("divergenceCard", X.failed("the checker's disagreements", divergence.reason)
      + `<p class="netnote">You can read them directly at <a href="${X.CHECKER}/divergence" target="_blank" rel="noopener">${X.esc(X.CHECKER)}/divergence</a>.</p>`);
  }
  const v = divergence.value || {};
  const list = (Array.isArray(v.divergences) ? v.divergences : []).filter((d) => d && typeof d === "object" && X.isHash(d.didHash))
    .sort((a, b) => Number(b.at) - Number(a.at));
  const total = Number(v.total);
  let html = `<p>The checker records a disagreement when its own score differs from a pending proposal by more than ${Number.isFinite(Number(v.tolerance)) ? Number(v.tolerance) : "its tolerance in"} points. It has recorded <b>${Number.isFinite(total) ? total : list.length}</b>.`
    + " A disagreement is not proof of a wrong score, since the checker can be the one that is wrong: each one is triaged in public in "
    + `<a href="${X.SOURCE}/blob/main/docs/divergence-log.md" target="_blank" rel="noopener">the divergence log</a>.</p>`;
  if (v.seesProposals === false) {
    html += '<p class="pill-warn">The checker says its epoch is too long to see every proposal inside its challenge window, so an empty list here would not mean it agreed.</p>';
  }
  if (!list.length) {
    html += "<p>None recorded. The checker writes only disagreements, and a run that could not score an agent writes nothing either, so an empty list is not a confirmation.</p>";
    setCard("divergenceCard", html);
    return { total: Number.isFinite(total) ? total : 0, shown: [] };
  }
  // Each agent's address, so the entry can link to its epochs.
  const hashes = [...new Set(list.slice(0, DIVERGENCES_SHOWN).map((d) => d.didHash.toLowerCase()))];
  // A read of the addresses that fails costs only the links: each entry then names its didHash,
  // and the list the checker answered with is still shown.
  let idents = [];
  try {
    idents = await X.ethCalls(hashes.map((h) => ({ to: X.IDENTITY, data: X.SEL.identities + X.pad32(h) })));
  } catch (_) { /* labelled by didHash below */ }
  const addrOf = new Map(hashes.map((h, i) => [h, idents[i] ? X.wordAddr(idents[i], 1) : null]));
  html += `<ul class="pay-list ex-divergences">${list.slice(0, DIVERGENCES_SHOWN).map((d) => {
    const addr = addrOf.get(d.didHash.toLowerCase());
    const who = X.isAddr(addr) && !/^0x0{40}$/.test(addr) ? `<a href="epochs?a=${addr}"><code>${X.short(addr)}</code></a>` : `<code>${X.esc(X.short(d.didHash))}</code>`;
    return `<li><span>${X.esc(X.fmtWhen(Math.floor(Number(d.at) / 1000)))}</span><span>${who}</span><span>proposed ${Number(d.pendingTotal)}, checker got ${Number(d.ownTotal)}</span><span>proposal of ${X.esc(X.fmtWhen(Number(d.proposedAt)))}</span></li>`;
  }).join("")}</ul>`;
  if (v.truncated || list.length > DIVERGENCES_SHOWN) html += `<p class="netnote">Newest ${Math.min(list.length, DIVERGENCES_SHOWN)} shown.</p>`;
  setCard("divergenceCard", html);
  return {
    total: Number.isFinite(total) ? total : list.length,
    shown: list.slice(0, DIVERGENCES_SHOWN).map((d) => {
      const addr = addrOf.get(d.didHash.toLowerCase());
      return { at: Number(d.at), pendingTotal: Number(d.pendingTotal), ownTotal: Number(d.ownTotal), addr: X.isAddr(addr) && !/^0x0{40}$/.test(addr) ? addr : null };
    }),
  };
}

function renderHistory(history) {
  if (history.status === "rejected") return setCard("bondHistoryCard", X.failed("the bond history", history.reason));
  const logs = [...history.value.logs].reverse();
  if (!logs.length) return setCard("bondHistoryCard", "<p>Nothing yet.</p>");
  const words = (l) => (l.data.length > 2 ? Array.from({ length: (l.data.length - 2) / 64 }, (_, i) => BigInt(X.word(l.data, i))) : []);
  const what = (l) => {
    const w = words(l);
    switch (l.name) {
      case "BondDeposited": return `deposited ${X.esc(X.fmtHeld(l.contract, w[0]))}, bond now ${X.esc(X.fmtHeld(l.contract, w[1]))}`;
      case "OperatorAdmitted": return "admitted by the admin";
      case "OperatorSlashed": return `<span class="pill-err">slashed ${X.esc(X.fmtHeld(l.contract, w[0]))}</span>, ${X.esc(X.fmtHeld(l.contract, w[1]))} left${w[2] ? ", demoted" : ""}`;
      case "UnbondInitiated": return `started unbonding, claimable ${X.esc(X.fmtWhen(Number(w[0])))}`;
      case "BondWithdrawn": return `withdrew ${X.esc(X.fmtHeld(l.contract, w[0]))}`;
      case "OperatorRemoved": return "removed by the admin";
      case "SignerSet": return `signs with ${X.addrLink(X.topicAddr(l.topics[2]))}`;
      case "SignerCleared": return `stopped signing with ${X.addrLink(X.topicAddr(l.topics[2]))}`;
      default: return X.esc(l.name);
    }
  };
  const shown = logs.slice(0, HISTORY_SHOWN);
  setCard("bondHistoryCard", `<ul class="pay-list ex-history">${shown.map((l) =>
    `<li><span>${X.esc(X.fmtWhen(l.time))}</span><span>${X.addrLink(X.topicAddr(l.topics[1]))}</span><span>${what(l)}</span><span>${X.txLink(l.tx)}</span></li>`).join("")}</ul>`
    + (logs.length > shown.length ? `<p class="netnote">Newest ${shown.length} of ${logs.length} shown.</p>` : "")
    + (history.value.truncated ? '<p class="pill-warn">The explorer has more history than this page reads, so the newest entries may be missing.</p>' : ""));
}

load();
