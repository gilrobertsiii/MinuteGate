export const VENDORS = Object.freeze(Object.fromEntries([
  ['meter', 'City Meter', 200], ['garage', 'Market Street Garage', 600],
  ['driveway', 'FanParking.Space driveway', 400]
].map(([id, name, amountCents]) => [id, Object.freeze({ id, name, amountCents })])));

export const METHODS = Object.freeze(Object.fromEntries([
  ['paypal', 'PayPal', 'DEMO_ORDER_01', 'Check the matching order and completed capture.'],
  ['bitcoin', 'Bitcoin on-chain', 'DEMO_BTC_TRANSFER', 'Check the expected amount, destination and confirmation condition.'],
  ['lightning', 'Bitcoin Lightning', 'DEMO_INVOICE_NOT_PAYABLE', 'Check that the expected invoice and amount match and that it is settled.'],
  ['usdc', 'USDC', 'DEMO_USDC_TRANSFER', 'Check the sample network, USDC token, amount, recipient and confirmation.'],
  ['pyusd', 'PYUSD', 'DEMO_PYUSD_TRANSFER', 'Check the sample network, PYUSD token, amount, recipient and confirmation.'],
  ['venmo', 'Venmo', 'DEMO_VENMO_RESULT', 'Check the matching reference, amount and simulated provider-confirmed result.']
].map(([id, name, artifact, check]) => [id, Object.freeze({ id, name, artifact, check })])));
