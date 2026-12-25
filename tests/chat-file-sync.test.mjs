import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import test from "node:test";
import * as Y from "yjs";
import "../scripts/validation-typescript-loader.mjs";
const { accessChatFile, prepareChatFile } = await import("../lib/chat-file-store.ts");
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");

test("collaboration merges concurrent edits, retries and preserves the original bytes and CRLF", async () => {
  const original = Buffer.from("\uFEFF甲,乙\r\n");
  const file = await prepareChatFile({name:"清单.csv", data:original.toString("base64")});
  const row = { original_encrypted:file.original,metadata_encrypted:file.metadata,state_encrypted:file.state,
    revision:1,updated_at:new Date(),author:"甲" };
  const tx = {prepare(sql){return {bind(...args){return {first(){
    if (sql.startsWith("UPDATE")) {
      assert.deepEqual(args.slice(2),[9,31]);
      row.state_encrypted=args[0]; row.revision++;
    } else {
      assert.match(sql,/m.sender_id=\? OR m.recipient_id=\?/);
      assert.deepEqual(args.slice(1),[9,31,4,4]);
    }
    return {...row};
  }}}}}};
  const call = (args={})=>accessChatFile(tx,{messageId:31,companyId:9,userId:4,name:"甲",since:0,...args});
  const start=await (await call()).json();
  function edit(pos,value) {
    const doc=new Y.Doc();
    const text=doc.getText("content");
    Y.applyUpdate(doc,Buffer.from(start.state,"base64"));
    assert.equal(text.toString(),"甲,乙\n");
    const clock=Y.encodeStateVector(doc);
    text.insert(pos,value);
    const update = Buffer.from(Y.encodeStateAsUpdate(doc,clock));
    doc.destroy();
    return update;
  }
  const a=edit(0,"旧"), b=edit(2,"新");
  await call({update:b});
  await call({update:a});
  assert.equal((await (await call({update:a})).json()).version,3);
  assert.equal((await call({since:3})).status,204);
  assert.deepEqual(Buffer.from(await (await call({download:true})).arrayBuffer()),Buffer.from("\uFEFF旧甲,新乙\r\n"));
  assert.deepEqual(Buffer.from(await (await call({download:true,original:true})).arrayBuffer()),original);
  assert.equal(row.revision,3);
});

test("ordinary file downloads do not silently convert content to editable UTF-8",async ()=>{
  for (const [name,bytes] of [["样表.xlsx",[80,75]],["数据.txt",[255,254,0,0]],["规格.pdf",[10,13]]]){
    const file=await prepareChatFile({name,data:Buffer.from(bytes).toString("base64")});
    assert.equal(file.state,null);
  }
});
