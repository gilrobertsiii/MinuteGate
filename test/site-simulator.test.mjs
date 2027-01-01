import test from 'node:test';
import { readFileSync } from 'node:fs';
import assert from 'node:assert/strict';
import { initialState, transition, project } from '../site/simulator/model.mjs';
import { VENDORS, METHODS } from '../site/simulator/fixtures.mjs';

const run = (...actions) => actions.reduce(transition, initialState());
const select = vendorId => ({ type: 'SELECT_VENDOR', vendorId });
const next = { type: 'NEXT' };
const approve = { type: 'APPROVE' };
const verify = { type: 'VERIFY' };
const back = { type: 'BACK' };

test('quotes are fixed and seller-specific; illegal actions do not advance', () => {
  for (const [id, expected] of [['meter', 200], ['garage', 600], ['driveway', 400]]) {
    const state = run(select(id), next);
    assert.equal(project(state).quote.amountCents, expected);
    assert.equal(project(state).quote.minutes, 30);
    assert.equal(project(state).vendor.id, id);
    assert.equal(transition(state, verify), state);
    assert.equal(transition(state, approve), state);
  }
  assert.equal(project(run(select('toString'))).stage, 'select');
});

test('approval never grants access; verification does, once', () => {
  const pending = run(select('meter'), next, next, approve);
  assert.equal(transition(pending, approve), pending);
  assert.equal(project(pending).pass, null);
  const parked = transition(pending, verify);
  assert.equal(project(parked).pass.vendorId, 'meter');
  assert.equal(project(parked).carPosition, 'parked');
  assert.equal(transition(parked, verify), parked);
});

test('five Back actions rewind car and visible evidence to the map', () => {
  let state = run(select('meter'), next, next, approve, verify);
  const success = project(state).transcript.at(-1);
  for (const stage of ['verification', 'approval', 'quote', 'request', 'select']) {
    state = transition(state, back);
    const view = project(state);
    assert.equal(view.stage, stage);
    assert.equal(view.pass, null);
    assert.ok(!view.transcript.some(line => line.label === success.label));
    assert.notEqual(view.carPosition, 'parked');
  }
  assert.equal(project(state).transcript.length, 0);
});

test('all rails use new attempts and cannot inherit a parking pass', () => {
  const old = run(select('meter'), next, next, approve, verify);
  for (const methodId of Object.keys(METHODS)) {
    const branch = transition(old, { type: 'REPLAY_METHOD', methodId });
    const view = project(branch);
    assert.equal(view.method.id, methodId);
    assert.equal(view.stage, 'approval');
    assert.equal(view.quote.amountCents, project(old).quote.amountCents);
    assert.notEqual(view.quote.reference, project(old).quote.reference);
    assert.equal(view.pass, null);
    assert.ok(!view.transcript.some(event => event.detail.includes(project(old).quote.reference)));
    assert.equal(project(transition(branch, back)).stage, 'quote');
    const declined = transition(branch, { type: 'DECLINE' });
    assert.equal(project(declined).stage, 'declined');
    assert.equal(project(declined).pass, null);
    assert.equal(project(transition(declined, back)).stage, 'approval');
    const pending = transition(branch, approve);
    const failed = transition(pending, { type: 'VERIFY', outcome: 'unverified' });
    assert.equal(project(failed).stage, 'unverified');
    assert.equal(project(failed).pass, null);
    assert.equal(project(transition(failed, back)).stage, 'verification');
    assert.equal(project(transition(pending, verify)).pass.reference, view.quote.reference);
  }
});

test('changing vendors or restarting drops the previous flow', () => {
  for (const id of Object.keys(VENDORS)) {
    const old = run(select(id), next, next, approve, verify);
    const alternate = id === 'meter' ? 'garage' : 'meter';
    const switched = transition(old, select(alternate));
    assert.equal(project(switched).vendor.id, alternate);
    assert.equal(project(switched).stage, 'request');
    assert.equal(project(switched).quote, null);
    assert.equal(project(switched).pass, null);
    assert.equal(project(switched).transcript.length, 1);
    const map = transition(old, { type: 'CHOOSE_ANOTHER_SPOT' });
    assert.equal(project(map).vendor, null);
    assert.equal(project(map).pass, null);
    const changed = transition(map, select(id));
    assert.equal(project(changed).stage, 'request');
    assert.equal(project(changed).transcript.length, 1);
    assert.deepEqual(transition(old, { type: 'RESTART' }), initialState());
  }
});

test('simulator page shows the approved disclaimer, vendor note, and trademark footer', () => {
  const html = readFileSync(new URL('../site/simulator/index.html', import.meta.url), 'utf8');
  assert.ok(!html.includes("These payment types are shown for illustration only."));
  assert.ok(!html.includes("MinuteGate doesn't accept or process payments in any of them today."));
  const disclaimer = html.indexOf("<p class=\"small\">Payment types are shown as examples for this simulation only. This doesn't mean MinuteGate accepts them, or that their owners are partners of MinuteGate or endorse it. Names belong to their owners.</p>");
  assert.ok(disclaimer >= 0, 'compliance disclaimer is present');
  assert.equal(html.indexOf("Payment types are shown as examples for this simulation only. This doesn't mean MinuteGate accepts them, or that their owners are partners of MinuteGate or endorse it. Names belong to their owners.", html.indexOf("</p>", disclaimer)), -1, 'compliance disclaimer appears once');

  const playgroundStart = html.indexOf('<section id="playground"');
  const playgroundEnd = html.indexOf('</section>', playgroundStart);
  assert.ok(playgroundStart >= 0 && playgroundEnd > playgroundStart);
  assert.ok(!html.slice(playgroundStart, playgroundEnd).includes("Payment types are shown as examples for this simulation only. This doesn't mean MinuteGate accepts them, or that their owners are partners of MinuteGate or endorse it. Names belong to their owners."));
  const detailsEnd = html.indexOf('</details>');
  const backNote = html.indexOf("<p class=\"small\">Back rewinds this demo. It does not refund or reverse a real payment.</p>");
  assert.ok(detailsEnd >= 0 && playgroundEnd < disclaimer && detailsEnd < disclaimer && disclaimer < backNote);
  assert.ok(html.includes("<p class=\"small\">Payment types are shown as examples for this simulation only. This doesn't mean MinuteGate accepts them, or that their owners are partners of MinuteGate or endorse it. Names belong to their owners.</p>\n<p class=\"small\">Back rewinds this demo. It does not refund or reverse a real payment.</p>"));
  assert.ok(html.includes("<p class=\"small\">Fictional meter and garage. The FanParking.Space driveway is an example, not a live listing or integration. All prices are examples.</p>"));
  assert.ok(html.includes("<footer><p class=\"small\">PayPal, Venmo and PYUSD are trademarks of their respective owners. USDC is a trademark of Circle Internet Financial. Not affiliated with or endorsed by PayPal, Paxos, or Circle.</p></footer>"));
});

test('simulator labels quotes and declined and unverified outcomes as a simulation', () => {
  const ui = readFileSync(new URL('../site/simulator/ui.mjs', import.meta.url), 'utf8');
  assert.ok(ui.includes("declined: 'Pretend payment declined'"));
  assert.ok(ui.includes("unverified: 'Simulated payment not verified'"));
  assert.ok(ui.includes("quoteEl.textContent = quote ? 'Demo quote: ' + prices.format(quote.amountCents / 100) +"));

  const pending = run(select('meter'), next, next, approve);
  const declined = project(run(select('meter'), next, next, { type: 'DECLINE' }));
  assert.equal(declined.stage, 'declined');
  assert.equal(declined.transcript.at(-1).label, 'Pretend payment declined');
  const unverified = project(transition(pending, { type: 'VERIFY', outcome: 'unverified' }));
  assert.equal(unverified.stage, 'unverified');
  assert.equal(unverified.transcript.at(-1).label, 'Simulated payment not verified');
});
