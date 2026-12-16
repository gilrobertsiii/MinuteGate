import assert from "node:assert/strict";
import test from "node:test";
import { StripeTestAdapter } from "../src/adapters/stripe-test.js";
const now = 1_000_000_000;
const quote = { id:"quote-a", billerId:"sample-api", payeeId:"stripe-sandbox", resourceId:"api", currency:"USD" as const,
  amountMinor:123, expiresAt:now+3_600_000, methods:["stripe-test"] };
const session = {id:"cs_test_fixture", livemode:false, url:"https://checkout.stripe.com/c/pay/test", expires_at:quote.expiresAt/1000,
  client_reference_id:quote.id, metadata:{biller_id:quote.billerId,resource_id:quote.resourceId},
  currency:"usd",amount_total:123,status:"complete",payment_status:"paid",
  payment_intent:{latest_charge:{id:"ch_test_fixture",paid:true,captured:true,livemode:false,amount_captured:123,currency:"usd",status:"succeeded",created:(now+1000)/1000}}};
test("Stripe test lane rejects live keys, short deadlines and live provider responses", async () => {
  assert.throws(()=>new StripeTestAdapter("sk_live_fixture"));
  let calls = 0;
  const adapter = new StripeTestAdapter("sk_test_fixture", async ()=>{calls++;return Response.json({...session,livemode:true});});
  await assert.rejects(adapter.start({...quote,expiresAt:now+900_000},now));
  assert.equal(calls,0);
  await assert.rejects(adapter.start(quote,now));
  assert.deepEqual(await adapter.verify(quote,session.id),{status:"failed"});
});
test("Stripe test adapter uses stable checkout idempotency and verifies provider-paid charge", async () => {
  const idempotency: string[] = [];
  const adapter = new StripeTestAdapter("sk_test_fixture", async (_url, options)=>{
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
});
test("unpaid session never results in settlement", async () => {
  for(const status of ["open","expired"]){
    const a = new StripeTestAdapter("sk_test_fixture", async()=> Response.json({...session,status,payment_status:"unpaid"}));
    assert.deepEqual(await a.verify(quote,session.id),{status:status==="open"?"pending":"failed"});
  }
});
test("refunded charge never results in settlement", async () => {
  const a = new StripeTestAdapter("sk_test_fixture", async()=> Response.json({
    ...session, payment_intent:{latest_charge:{...session.payment_intent.latest_charge, refunded:true}},
  }));
  assert.deepEqual(await a.verify(quote,session.id),{status:"failed"});
});
test("partially refunded charge never results in settlement", async () => {
  const a = new StripeTestAdapter("sk_test_fixture", async()=> Response.json({
    ...session, payment_intent:{latest_charge:{...session.payment_intent.latest_charge, amount_refunded:1}},
  }));
  assert.deepEqual(await a.verify(quote,session.id),{status:"failed"});
});
test("disputed charge never results in settlement", async () => {
  const a = new StripeTestAdapter("sk_test_fixture", async()=> Response.json({
    ...session, payment_intent:{latest_charge:{...session.payment_intent.latest_charge, disputed:true}},
  }));
  assert.deepEqual(await a.verify(quote,session.id),{status:"failed"});
});
test("first start with less than 31 minutes remaining is rejected", async () => {
  let posts = 0;
  const adapter = new StripeTestAdapter("sk_test_fixture", async ()=>{posts++; return Response.json(session);});
  await assert.rejects(adapter.start({...quote,expiresAt:now+1_800_000},now));
  assert.equal(posts,0);
});
test("retry of the same idempotency key recovers a lost checkout session", async () => {
  const created = new Map<string, typeof session>();
  let loseResponse = true;
  const adapter = new StripeTestAdapter("sk_test_fixture", async (_url, options)=>{
    if(options?.method==="POST"){
      const key = new Headers(options.headers).get("Idempotency-Key")!;
      const existing = created.get(key);
      if(!existing) created.set(key, session);
      if(loseResponse){ loseResponse = false; throw new Error("lost Stripe response"); }
      return Response.json(created.get(key)!);
    }
    return Response.json(session);
  });
  await assert.rejects(adapter.start(quote,now));
  assert.equal(created.size,1);
  const retry = await adapter.start(quote, now+1_800_000);
  assert.equal(retry.id, session.id);
  assert.equal(created.size,1);
});
test("a different quote or biller still needs 31 minutes on first start", async () => {
  let posts = 0;
  const adapter = new StripeTestAdapter("sk_test_fixture", async (_url, options)=>{
    if(options?.method==="POST") posts++;
    return Response.json(session);
  });
  await adapter.start(quote,now);
  assert.equal(posts,1);
  await assert.rejects(adapter.start({...quote,id:"quote-b",expiresAt:now+1_800_000},now));
  await assert.rejects(adapter.start({...quote,billerId:"other-biller",expiresAt:now+1_800_000},now));
  assert.equal(posts,1);
});
