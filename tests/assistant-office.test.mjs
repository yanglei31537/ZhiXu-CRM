import "../scripts/validation-typescript-loader.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import JSZip from "jszip";
import ExcelJS from "exceljs";

const { extractOfficeText: extract } = await import("../lib/assistant-office.ts");
const { DocumentInputError } = await import("../lib/assistant-document.ts");
async function archive(files, compression = "DEFLATE") {
  const zip = new JSZip();
  for (const [path, value] of Object.entries(files)) zip.file(path, value, { createFolders: false });
  return zip.generateAsync({type:"nodebuffer", compression});
}
function types(part, type) {
  return '<Types><Override PartName="/' + part + '" ContentType="application/vnd.openxmlformats-officedocument.' + type + '.main+xml"/></Types>';
}
const word = body => ({
  "[Content_Types].xml":types("word/document.xml","wordprocessingml.document"),
  "word/document.xml":'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'+body+'</w:body></w:document>',
});
const rejected = async (bytes, ext="docx") => {
  await assert.rejects(extract(bytes,ext), e => e instanceof DocumentInputError && !e.message.includes("never-echo"));
};

test("Word reads ordinary runs and table content, never private parts, instructions, links or deletions",async()=>{
  const data=await archive({
    ...word('<w:p><w:r><w:t>编号 &amp; 标题</w:t></w:r><w:r><w:instrText>never-echo</w:instrText></w:r></w:p>'
      +'<w:tbl><w:tr><w:tc><w:p><w:r><w:t>含税总价</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>851</w:t></w:r></w:p></w:tc></w:tr></w:tbl>'
      +'<w:del><w:p><w:t>never-echo</w:t></w:p></w:del>'),
    "word/comments.xml":"<metadata>never-echo</metadata>",
    "word/_rels/document.xml.rels":'<Relationships><Relationship TargetMode="External" Type="xx/hyperlink" Target="https://never-echo.invalid"/></Relationships>',
  });
  const result=await extract(data,"docx");
  assert.match(result,/编号 & 标题\s+含税总价\s+851/);
  assert.doesNotMatch(result,/never-echo/);
  await rejected(data,"xlsx");
});

test("real ExcelJS workbook preserves sheet names, row gaps and raw values, with no hidden data or formula instructions",async()=>{
  const doc=new ExcelJS.Workbook();
  const a=doc.addWorksheet("报价清单");
  a.getCell("A1").value="商品";
  a.getCell("C3").value=23.4;
  a.getCell("D3").value={formula:'2*3+N("never-echo")',result:6};
  a.getCell("E4").value={formula:'1+1'};
  a.getCell("F5").value={richText:[{text:"客户"},{text:"备注"}]};
  a.getCell("B6").value="never-echo";
  a.getColumn(2).hidden=true;
  a.getCell("A7").value="never-echo";
  a.getRow(7).hidden=true;
  doc.addWorksheet("hidden",{state:"veryHidden"}).getCell("A1").value="never-echo";
  doc.addWorksheet("已确认").getCell("A2").value=true;
  const result=await extract(Buffer.from(await doc.xlsx.writeBuffer()),"xlsx");
  for (const label of ["报价清单","A1=商品","C3=23.4","D3=6（公式缓存）","E4=（公式无缓存）","F5=客户备注","已确认","A2=TRUE"]) assert.ok(result.includes(label),label);
  assert.doesNotMatch(result,/never-echo|hidden/);
});

test("PowerPoint respects presentation order rather than archive order, omits hidden slides and notes",async()=>{
  const files={
    "[Content_Types].xml":types("ppt/presentation.xml","presentationml.presentation"),
    "ppt/presentation.xml":'<p:presentation><p:sldIdLst><p:sldId r:id="r2"/><p:sldId r:id="r1"/><p:sldId r:id="r3"/></p:sldIdLst></p:presentation>',
    "ppt/_rels/presentation.xml.rels":'<Relationships>'+[1,2,3].map(n=>'<Relationship Id="r'+n+'" Type="pres/slide" Target="slides/slide'+n+'.xml"/>').join("")+'</Relationships>',
    "ppt/slides/slide1.xml":"<p:sld><a:p><a:t>结果</a:t></a:p></p:sld>",
    "ppt/slides/slide2.xml":"<p:sld><a:p><a:t>背景</a:t></a:p></p:sld>",
    "ppt/slides/slide3.xml":'<p:sld show="0"><a:p><a:t>never-echo</a:t></a:p></p:sld>',
    "ppt/notesSlides/notesSlide1.xml":"<notes>never-echo</notes>",
  };
  const result=await extract(await archive(files),"pptx");
  assert.match(result,/幻灯片 1\]\s+背景\s+\[幻灯片 2\]\s+结果/);
  assert.doesNotMatch(result,/never-echo/);
});

test("OpenDocument variants keep paragraph text and range references without expanding repeated rows",async()=>{
  for (const [ext,type,body,expected] of [
    ["odt","text","<text:h>标题</text:h><text:p>价格<text:s/>100</text:p>",/标题\s+价格 100/],
    ["ods","spreadsheet",'<table:table table:name="工作表"><table:table-row table:number-rows-repeated="50000"><table:table-cell table:number-columns-repeated="4" office:value="139"/></table:table-row></table:table>',/A1:D50000=139/],
    ["odp","presentation","<draw:page><text:p>内容</text:p><presentation:notes><text:p>never-echo</text:p></presentation:notes></draw:page>",/幻灯片 1\]\s+内容/],
  ]) {
    const bytes=await archive({
      mimetype:"application/vnd.oasis.opendocument."+type,
      "content.xml":'<office:document-content><office:body><office:'+type+'>'+body+'</office:'+type+'></office:body></office:document-content>',
    },"STORE");
    const result=await extract(bytes,ext);
    assert.match(result,expected);assert.doesNotMatch(result,/never-echo/);
    assert.ok(result.length<80);
  }
});

test("malformed archives, DTD, out-of-bounds content, macros and external data sources are refused",async()=>{
  const fixture=word('<w:p><w:t>never-echo</w:t></w:p>');
  await rejected(Buffer.from('never-echo'));
  await rejected(await archive({file:"never-echo"}));
  for (const extra of [
    {"word/document.xml":'<!DOCTYPE w:document [<!ENTITY x "never-echo">]>'+fixture["word/document.xml"]},
    {"word/document.xml":"<w:document><w:t>never-echo"},
    {"word/vbaProject.bin":"never-echo"},
    {"../never-echo":"unsafe"},
    {"word/_rels/document.xml.rels":'<Relationships><Relationship Type="xx/image" Target="https://never-echo.invalid" TargetMode="External"/></Relationships>'},
    word("<w:p><w:t>"+"a".repeat(80001)+"</w:t></w:p>"),
    word("<g>".repeat(90)+"<w:t>never-echo</w:t>"+"</g>".repeat(90)),
    word("<w:p/>"),
  ]) await rejected(await archive({...fixture,...extra}));
  const encrypted=await archive(fixture);
  encrypted.writeUInt16LE(1,6);
  await rejected(encrypted);
  const badCrc=await archive(fixture,"STORE");
  badCrc[badCrc.indexOf("never-echo")] ^= 2;
  await rejected(badCrc);
});

test("inflation is bounded even if the directory lies about actual output size",async()=>{
  const fixture=word('<w:p><w:t>'+'never-echo'.repeat(50000)+'</w:t></w:p>');
  const bytes=await archive(fixture);
  const dir=bytes.lastIndexOf(Buffer.from([80,75,1,2]));
  assert.equal(bytes.subarray(dir+46,dir+63).toString(),"word/document.xml");
  bytes.writeUInt32LE(120,dir+24);
  bytes.writeUInt32LE(120,bytes.readUInt32LE(dir+42)+22);
  await rejected(bytes);
});

test("flat package relationships do not count as nested XML",async()=>{
  const fixture=word("<w:p><w:t>正文</w:t></w:p>");
  fixture["word/_rels/document.xml.rels"]="<Relationships>"+Array.from({length:100},(_,n)=>'<Relationship Id="r'+n+'" Target="media/image'+n+'.jpg" Type="file/image"/>').join("")+"</Relationships>";
  assert.equal(await extract(await archive(fixture),"docx"),"正文");
});

test("OpenDocument hidden rows and columns remain private without renumbering visible cells",async()=>{
  const fixture={mimetype:"application/vnd.oasis.opendocument.spreadsheet","content.xml":
    '<office:document-content><office:body><office:spreadsheet><table:table table:name="样例">'+
    '<table:table-column table:visibility="collapse"/><table:table-column/>'+
    '<table:table-row table:visibility="filter"><table:table-cell office:value="never-echo"/></table:table-row>'+
    '<table:table-row><table:table-cell office:value="never-echo"/><table:table-cell office:value="101"/></table:table-row>'+
    '</table:table></office:spreadsheet></office:body></office:document-content>'};
  const result=await extract(await archive(fixture),"ods");
  assert.match(result,/B2=101/);
  assert.doesNotMatch(result,/never-echo/);
});
