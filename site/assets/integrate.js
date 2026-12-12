"use strict";
// Integrate: one live answer from SigvaraReader, read by the visitor's browser, so the page shows
// the call it describes. Sources are in explorer.js.
(function () {
  const X = window.SigvaraExplorer;
  const Did = window.SigvaraDid;
  // From deployments/5042002.json; scripts/check-docs.mjs checks it.
  const READER = "0xE7FA0d55f5792E9E552419aFA374dE2FB2Eef0A1";
  // Sigvara's demo agent since 12 December 2026, a simulation agent named in docs/slash-drill.md.
  const AGENT = "0x9d7181C8676fd40E4B31510dC0E573A0C0C2fa11";
  const MIN_SCORE = 40;
  const MIN_BOND = 5n * 10n ** 6n;

  const selector = (signature) => Did.keccak256(Did.utf8(signature)).slice(0, 10);
  const body = document.querySelector("#liveCard .card-body");
  const links = `<a class="btn btn-secondary btn-sm" href="check?a=${AGENT}">Check this agent</a> `
    + '<a class="btn btn-secondary btn-sm" href="agents">See every agent</a>';

  async function load() {
    try {
      const [trusted, trust] = await X.ethCalls([
        { to: READER, data: selector("isTrusted(address,uint8,uint256)") + X.pad32(AGENT) + X.pad32(MIN_SCORE.toString(16)) + X.pad32(MIN_BOND.toString(16)) },
        { to: READER, data: selector("trust(address)") + X.pad32(AGENT) },
      ]);
      const yes = BigInt(trusted) === 1n;
      // Nine words: registered, status, active, score, earned, stake, slash, collateralized, scoreUpdatedAt.
      const score = Number(BigInt(X.word(trust, 3)));
      const stake = BigInt(X.word(trust, 5));
      body.innerHTML = `<p><code>isTrusted(${X.short(AGENT)}, ${MIN_SCORE}, 5000000)</code> just answered `
        + `<b class="${yes ? "pill-ok" : "pill-warn"}">${yes}</b>. Your browser asked the chain directly. This agent has a score of ${score} and a bond of ${X.esc(X.fmtUsdc(stake))}.</p>`
        + `<p>${links}</p>`;
    } catch (e) {
      body.innerHTML = X.failed("the reader from the chain", e) + `<p>${links}</p>`;
    }
  }
  load();
})();
