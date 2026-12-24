import test from 'node:test';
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
