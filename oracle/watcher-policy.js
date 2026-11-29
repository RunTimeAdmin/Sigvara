'use strict';

const { finalizableAtOf } = require('./epoch-policy');

// What a divergence watcher should do about what it sees. Pure functions, no I/O.
//
// The watcher exists because a checking operator can only record that it disagrees.
// It cannot reject a proposal; only SLASHING_COMMITTEE_ROLE can, and only inside the
// challenge window. A divergence nobody reads before that window closes is a
// post-mortem. So the watcher's whole job is to turn a recorded disagreement into a
// human being told, while the rejection is still possible.
//
// Two rules shape everything here.
//
// It re-reads the chain rather than trusting the checker's record. The checker stores
// what it saw at the time; by the time the watcher polls, the disputed proposal may
// have been finalized, rejected, or replaced by a newer one the checker has not
// examined yet. Alerting on a proposal that no longer exists trains the committee to
// ignore alerts, which is the failure this whole path exists to prevent.
//
// And it treats the checker's silence as a finding, not as quiet. A watcher that only
// reports what the checker says will report a dead checker as "no divergences", which
// is the same mistake as reading an empty /divergence as "checked, found nothing".

/**
 * Whether a recorded divergence is still something the committee can act on.
 *
 * `pending` is what the chain returns for this agent NOW, not what the checker recorded.
 *
 *   actionable  - same proposal, window still open. The committee can still reject.
 *   expired     - same proposal, window closed. Anyone can finalize it; too late to stop.
 *   superseded  - a different proposal occupies the slot. The dispute was about an older
 *                 one, and the checker will re-examine the new one on its next epoch.
 *   closed      - nothing pending. Already finalized or rejected.
 */
function classifyDivergence(divergence, pending, challengeWindowSec, nowSec) {
  if (!pending || !pending.exists) return { state: 'closed', secondsLeft: 0 };
  if (Number(pending.proposedAt) !== Number(divergence.proposedAt)) {
    return { state: 'superseded', secondsLeft: 0 };
  }
  // The deadline the contract fixed when the proposal was made, not proposedAt plus the window in force
  // now: the committee's chance to reject ends at the first, whatever the window has been changed to.
  const endsAt = finalizableAtOf(pending, Number(challengeWindowSec));
  const secondsLeft = endsAt - nowSec;
  return secondsLeft > 0
    ? { state: 'actionable', secondsLeft }
    : { state: 'expired', secondsLeft: 0 };
}

/**
 * Identity of an alert, for not sending the same one every poll.
 *
 * Keyed on the proposal rather than the agent: a second, separate divergence about the
 * same agent is a new event and must alert again. Keying on didHash alone would
 * suppress exactly the case where an operator is repeatedly wrong about one agent.
 */
function alertKey(divergence) {
  return `${divergence.didHash}:${divergence.proposedAt}`;
}

/**
 * How long the checker has gone without finishing an epoch, in ms, or NaN when /health does not say.
 *
 * A checker that has never finished one reports `lastSuccessfulEpochMs: 0` and `timeSinceLastEpochMs:
 * null`. Number(null) is 0, so it used to read as no silence at all, however long the process had been up
 * and however many epochs had failed since. Its silence runs from the start of the process, which /health
 * reports as `uptimeSeconds`. A checker that does not report either field is not judged.
 */
function silenceMs(health) {
  if (health.timeSinceLastEpochMs != null) return Number(health.timeSinceLastEpochMs);
  if ('lastSuccessfulEpochMs' in health && !health.lastSuccessfulEpochMs && health.uptimeSeconds != null) {
    return Number(health.uptimeSeconds) * 1000;
  }
  return NaN;
}

/**
 * Whether the checker itself is in a state where its silence means anything.
 *
 * Returns { ok, reason, kind }. `ok: false` is itself an alert: the committee is relying on
 * this checker, and a checker that is down, stalled, or running on a cadence too slow
 * to see proposals before they expire is providing false assurance rather than none.
 * `kind` names the cause (unreachable, not ok, silent, unreadable, not a checker, too slow),
 * or is null when ok: the reason's words carry minutes and error text that change from poll
 * to poll, so a change of cause is told by the kind.
 */
function checkerStatus(health, divergencePayload, nowMs, maxSilenceMs, payloadError = null) {
  if (!health) {
    return { ok: false, reason: 'checker unreachable', kind: 'unreachable' };
  }
  if (health.ok !== true) {
    return { ok: false, reason: 'checker reports not ok', kind: 'not ok' };
  }
  // An epoch that has not completed in a long time means the checker is running but not
  // checking, which looks identical to "nothing to report" from outside.
  const since = silenceMs(health);
  if (Number.isFinite(since) && since > maxSilenceMs) {
    const minutes = Math.round(since / 60000);
    return {
      ok: false,
      reason: health.timeSinceLastEpochMs == null
        ? `checker has not completed an epoch since it started ${minutes} minutes ago`
        : `checker has not completed an epoch in ${minutes} minutes`,
      kind: 'silent',
    };
  }
  // Up but not readable. /health answers whatever the rate limiter is doing, while
  // /divergence is metered, so a /health that works beside a /divergence that does not is
  // the signature of exactly the failure this watcher must not sleep through. It used to
  // count as ok and then fail on the missing list, where only the console heard it, so one
  // client filling the shared rate-limit bucket silenced every alert.
  if (!divergencePayload) {
    const why = payloadError ? ` (${String(payloadError).slice(0, 120)})` : '';
    return { ok: false, reason: `the checker is up but its divergence list could not be read${why}`, kind: 'unreadable' };
  }
  if (divergencePayload.mode !== 'checker') {
    return { ok: false, reason: 'endpoint is not a checker', kind: 'not a checker' };
  }
  // The checker publishes whether its own cadence is short enough to see proposals
  // before their window closes. false means an empty divergence list proves nothing.
  if (divergencePayload.seesProposals === false) {
    return { ok: false, reason: 'checker epoch is too long to see proposals before they expire', kind: 'too slow' };
  }
  return { ok: true, reason: null, kind: null };
}

/**
 * Everything worth telling a human about this poll.
 *
 * `seen` is the set of alert keys already sent; it is read here and updated by the
 * caller so this stays pure and testable. One proposal can be listed more than once (a
 * checker recorded it again each epoch it disputed it), and it is still one dispute, so
 * the keys raised here are remembered here too.
 */
function triage({ divergences, pendingByDid, challengeWindowSec, nowSec, seen }) {
  const alerts = [];
  const counts = { actionable: 0, expired: 0, superseded: 0, closed: 0, suppressed: 0 };
  const raised = new Set();

  for (const d of divergences ?? []) {
    const { state, secondsLeft } = classifyDivergence(
      d, pendingByDid[d.didHash], challengeWindowSec, nowSec,
    );
    counts[state] += 1;
    if (state !== 'actionable') continue;

    const key = alertKey(d);
    if ((seen && seen.has(key)) || raised.has(key)) { counts.suppressed += 1; counts.actionable -= 1; continue; }
    raised.add(key);
    alerts.push({ key, didHash: d.didHash, secondsLeft, divergence: d });
  }
  return { alerts, counts };
}

/**
 * What to send next about one dispute, given what has been sent. Pure.
 *
 * `level` is undefined when nothing has been sent, 0 after the first alert and 1 after the
 * last call; `state` and `secondsLeft` are classifyDivergence's for the chain as it is now.
 * Returns { action, level }: action is 'first', 'last', 'forget' or null, and level is what
 * to remember afterwards, null when nothing is. A dispute first seen inside the final window
 * gets one page, which is its last call too: it already says how little time is left.
 */
function nextAlert(level, state, secondsLeft, finalWarningSeconds) {
  if (state !== 'actionable') return { action: level === undefined ? null : 'forget', level: null };
  const final = secondsLeft <= finalWarningSeconds;
  if (level === undefined) return { action: 'first', level: final ? 1 : 0 };
  if (level === 0 && final) return { action: 'last', level: 1 };
  return { action: null, level };
}

module.exports = { classifyDivergence, alertKey, checkerStatus, triage, nextAlert };

/**
 * Shape an alert for whatever is on the other end of WEBHOOK_URL.
 *
 * The watcher used to POST {level, title, lines, at, checker} to every destination,
 * which is a sensible shape that almost nothing accepts. Discord wants `content`, Slack
 * wants `text`, Telegram wants `chat_id` and `text` on a bot URL. So "just set
 * WEBHOOK_URL" quietly delivered nothing to the three places anyone would actually point
 * it, and the failure was a 400 in a log nobody reads — on the component whose entire
 * job is reaching someone when nobody is reading logs.
 *
 * Detection is by hostname rather than a WEBHOOK_FORMAT setting, because the URL already
 * says which service it is and a second setting is a second thing to get wrong.
 * Anything unrecognised keeps the original payload, so an existing custom receiver is
 * unaffected.
 *
 * @param {string} url        the webhook URL, used only to identify the service
 * @param {{level,title,lines,at,checker}} alert
 * @param {string} [chatId]   Telegram only; ignored elsewhere
 */
function webhookPayload(url, alert, chatId = '') {
  const text = [
    `[sigvara-watcher] ${String(alert.level).toUpperCase()}: ${alert.title}`,
    ...(alert.lines || []).map(l => `  ${l}`),
    `  checker: ${alert.checker}`,
  ].join('\n');

  let host = '';
  try { host = new URL(url).hostname.toLowerCase(); } catch { return { ...alert }; }

  // Telegram rejects the whole message over 4096; Discord over 2000. Truncating beats a
  // 400, because a truncated alert still tells you to go and look.
  const clip = (s, n) => (s.length <= n ? s : `${s.slice(0, n - 3)}...`);

  if (host === 'api.telegram.org') {
    return { chat_id: chatId, text: clip(text, 4096), disable_web_page_preview: true };
  }
  if (host === 'discord.com' || host === 'discordapp.com' || host.endsWith('.discord.com')) {
    // parse: [] turns every mention off. Without it an alert containing @everyone pings the
    // channel, and some of what an alert quotes arrives from the checker.
    return { content: clip(text, 2000), allowed_mentions: { parse: [] } };
  }
  if (host === 'hooks.slack.com') {
    // Slack reads <!channel>, <!here> and <@U123> out of message text. Its own rule is to
    // escape these three characters, which makes them inert.
    const inert = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    return { text: clip(inert, 3000) };
  }
  return { ...alert };
}

module.exports.webhookPayload = webhookPayload;

const SCORE_FACTORS = [
  'feeScore', 'successScore', 'ageScore', 'externalScore', 'communityScore', 'propagationScore',
];

/**
 * One divergence as a line of alert text, built only from fields that can be checked.
 *
 * The record comes from the checker over HTTP. The watcher re-reads the proposal on chain
 * before it alerts, which makes the agent real, but it does not make the rest of the record
 * honest: factor names and numbers went straight into the alert text, so a checker that was
 * compromised, or simply wrong, could put @everyone, a link, or a newline-delimited
 * instruction in front of the committee at the moment they are least able to judge it.
 *
 * So nothing is quoted. The agent must be a 32-byte hash, the factor names come from a fixed
 * list, and every figure is rendered from a number, or as ? when it is not one.
 */
function describeDivergence(d) {
  const num = (v) => (Number.isFinite(Number(v)) ? String(Number(v)) : '?');
  const did = typeof d?.didHash === 'string' && /^0x[0-9a-fA-F]{64}$/.test(d.didHash)
    ? d.didHash
    : '(not a valid agent hash)';
  const factors = SCORE_FACTORS
    .filter((f) => d?.factors && d.factors[f])
    .map((f) => `${f} proposed=${num(d.factors[f].pending)} checker=${num(d.factors[f].own)}`)
    .join(', ');
  return `${did} proposed total ${num(d?.pendingTotal)}, checker computes ${num(d?.ownTotal)}${factors ? ` (${factors})` : ''}`;
}

/**
 * Whether the watcher itself is failing, as opposed to the checker.
 *
 * A poll that throws (the watcher's own RPC down, an unexpected response) was logged and
 * forgotten, so a watcher that could no longer do its job looked the same from outside as
 * one with nothing to report. After `threshold` failures in a row it alerts once, and says
 * so once when it recovers. `state` is { failures, alerted }; the new state is returned.
 *
 * With `again` ({ nowMs, everyMs }), an alert is raised again every `everyMs` while the
 * failures go on, so one alert missed is not one forgotten. The state then also keeps
 * `alertedAtMs`, the last time it alerted.
 */
function trackPollOutcome(state, ok, threshold = 3, again = null) {
  if (ok) return { state: { failures: 0, alerted: false }, action: state.alerted ? 'recovered' : null };
  const failures = state.failures + 1;
  const first = failures >= threshold && !state.alerted;
  const repeat = !first && state.alerted && again !== null && again.nowMs - (state.alertedAtMs ?? 0) >= again.everyMs;
  const alert = first || repeat;
  const next = { failures, alerted: state.alerted || alert };
  if (again !== null) next.alertedAtMs = alert ? again.nowMs : state.alertedAtMs;
  return { state: next, action: alert ? 'alert' : null };
}

module.exports.describeDivergence = describeDivergence;
module.exports.trackPollOutcome = trackPollOutcome;
