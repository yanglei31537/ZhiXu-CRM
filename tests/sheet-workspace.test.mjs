import "../scripts/validation-typescript-loader.mjs";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import ExcelJS from "exceljs";
const { openSheet, closeSheet, querySheet } = await import("../lib/sheet-workspace.ts");
const { sheetChunk, sheetCsv } = await import("../lib/sheet-batches.ts");
const { parseDataImportFile } = await import("../lib/data-import-parser.ts");

const skip = !existsSync(process.platform === "win32" ? "native/bin/zhixu-data.exe" : "native/bin/zhixu-data");
const owner = "1/1/session";
const query = { op:"query", sheet:0, limit:15, amount:2, multiplier:3, group:1 };
test("sheet data is scoped to a single login and released explicitly", { skip }, async () => {
  const content = Buffer.from("编码,部门,单价,数量\n001,华东,0.335,3\n002,华东,3,2\n003,华北,未填,5\n");
  const data = await openSheet(owner,"csv",content);
  try {
    assert.equal(data.sheets[0].rows,3);
    for(const wrong of ["1/1/other","2/1/session","1/2/session"]) {
      await assert.rejects(querySheet(wrong,data.id,query),{status:410});
      assert.throws(()=>closeSheet(wrong,data.id),{status:410});
    }
    const result = await querySheet(owner,data.id,query);
    assert.equal(result.summary.sum,"7.01");
    assert.equal(result.summary.invalid,1);
    assert.equal(result.rows[0].values[0],"001");
    const filtered=await querySheet(owner,data.id,{...query,q:"华东 002"});
    assert.equal(filtered.total,1);
    assert.equal(filtered.summary.sum,"6");
    const out=await querySheet(owner,data.id,{op:"export",sheet:0,q:"002",limit:20});
    assert.equal(out.rows.length,1);
    assert.equal(out.rows[0][0],"002");
    await assert.rejects(querySheet(owner,data.id,{...query,column:55}),{code:"invalid_column"});
    await assert.rejects(querySheet(owner,data.id,{op:"bad"}),{code:"invalid_request"});
  } finally { closeSheet(owner,data.id); }
  await assert.rejects(querySheet(owner,data.id,query),{status:410});
});

test("XLSX split can be re-read by production import parser without dropped rows", { skip }, async () => {
  const book=new ExcelJS.Workbook(), sheet=book.addWorksheet("商品");
  sheet.addRow(["编码","品名","单价","数量"]);
  for(let i=0;i<4011;i++)sheet.addRow([String(i).padStart(5,"0"),"商品 A"+i,1.25,4]);
  const data=await openSheet(owner,"xlsx",Buffer.from(await book.xlsx.writeBuffer()));
  try {
    const meta = data.sheets[0];
    assert.equal(meta.rows,4011);
    const found=await querySheet(owner,data.id,{...query,group:null,q:"A4010"});
    assert.equal(found.total,1);
    assert.equal(found.rows[0].index,4010);
    let number=0;
    for(let off=0;off<meta.rows;off+=2000) {
      const chunk=await querySheet(owner,data.id,{op:"batch",sheet:0,offset:off,limit:2000});
      const blob=sheetChunk(meta.name,meta.headers,chunk.rows,off);
      const parsed=await parseDataImportFile({name:"批次.json",type:"application/json",buffer:Buffer.from(await blob.arrayBuffer())});
      for(const row of parsed.sheets[0].rows)assert.equal(row.values["编码"],String(number++).padStart(5,"0"));
    }
    assert.equal(number,4011);
  }finally{closeSheet(owner,data.id);}
});

test("malformed files and formulas never consume worker slots after failure", { skip }, async () => {
  const book=new ExcelJS.Workbook(), sheet=book.addWorksheet("test");
  sheet.addRow(["值"]);sheet.addRow([{formula:"1+1",result:2}]);
  await assert.rejects(openSheet(owner,"xlsx",Buffer.from(await book.xlsx.writeBuffer())),{code:"formula_not_allowed"});
  await assert.rejects(openSheet(owner,"csv",Buffer.from("A,A\n1,2\n")),{code:"invalid_headers"});
  const data=await openSheet(owner,"csv",Buffer.from("A\n001\n"));
  closeSheet(owner,data.id);
});
test("formula-like CSV fields are escaped and invalid batch headers fail closed", () => {
  assert.equal(sheetCsv([["001","=3+5",'a"b'," -cmd","-1.5"]]), '"001","\'=3+5","a""b","\' -cmd","-1.5"' + "\r\n");
  assert.throws(()=>sheetChunk("A",["__proto__"],[["x"]],0));
});
