import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { StripeTestAdapter } from "../src/adapters/stripe-test.js";
import { QuoteStore } from "../src/quote-store.js";
const now = 1_000_000_000;
const quote = { id:"quote-a", billerId:"sample-api", payeeId:"stripe-sandbox", resourceId:"api", currency:"USD" as const,
  amountMinor:123, expiresAt:now+3_600_000, methods:["stripe-test"] };
const session = {id:"cs_test_fixture", livemode:false, url:"https://checkout.stripe.com/c/pay/test", expires_at:quote.expiresAt/1000,
  client_reference_id:quote.id, metadata:{biller_id:quote.billerId,resource_id:quote.resourceId},
  currency:"usd",amount_total:123,status:"complete",payment_status:"paid",
  payment_intent:{latest_charge:{id:"ch_test_fixture",paid:true,captured:true,livemode:false,amount_captured:123,currency:"usd",status:"succeeded",created:(now+1000)/1000}}};
function issued(path = ":memory:") {
  const store = new QuoteStore(path);
  if (!store.get(quote.id)) store.issue(quote);
  return store;
}
test("Stripe test lane rejects live keys, short deadlines and live provider responses", async () => {
  const liveStore = new QuoteStore(":memory:");
  assert.throws(()=>new StripeTestAdapter("sk_live_fixture", liveStore));
  liveStore.close();
  let calls = 0;
  const store = issued();
  const adapter = new StripeTestAdapter("sk_test_fixture", store, async ()=>{calls++;return Response.json({...session,livemode:true});});
  await assert.rejects(adapter.start({...quote,expiresAt:now+900_000},now));
  assert.equal(calls,0);
  await assert.rejects(adapter.start(quote,now));
  assert.deepEqual(await adapter.verify(quote,session.id),{status:"failed"});
  store.close();
});
test("Stripe test adapter uses stable checkout idempotency and verifies provider-paid charge", async () => {
  const idempotency: string[] = [];
  const store = issued();
  const adapter = new StripeTestAdapter("sk_test_fixture", store, async (_url, options)=>{
    if(options?.method==="POST"){
      idempotency.push(new Headers(options.headers).get("Idempotency-Key")!);
      assert.equal(new URLSearchParams(String(options.body)).get("expires_at"),String(session.expires_at));
    }
    return Response.json(session);
  });
  const first = await adapter.start(quote,now);
  assert.equal(first.id,session.id);
  await adapter.start(quote,now);
  assert.equal(idempotency[0],idempotency[1]);
  const paid = await adapter.verify(quote,first.id);
  assert.equal(paid.status,"settled");
  if(paid.status==="settled") assert.equal(paid.settledAt,now+1000);
  assert.deepEqual(await adapter.verify({...quote,billerId:"other"},first.id),{status:"failed"});
  store.close();
});
test("unpaid session never results in settlement", async () => {
  const store = new QuoteStore(":memory:");
  for(const status of ["open","expired"]){
    const a = new StripeTestAdapter("sk_test_fixture", store, async()=> Response.json({...session,status,payment_status:"unpaid"}));
    assert.deepEqual(await a.verify(quote,session.id),{status:status==="open"?"pending":"failed"});
  }
  store.close();
});
test("refunded charge never results in settlement", async () => {
  const store = new QuoteStore(":memory:");
  const a = new StripeTestAdapter("sk_test_fixture", store, async()=> Response.json({
    ...session, payment_intent:{latest_charge:{...session.payment_intent.latest_charge, refunded:true}},
  }));
  assert.deepEqual(await a.verify(quote,session.id),{status:"failed"});
  store.close();
});
test("partially refunded charge never results in settlement", async () => {
  const store = new QuoteStore(":memory:");
  const a = new StripeTestAdapter("sk_test_fixture", store, async()=> Response.json({
    ...session, payment_intent:{latest_charge:{...session.payment_intent.latest_charge, amount_refunded:1}},
  }));
  assert.deepEqual(await a.verify(quote,session.id),{status:"failed"});
  store.close();
});
test("disputed charge never results in settlement", async () => {
  const store = new QuoteStore(":memory:");
  const a = new StripeTestAdapter("sk_test_fixture", store, async()=> Response.json({
    ...session, payment_intent:{latest_charge:{...session.payment_intent.latest_charge, disputed:true}},
  }));
  assert.deepEqual(await a.verify(quote,session.id),{status:"failed"});
  store.close();
});
test("first start with less than 31 minutes remaining is rejected", async () => {
  let posts = 0;
  const store = issued();
  const adapter = new StripeTestAdapter("sk_test_fixture", store, async ()=>{posts++; return Response.json(session);});
  await assert.rejects(adapter.start({...quote,expiresAt:now+1_800_000},now));
  assert.equal(posts,0);
  store.close();
});
test("lost Stripe response then a fresh adapter and store still recover the session", async () => {
  const dir = mkdtempSync(join(tmpdir(),"mg-stripe-"));
  const path = join(dir,"quotes.sqlite");
  const created = new Map<string, typeof session>();
  let loseResponse = true;
  const request: typeof fetch = async (_url, options)=>{
    if(options?.method==="POST"){
      const key = new Headers(options.headers).get("Idempotency-Key")!;
      if(!created.has(key)) created.set(key, session);
      if(loseResponse){ loseResponse = false; throw new Error("lost Stripe response"); }
      return Response.json(created.get(key)!);
    }
    return Response.json(session);
  };
  const first = issued(path);
  try {
    await assert.rejects(new StripeTestAdapter("sk_test_fixture", first, request).start(quote,now));
    assert.equal(created.size,1);
  } finally { first.close(); }
  const restarted = issued(path);
  try {
    const retry = await new StripeTestAdapter("sk_test_fixture", restarted, request).start(quote, now+1_800_000);
    assert.equal(retry.id, session.id);
    assert.equal(created.size,1);
  } finally { restarted.close(); rmSync(dir,{recursive:true,force:true}); }
});
test("expired quote retry on a fresh instance is rejected without calling Stripe", async () => {
  const dir = mkdtempSync(join(tmpdir(),"mg-stripe-"));
  const path = join(dir,"quotes.sqlite");
  let posts = 0;
  const request: typeof fetch = async (_url, options)=>{
    if(options?.method==="POST") posts++;
    return Response.json(session);
  };
  const first = issued(path);
  try {
    await new StripeTestAdapter("sk_test_fixture", first, request).start(quote,now);
    assert.equal(posts,1);
  } finally { first.close(); }
  const restarted = issued(path);
  try {
    await assert.rejects(new StripeTestAdapter("sk_test_fixture", restarted, request).start(quote, quote.expiresAt));
    assert.equal(posts,1);
  } finally { restarted.close(); rmSync(dir,{recursive:true,force:true}); }
});
test("a different quote or biller still needs 31 minutes on first start", async () => {
  let posts = 0;
  const store = issued();
  const adapter = new StripeTestAdapter("sk_test_fixture", store, async (_url, options)=>{
    if(options?.method==="POST") posts++;
    return Response.json(session);
  });
  await adapter.start(quote,now);
  assert.equal(posts,1);
  await assert.rejects(adapter.start({...quote,id:"quote-b",expiresAt:now+1_800_000},now));
  await assert.rejects(adapter.start({...quote,billerId:"other-biller",expiresAt:now+1_800_000},now));
  assert.equal(posts,1);
  store.close();
});
test("24-hour start bound still applies on a retry", async () => {
  let posts = 0;
  const store = issued();
  const adapter = new StripeTestAdapter("sk_test_fixture", store, async (_url, options)=>{
    if(options?.method==="POST") posts++;
    return Response.json(session);
  });
  await adapter.start(quote,now);
  assert.equal(posts,1);
  await assert.rejects(adapter.start({...quote,expiresAt:now+86_400_000+60_000},now));
  assert.equal(posts,1);
  store.close();
});
