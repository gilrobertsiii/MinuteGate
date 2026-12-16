import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { startSandboxGate, syntheticMockPayments } from "../src/sandbox-gate.js";
import { QuoteStore } from "../src/quote-store.js";
import type { Quote } from "../src/payment-adapter.js";

test("two billers quote and fulfill over HTTP; pending, wrong biller and restart stay safe", async () => {
  const tmp = mkdtempSync(join(tmpdir(),"mg-gate-"));
  const payments = syntheticMockPayments();
  let store = new QuoteStore(join(tmp,"gate.sqlite"));
  let server = await startSandboxGate(store,payments.adapters);
  const stop = async () => { server.close(); await once(server,"close"); store.close(); };
  const url = () => "http://127.0.0.1:" + (server.address() as {port:number}).port;
  const send = (biller:string,quoteId:string,proof:string,method="mock") => fetch(url()+"/sandbox/"+biller,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({quoteId,method,proof})
  });
  try {
    const quoted = await Promise.all(["api","parking"].map(async (biller)=>{
      const res = await fetch(url()+"/sandbox/"+biller);
      assert.equal(res.status,402); assert.equal(res.headers.get("cache-control"),"no-store");
      return await res.json() as Quote;
    }));
    const [api, parking] = quoted;
    assert.notEqual(api.billerId,parking.billerId);
    assert.notEqual(api.payeeId,parking.payeeId);
    assert.equal((await send("api",api.id,"unpaid")).status,202);
    assert.equal((await send("api",api.id,"unpaid","other")).status,409);
    const paid = payments.settle(api);
    assert.equal((await send("parking",api.id,paid)).status,404);
    const first = await send("api",api.id,paid);
    assert.equal(first.status,200);
    assert.equal(first.headers.get("cache-control"),"no-store");
    const receipt = await first.json();
    const parkingPaid = await send("parking",parking.id,payments.settle(parking));
    assert.equal(parkingPaid.status,200);
    assert.notDeepEqual(await parkingPaid.json(),receipt);
    await stop();
    store = new QuoteStore(join(tmp,"gate.sqlite"));
    server = await startSandboxGate(store,payments.adapters);
    const results = await Promise.all([send("api",api.id,paid),send("api",api.id,paid)]);
    for (const res of results) { assert.equal(res.status,200); assert.deepEqual(await res.json(),receipt); }
  } finally { if(server.listening) await stop(); rmSync(tmp,{recursive:true,force:true}); }
});

test("a proof settled for one biller cannot fulfil another", async () => {
  const tmp = mkdtempSync(join(tmpdir(),"mg-gate-"));
  const payments = syntheticMockPayments();
  const store = new QuoteStore(join(tmp,"gate.sqlite"));
  const server = await startSandboxGate(store,payments.adapters);
  const url = () => "http://127.0.0.1:" + (server.address() as {port:number}).port;
  const send = (biller:string,quoteId:string,proof:string) => fetch(url()+"/sandbox/"+biller,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({quoteId,method:"mock",proof})
  });
  try {
    const [api, parking] = await Promise.all(["api","parking"].map(async (biller)=>{
      const res = await fetch(url()+"/sandbox/"+biller);
      assert.equal(res.status,402);
      return await res.json() as Quote;
    }));
    const paid = payments.settle(api);
    const cross = await send("parking", parking.id, paid);
    assert.equal(cross.status, 409);
    assert.deepEqual(await cross.json(), {status:"failed"});
    assert.equal((await send("api", api.id, paid)).status, 200);
  } finally {
    if (server.listening) { server.close(); await once(server,"close"); }
    store.close();
    rmSync(tmp,{recursive:true,force:true});
  }
});
