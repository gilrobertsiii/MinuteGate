import { VENDORS, METHODS } from './fixtures.mjs';

const STEPS = {
  select: [], request: ['NEXT'], quote: ['NEXT'],
  approval: ['APPROVE', 'DECLINE'], verification: ['VERIFY'],
  parked: ['REPLAY_METHOD', 'CHOOSE_ANOTHER_SPOT'],
  declined: ['CHOOSE_ANOTHER_SPOT'], unverified: ['CHOOSE_ANOTHER_SPOT']
};

function state(nextAttempt, path) {
  return Object.freeze({ nextAttempt, path: Object.freeze(path) });
}
function snapshot(stage, context = {}) {
  return Object.freeze({ ...context, stage });
}
export const initialState = () => state(1, [snapshot('select')]);

function attempt(previous, vendorId, methodId, replay) {
  const context = { vendorId, methodId, reference: 'mg_DEMO_' + previous.nextAttempt };
  const stages = replay ? ['request', 'quote', 'approval'] : ['request'];
  return state(previous.nextAttempt + 1, [snapshot('select'), ...stages.map(stage => snapshot(stage, context))]);
}

function enabledActions(stage) {
  if (stage === 'select') return ['SELECT_VENDOR'];
  return ['SELECT_VENDOR', ...STEPS[stage], 'BACK', 'RESTART'];
}

export function transition(previous, action) {
  const current = previous.path.at(-1);
  if (!enabledActions(current.stage).includes(action.type)) return previous;
  const push = stage => state(previous.nextAttempt, [...previous.path, snapshot(stage, current)]);
  switch (action.type) {
    case 'BACK': return state(previous.nextAttempt, previous.path.slice(0, -1));
    case 'RESTART': return initialState();
    case 'CHOOSE_ANOTHER_SPOT': return state(previous.nextAttempt, [snapshot('select')]);
    case 'SELECT_VENDOR':
      return Object.hasOwn(VENDORS, action.vendorId) && action.vendorId !== current.vendorId
        ? attempt(previous, action.vendorId, 'paypal', false) : previous;
    case 'REPLAY_METHOD':
      return Object.hasOwn(METHODS, action.methodId) ? attempt(previous, current.vendorId, action.methodId, true) : previous;
    case 'NEXT': return push(current.stage === 'request' ? 'quote' : 'approval');
    case 'APPROVE': return push('verification');
    case 'DECLINE': return push('declined');
    case 'VERIFY':
      if (action.outcome !== undefined && action.outcome !== 'unverified' && action.outcome !== 'verified') return previous;
      return push(verifyFixture(current, action.outcome) ? 'parked' : 'unverified');
    default: return previous;
  }
}

// Local examples of provider results; no network lookup and no real proof.
function verifyFixture(attempt, outcome) {
  const amountCents = VENDORS[attempt.vendorId].amountCents;
  const result = {
    reference: attempt.reference,
    methodId: attempt.methodId,
    amountCents: outcome === 'unverified' ? amountCents - 1 : amountCents,
    currency: 'USD',
    status: 'confirmed'
  };
  return result.reference === attempt.reference && result.methodId === attempt.methodId
    && result.amountCents === amountCents && result.currency === 'USD' && result.status === 'confirmed';
}

function transcriptFor(path, vendor, method, quote) {
  if (!vendor) return [];
  const app = 'AIParking.Space (example client)';
  const seller = vendor.name;
  const row = (from, to, label, detail) => ({ from, to, label, detail });
  const result = [];
  for (const { stage } of path) {
    switch (stage) {
      case 'request':
        result.push(row(app, seller, 'Parking request', 'GET /resource (demo): request 30 minutes of parking.'));
        break;
      case 'quote': {
        const amount = (quote.amountCents / 100).toFixed(2);
        const wire = method.id === 'paypal' ? JSON.stringify({
          minutegate: '0.1', amount, currency: quote.currency,
          rate: { unit: 'session', price: amount, quantity: 1 },
          reference: quote.reference, expiresAt: '2030-01-01T00:15:00.000Z',
          methods: ['paypal-sandbox'], proofHeader: 'minutegate-payment'
        }, null, 2) : quote.reference + ': ' + quote.currency + ' ' + amount + ' upfront. ' + method.name + ' example only; not specified by MinuteGate 0.1.';
        result.push(row(seller, app, '402 Payment Required', wire));
        break;
      }
      case 'verification':
        result.push(row('You', method.name + ' (simulated)', 'Pretend payment approved', 'Approval alone does not unlock the spot.'));
        result.push(row(app, seller, 'Retry with simulated proof', method.id === 'paypal'
          ? 'minutegate-payment: reference=' + quote.reference + '; order=' + method.artifact
          : method.artifact + ' (illustrative, not specified by MinuteGate 0.1).'));
        break;
      case 'parked':
        result.push(row(seller, app, 'Verification passed; demo pass issued', '200 OK (simulated). ' + method.check));
        break;
      case 'declined':
        result.push(row('You', app, 'Pretend payment declined', 'No demo pass issued.'));
        break;
      case 'unverified':
        result.push(row(seller, app, 'Simulated payment not verified', 'The simulated amount did not match the quote. No demo pass issued.'));
        break;
    }
  }
  return result;
}

export function project(current) {
  const { stage, vendorId, methodId, reference } = current.path.at(-1);
  const vendor = VENDORS[vendorId] ?? null;
  const method = METHODS[methodId] ?? null;
  const quote = vendor !== null && stage !== 'request'
    ? { reference, amountCents: vendor.amountCents, currency: 'USD', minutes: 30 } : null;
  return {
    stage, vendor, method, quote, enabledActions: enabledActions(stage),
    transcript: transcriptFor(current.path, vendor, method, quote),
    pass: stage === 'parked' ? { id: 'PASS_' + reference, vendorId, reference } : null,
    carPosition: stage === 'parked' ? 'parked' : vendor ? 'waiting' : 'street'
  };
}
