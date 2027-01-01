# Parking simulator review

This static teaching tool is separate from the payment runtime. All payment
references are fictional, and the page cannot contact a provider.

## Local checks

Run `npm ci`, `npm test`, `node --test test/site-simulator.test.mjs` and
`npm run quickstart:mock` from the project root. Serve the site using
`python3 -m http.server 8789 --bind 127.0.0.1 --directory site`, then open the
homepage and select **Park an AI Car**.

## Browser checks

1. Start at the meter. Read the request and $2.00 fixed quote. Open the
   transcript and verify that later exchanges are absent.
2. Approve the pretend payment. The car must still be waiting. Verify the
   payment and confirm that a demo pass appears and the car parks.
3. Back up from parked. The pass and successful verification entry must
   disappear. Select the unverified example and confirm it cannot park.
4. Back up, verify again, then replay with Lightning. The quote terms stay
   the same, but the prior pass and reference are gone. Try each of the
   other payment choices. All are explicitly simulated.
5. Pick the garage or driveway. Confirm that the meter's outcome is gone and
   that the new quote matches the vendor. Check Restart and a page reload.
6. Repeat at 320px and desktop widths, with keyboard only and reduced motion.
   Check the no-JavaScript walkthrough. The site's quickstart remains linked.
7. Inspect network and storage through the interaction. Expect static
   same-origin assets only, no provider calls or new storage. Confirm that
   the effective page CSP prohibits connections and form submissions.

Before merge, record the exact head, CI result, and Preview URL on the draft
PR. Check mobile Safari/WebKit separately before promotion. Roll back both
the homepage link and the simulator route if removal is needed.
