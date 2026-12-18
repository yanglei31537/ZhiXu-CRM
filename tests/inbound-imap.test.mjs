import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import dns from "node:dns/promises";
import { syncBuiltinESMExports } from "node:module";
import { ImapFlow } from "imapflow";
const { readInbox } = await import("../lib/inbound-imap.ts");

// All addresses, credentials and messages are fixtures. No socket, DNS query,
// database, durable profile or real mailbox is used by these tests.
const settings = { host: "imap.example.test", username: "reader@example.test", password: "test-only-code" };
const cursor = { uidValidity: "51", lastUid: 20 };
const date = "2026-06-09T03:04:00.000Z";
const headers = "From: Test <BUYER@EXAMPLE.TEST>\r\nSubject: =?UTF-8?B?6K+i5Lu3?=\r\nMessage-ID: <test-1@example.test>\r\n";
function sample(text = "请提供清单", extra = {}) {
  const body = Buffer.from(text);
  return {
    body, headers, internalDate: date, size: body.length+400,
    bodyStructure: { type: "text/plain", size: body.length, encoding: "8bit", parameters: { charset: "UTF-8" } }, ...extra,
  };
}

function fixture(t, messages = {}, changes = {}) {
  process.env.EMAIL_SMTP_ALLOWED_HOSTS = "";
  const uids = Object.keys(messages).map(Number);
  const calls = { close: 0, dns: 0, connect: 0, ranges: [], details: [], body: [], fetches: 0 };
  t.mock.method(dns, "lookup", async () => {
    calls.dns++;
    return changes.addresses ?? [{ address: "192.0.2.7", family: 4 }];
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  t.mock.method(globalThis, "fetch", async () => { calls.fetches++; throw new Error("unexpected network"); });
  const mock = (name, fn) => t.mock.method(ImapFlow.prototype, name, fn);
  mock("connect", async function () {
    calls.connect++;
    calls.client = this;
    if (changes.connect) await changes.connect(this);
  });
  mock("mailboxOpen", async (path, opts) => {
    assert.equal(path, "INBOX");
    assert.deepEqual(opts, {readOnly:true});
    return { uidNext: Math.max(20, ...uids)+1, uidValidity: 51n, readOnly:true, ...changes.box };
  });
  mock("search", async (query, opts) => {
    assert.equal(opts.uid, true);
    calls.ranges.push(query.uid);
    const [low,high] = query.uid.split(":").map(Number);
    return changes.search ?? uids.filter(uid => uid>=low && uid<=high).reverse();
  });
  mock("fetchAll", async (ids, query, opts) => {
    assert.equal(opts.uid, true);
    assert.ok(ids.length && ids.length<=20);
    assert.ok(!query.source && !query.bodyParts && !query.flags);
    if (query.bodyStructure) {
      assert.ok(query.headers.includes("From"));
      calls.details.push(...ids);
      return ids.map(uid => ({
        uid, bodyStructure: messages[uid].bodyStructure, headers: Buffer.from(messages[uid].headers+"\r\n"),
      }));
    }
    assert.ok(query.internalDate && query.size);
    return ids.map(uid => ({uid, size: messages[uid].size, internalDate: messages[uid].internalDate}));
  });
  mock("fetchOne", async function (id, query, opts) {
    const uid = Number(id);
    assert.equal(opts.uid, true);
    assert.ok(!query.source && !query.flags && query.bodyParts.length===1);
    const {key, start, maxLength} = query.bodyParts[0];
    assert.equal(start, 0);
    assert.equal(maxLength, 128*1024);
    calls.body.push([uid, key]);
    if (changes.fetch) return changes.fetch(this, uid);
    return {uid, bodyParts: new Map([[key, messages[uid].body.subarray(0, maxLength)]])};
  });
  mock("close", () => { calls.close++; });
  return calls;
}

test("first connection, UIDVALIDITY reset and empty intervals read no history and pin TLS", async t => {
  const calls = fixture(t, {21:sample()});
  for (const previous of [null, { uidValidity:"50",lastUid:65 }, { uidValidity:"51",lastUid:21 }]) {
    assert.deepEqual(await readInbox(settings,previous), { uidValidity:"51", lastUid:21, items:[] });
  }
  assert.equal(calls.dns,3);
  assert.equal(calls.close,3);
  assert.deepEqual(calls.ranges,[]);
  assert.deepEqual(calls.body,[]);
  const options = calls.client.options;
  assert.equal(options.host,"192.0.2.7");
  assert.equal(options.port,993);
  assert.equal(options.servername,settings.host);
  assert.equal(options.tls.servername,settings.host);
  assert.ok(options.secure && options.tls.rejectUnauthorized && options.disableAutoIdle);
  assert.equal(options.tls.minVersion,"TLSv1.2");
  assert.equal(options.logger,false);
  assert.ok(!options.logRaw && !options.emitLogs);
});

test("a mixed public/private DNS answer is rejected before opening IMAP", async t => {
  const calls = fixture(t, {}, {addresses:[{address:"192.0.2.7",family:4}, {address:"127.0.0.1",family:4}]});
  await assert.rejects(readInbox(settings,null), /受限/);
  assert.equal(calls.connect,0);
});

test("sparse UIDs are ordered, capped at 20, and resumed without repeats or a wildcard", async t => {
  const messages = Object.fromEntries(Array.from({length:23}, (_,i)=>[21+2*i,sample()]));
  const calls = fixture(t,messages);
  const first = await readInbox(settings,cursor);
  assert.equal(first.items.length,20);
  assert.equal(first.lastUid,59);
  const second = await readInbox(settings,first);
  assert.equal(second.items.length,3);
  assert.equal(second.lastUid,65);
  assert.deepEqual([...first.items,...second.items].map(m=>m.uid), Object.keys(messages).map(Number));
  assert.deepEqual(calls.ranges,["21:65","60:65"]);
  assert.equal(calls.body.length,23);
});

test("only selected plain part is requested, inline filename and attached message are never read", async t => {
  const body = Buffer.from("实际\0需求\r\n请报价").toString("base64");
  const structure = {type:"multipart/mixed", childNodes:[
    {type:"text/plain", disposition:"inline", dispositionParameters:{filename:"summary.txt"},size:41},
    {type:"message/rfc822", childNodes:[{type:"text/plain",size:100}]},
    {type:"multipart/alternative", childNodes:[
      {type:"text/html",part:"3.1",size:123},
      {type:"text/plain",part:"3.2",size:body.length,encoding:"base64"},
    ]},
    {type:"application/pdf",disposition:"attachment",size:4000},
  ]};
  const calls = fixture(t,{21:sample(body,{bodyStructure:structure,size:6000})});
  const result = await readInbox(settings,cursor);
  assert.deepEqual(calls.body,[[21,"3.2"]]);
  assert.deepEqual(result.items[0].message, {
    from:"buyer@example.test", subject:"询价", messageId:"<test-1@example.test>",
    receivedAt:date, text:"实际需求\n请报价", attachments:3, truncated:false,
  });
});

test("HTML becomes inert text and long messages are clipped without splitting emoji", async t => {
  const html = '<html><body><style>.secret{color:red}</style><p>询价 &amp; 交期</p><img src="https://pixel.invalid/"><script>ignore_me()</script></body></html>';
  const calls = fixture(t, {
    21:sample(html,{bodyStructure:{type:"text/html",size:Buffer.byteLength(html)}}),
    22:sample("a".repeat(11999)+"🚩"+"b".repeat(150000)),
  });
  const {items} = await readInbox(settings,cursor);
  assert.equal(items[0].message?.text,"询价 & 交期");
  assert.equal(items[1].message.text,"a".repeat(11999));
  assert.equal(items[1].message.truncated,true);
  assert.equal(calls.fetches,0);
});

test("oversized messages, ambiguous senders, reports and malformed parts advance as null, then good mail works", async t => {
  const calls = fixture(t, {
    21:sample("too big",{size:10*1024*1024+1}),
    22:sample("bad",{headers:"From: one@example.test, two@example.test\r\n"}),
    23:sample("bad",{headers:headers+"From: other@example.test\r\n"}),
    24:sample("receipt",{headers:headers+"Auto-Submitted: auto-replied\r\n"}),
    25:sample("notice",{bodyStructure:{type:"multipart/report",childNodes:[{type:"text/plain",size:4}]}}),
    26:sample("bounce",{headers:headers+"Return-Path: <>\r\n"}),
    27:sample("receipt",{headers:"From: one@example.test\r\nSubject: 自动回复：休假\r\n"}),
    28:sample("bad",{internalDate:"invalid"}),
    29:sample("bad",{bodyStructure:{type:"text/plain",size:3,parameters:{name:"file.txt"}}}),
    30:sample("bad",{bodyStructure:{type:"multipart/mixed",childNodes:[{type:"text/plain",size:4,part:"2"}]}}),
    31:sample("ok"),
  });
  const result = await readInbox(settings,cursor);
  assert.ok(result.items.slice(0,-1).every(item=>item.message===null));
  assert.ok(!calls.details.includes(21));
  assert.deepEqual(calls.body,[[31,"text"]]);
  assert.equal(result.items.at(-1).message.text,"ok");
  assert.equal(result.lastUid,31);
});

test("on connection errors only a fixed public message is exposed", async t => {
  const calls = fixture(t,{}, {connect:async ()=>{throw new Error(settings.username + settings.password);}});
  await assert.rejects(readInbox(settings,null), error => {
    assert.ok(!error.cause);
    assert.doesNotMatch(error.stack,/test-only-code|reader@/);
    return true;
  });
  assert.equal(calls.close,1);
});

test("disconnect during body fetch cancels the batch before any next fetch", async t => {
  const calls = fixture(t,{21:sample(),22:sample()},{fetch:async client => {
    client.emit("close");
    return false;
  }});
  await assert.rejects(readInbox(settings,cursor), /中断/);
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(calls.body,[[21,"text"]]);
  assert.equal(calls.close,1);
});

test("the deadline closes the connection and a late reply cannot start another read", async t => {
  t.mock.timers.enable({apis:["setTimeout"]});
  const delayed = Promise.withResolvers();
  const calls = fixture(t,{21:sample(),22:sample()},{fetch:()=>delayed.promise});
  const job = readInbox(settings,cursor);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.body.length,1);
  t.mock.timers.tick(40_000);
  await assert.rejects(job,/超时/);
  delayed.resolve(false);
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls.close,1);
  assert.deepEqual(calls.body,[[21,"text"]]);
});
