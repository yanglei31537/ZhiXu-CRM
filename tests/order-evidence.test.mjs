import assert from "node:assert/strict";
import test from "node:test";
import { randomBytes } from "node:crypto";
import sharp from "sharp";
import "../scripts/validation-typescript-loader.mjs";
const {prepareEvidence, saveEvidence} = await import("../lib/order-evidence.ts");
const {decryptSecret, encryptSecret} = await import("../lib/secrets.ts");
const {reviewSourceImage} = await import("../lib/review-source-image.ts");
const {normalizeImage} = await import("../lib/safe-image.ts");
process.env.DATA_ENCRYPTION_KEY = randomBytes(32).toString("hex");

test("evidence is optional and limits notes and unsupported files before posting", async () => {
  assert.deepEqual(await prepareEvidence(undefined), []);
  assert.deepEqual(await prepareEvidence({note:" \n",images:[]}), []);
  for (const input of [
    {note:"字".repeat(2001)}, {images:Array(5).fill({})},
    {images:[{mime:"image/jpeg",data:"test"}]}, {images:[{mime:"image/png",data:"!@#$"}]}
  ]) await assert.rejects(prepareEvidence(input), e => [400,415].includes(e.status));
});

test("one encrypted note and two normalized order images share the scoped transaction", async () => {
  const img = await sharp({create:{width:100,height:48,channels:3,background:"#ec512f"}}).withMetadata({orientation:6}).png().toBuffer();
  const picture = {mime:"image/png",data:img.toString("base64")};
  const parts=await prepareEvidence({note:"  客户备注\n核对规格  ",images:[picture,picture]});
  const rows=[];
  const tx={prepare(sql){assert.match(sql,/INSERT INTO order_evidence/);return {
    bind(...args){return {run(){rows.push(args);}};}
  };}};
  await saveEvidence(tx,2,77,parts);
  assert.deepEqual(rows.map(r=>r.slice(0,3)),[[2,77,0],[2,77,1],[2,77,2]]);
  for (const r of rows) assert.match(r[3],/^v1:/);
  assert.equal(await decryptSecret(rows[0][3]),"客户备注\n核对规格");
  assert.notEqual(rows[1][3],rows[2][3]);
  const meta=await sharp(Buffer.from(await decryptSecret(rows[1][3]),"base64")).metadata();
  assert.equal(meta.format,"jpeg");
  assert.equal(meta.width,48);
  assert.equal(meta.exif,undefined);
});

test("paper preview is reused by every linked order, independent of the storage driver", async () => {
  const original = await sharp({create:{width:3320,height:415,channels:3,background:"#e0512d"}})
    .withMetadata().png().toBuffer();
  const preview = await normalizeImage(original,"image/png","paper");
  const meta = await sharp(preview).metadata();
  assert.equal(meta.width,3200);
  assert.equal(meta.exif,undefined);
  const source = {size:original.length,content_type:"image/png",
    preview_encrypted:await encryptSecret(preview.toString("base64"))};
  const prior=process.env.STORAGE_DRIVER;
  try {
    for (const driver of ["local","oss"]) {
      process.env.STORAGE_DRIVER=driver;
      assert.deepEqual(await reviewSourceImage(1,source),preview);
      assert.equal(await reviewSourceImage(1,{...source,content_type:"application/pdf"}),null);
    }
  } finally {
    if (prior===undefined) delete process.env.STORAGE_DRIVER;
    else process.env.STORAGE_DRIVER=prior;
  }
});
