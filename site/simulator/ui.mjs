import { initialState, transition, project } from './model.mjs';
import { VENDORS, METHODS } from './fixtures.mjs';

const $ = (id) => document.getElementById(id);
const street = document.querySelector('.street');
const prices = new Intl.NumberFormat('en-US', { style: 'currency', currency: 'USD' });
const headings = {
  select: 'Start a parking request',
  request: '1 of 5 · Request parking',
  quote: '2 of 5 · Review the quote',
  approval: '3 of 5 · Approve pretend payment',
  verification: '4 of 5 · Verify payment',
  parked: '5 of 5 · Demo parking pass',
  declined: 'Pretend payment declined',
  unverified: 'Simulated payment not verified'
};
let state = initialState();
let choosingMethod = false;

function button(label, handler, primary = false) {
  const element = document.createElement('button');
  element.type = 'button';
  element.textContent = label;
  if (primary) element.classList.add('primary');
  element.addEventListener('click', handler);
  return element;
}

function dispatch(type, params = {}) {
  const next = transition(state, { type, ...params });
  if (next === state) return;
  state = next;
  choosingMethod = false;
  render();
  $('step').focus();
}

for (const vendor of Object.values(VENDORS)) {
  const item = document.createElement('li');
  const choice = button(vendor.name, () => dispatch('SELECT_VENDOR', { vendorId: vendor.id }));
  choice.dataset.vendor = vendor.id;
  item.append(choice);
  $('vendors').append(item);
}

for (const method of Object.values(METHODS)) {
  $('methods').append(button(method.name + ' · Simulated', () => dispatch('REPLAY_METHOD', { methodId: method.id })));
}

function render() {
  const { stage, vendor, method, quote, transcript, pass, carPosition } = project(state);
  $('step').textContent = headings[stage];
  street.dataset.position = carPosition;
  street.dataset.vendor = vendor?.id ?? '';
  $('announcement').textContent = carPosition === 'parked' ? 'Car is parked.' :
    carPosition === 'waiting' ? 'Car is waiting outside.' : 'Car is on the street.';
  $('vendors').querySelectorAll('button').forEach((control) => {
    control.setAttribute('aria-pressed', String(control.dataset.vendor === vendor?.id));
  });

  const quoteEl = $('quote');
  quoteEl.hidden = !quote;
  quoteEl.textContent = quote ? 'Demo quote: ' + prices.format(quote.amountCents / 100) +
    ' upfront · ' + quote.minutes + ' minutes · ' + vendor.name : '';
  const passEl = $('pass');
  passEl.hidden = !pass;
  passEl.textContent = pass ? 'Demo pass: ' + pass.id + ' · ' + vendor.name : '';

  const descriptions = {
    select: 'Choose a spot on this block to begin.',
    request: 'The car asks ' + (vendor?.name ?? 'the vendor') + ' for a 30-minute parking session.',
    quote: 'The vendor replies: Payment required. Pay the fixed quote before you can park.',
    approval: (method?.name ?? 'PayPal') + ' · Simulated. ' + ('Placeholder: ' + method?.artifact + '. ' + method?.check) +
      (method?.id && method.id !== 'paypal' ? ' Illustrative, not specified by MinuteGate 0.1.' : ''),
    verification: 'The car retries with a simulated payment reference. The vendor must check the result against the quote. Approving payment alone is not enough.',
    parked: 'The vendor verified the simulated payment and issued the demo pass. The car can pull in now.',
    declined: 'You declined the pretend payment. No pass issued.',
    unverified: 'The simulated payment amount did not match the quote. No pass issued.'
  };
  $('description').textContent = descriptions[stage];

  const actions = $('actions');
  actions.replaceChildren();
  const add = (label, type, params, primary) =>
    actions.append(button(label, () => dispatch(type, params), primary));
  if (stage !== 'select') add('Back', 'BACK');
  if (stage === 'request') add('Ask for a quote', 'NEXT', {}, true);
  if (stage === 'quote') add('Continue to pretend payment', 'NEXT', {}, true);
  if (stage === 'approval') {
    add('Approve pretend payment', 'APPROVE', {}, true);
    add('Decline pretend payment', 'DECLINE');
  }
  if (stage === 'verification') {
    add('Verify and issue demo pass', 'VERIFY', {}, true);
    add('Try an unverified payment', 'VERIFY', { outcome: 'unverified' });
  }
  if (stage === 'parked') {
    actions.append(button('Replay with another payment type', () => {
      choosingMethod = true;
      $('playground').hidden = false;
      $('playground-heading').focus();
    }, true));
  }
  if (['parked', 'declined', 'unverified'].includes(stage)) add('Try another spot', 'CHOOSE_ANOTHER_SPOT');
  if (stage !== 'select') add('Restart', 'RESTART');
  $('playground').hidden = !choosingMethod;

  $('messages').hidden = !transcript.length;
  if (stage === 'select') $('messages').open = false;
  $('transcript').replaceChildren(...transcript.map(({ from, to, label, detail }) => {
    const item = document.createElement('li');
    const title = document.createElement('strong');
    title.textContent = from + ' → ' + to + ': ' + label;
    item.append(title);
    if (detail) {
      const data = document.createElement('pre');
      data.textContent = typeof detail === 'string' ? detail : JSON.stringify(detail, null, 2);
      item.append(data);
    }
    return item;
  }));
}

render();
document.querySelector('.play').hidden = false;
$('fallback').hidden = true;
