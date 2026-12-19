import { crc32, inflateRawSync } from "node:zlib";
import { SaxesParser } from "saxes";
import { DocumentInputError } from "./assistant-document";

const MB = 1024 * 1024;
const MAX_TEXT = 80_000;
const damaged = () => new DocumentInputError("Office 文档损坏、加密或格式与扩展名不符，请另存为未加密的文档。");
const tooLarge = () => new DocumentInputError("文档过大或结构过于复杂，请拆分文档后再上传。");
const unsafe = () => new DocumentInputError("文档含宏、嵌入对象、外部数据连接或不安全内容，请另存为普通文档。");
const decode = (bytes: Buffer) => new TextDecoder("utf-8", {fatal:true}).decode(bytes);

class Output {
  private parts: string[] = [];
  private length = 0;
  private hasContent = false;
  write(text: string, content = true) {
    this.length += text.length;
    if (this.length > MAX_TEXT) throw new DocumentInputError("文档正文超过 80,000 字符，请缩小范围后再发送。");
    if (text) this.parts.push(text);
    if (content && text.trim()) this.hasContent = true;
  }
  finish() {
    if (!this.hasContent) throw new DocumentInputError("没有读到可用的正文。扫描件或图片型文档请转为 PDF 或截图后发送。");
    return this.parts.join("").trim();
  }
}

// Read only ordinary ZIP32 STORE/DEFLATE entries. Bound both the directory and
// actual zlib output; trusting declared lengths or checking after async("text")
// would allow a small malicious packet to allocate unbounded memory.
function officeArchive(file: Buffer) {
  if (file.length > 8 * MB) throw tooLarge();
  if (file.length < 22 || file.readUInt32LE(0) !== 0x04034b50) throw damaged();
  let end = file.length - 22;
  const floor = Math.max(0, end - 65535);
  while (end >= floor && (file.readUInt32LE(end) !== 0x06054b50 || end + 22 + file.readUInt16LE(end+20) !== file.length)) end--;
  if (end < floor || file.readUInt32LE(end+4) !== 0) throw damaged();
  const count = file.readUInt16LE(end+10);
  const start = file.readUInt32LE(end+16);
  if (count > 1024) throw tooLarge();
  if (!count || file.readUInt16LE(end+8) !== count || start + file.readUInt32LE(end+12) !== end) throw damaged();
  const entries = new Map<string, {offset:number; data:Buffer; method:number; size:number; crc:number}>();
  const paths = new Set<string>();
  let p = start, total = 0;
  for (let i = 0; i < count; i++) {
    if (p+46 > end || file.readUInt32LE(p) !== 0x02014b50) throw damaged();
    const flags = file.readUInt16LE(p+8), method = file.readUInt16LE(p+10);
    const compressed = file.readUInt32LE(p+20), size = file.readUInt32LE(p+24);
    const n = file.readUInt16LE(p+28), offset = file.readUInt32LE(p+42);
    if (flags & ~0x80e || ![0,8].includes(method) || file.readUInt16LE(p+34) !== 0) throw damaged();
    if (!n || n > 512 || offset+30+n > start || file.readUInt32LE(offset) !== 0x04034b50) throw damaged();
    const name = decode(file.subarray(p+46,p+46+n));
    const lower = name.toLowerCase();
    if (paths.has(lower) || /[\\:\x00-\x1f]|^\/|\/\/|(?:^|\/)\.{1,2}(?:\/|$)/.test(name)) throw unsafe();
    paths.add(lower);
    if (/(?:^|\/)(?:macrosheets|dialogsheets|activex|embeddings|externallinks|querytables|basic|scripts|object \d+)(?:\/|$)|vbaproject|vbaData\.xml|connections\.xml|\.(?:exe|dll|vbs|ps1|js|cmd|bat|com|hta|jar|zip)$/i.test(name)) throw unsafe();
    const begin = offset + 30 + n + file.readUInt16LE(offset+28);
    if (file.readUInt16LE(offset+6) !== flags || file.readUInt16LE(offset+8) !== method ||
        file.readUInt16LE(offset+26) !== n || !file.subarray(offset+30,offset+30+n).equals(file.subarray(p+46,p+46+n)) ||
        begin+compressed > start || (method === 0 && size !== compressed)) throw damaged();
    total += size;
    if (total > 40*MB) throw tooLarge();
    entries.set(name, { offset, data:file.subarray(begin,begin+compressed), method, size, crc:file.readUInt32LE(p+16) });
    p += 46+n+file.readUInt16LE(p+30)+file.readUInt16LE(p+32);
  }
  if (p !== end) throw damaged();
  let previousEnd = 0;
  for (const entry of [...entries.values()].sort((a,b)=>a.offset-b.offset)) {
    if (entry.offset < previousEnd) throw damaged();
    previousEnd = entry.data.byteOffset - file.byteOffset + entry.data.length;
  }
  let remaining = 16*MB;
  const read = (path: string) => {
    const entry = entries.get(path);
    if (!entry) throw damaged();
    remaining -= entry.size;
    if (entry.size > 8*MB || remaining < 0) throw tooLarge();
    const bytes = entry.method === 0 ? entry.data : inflateRawSync(entry.data,{maxOutputLength:Math.max(1,entry.size)});
    if (bytes.length !== entry.size || crc32(bytes) !== entry.crc) throw damaged();
    return decode(bytes);
  };
  return {entries, read};
}
type Archive = ReturnType<typeof officeArchive>;
type Attributes = Record<string,string>;
type Visitor = {
  open?: (name:string, attrs:Attributes, depth:number) => void;
  close?: (name:string, depth:number) => void;
  text?: (text:string) => void;
};
const local = (name:string) => name.slice(name.lastIndexOf(":")+1);
function xml(input:string, root:string, visit:Visitor) {
  const parser = new SaxesParser({xmlns:false});
  let depth = 0, nodes = 0;
  parser.on("doctype",()=>{throw unsafe();});
  parser.on("opentag",({name,attributes})=>{
    if (++depth > 80 || ++nodes > 200_000 || Object.keys(attributes).length > 128) throw tooLarge();
    if (depth===1 && local(name)!==root) throw damaged();
    if (["oleObject","OLEObject","altChunk","script","encryption-data"].includes(local(name))) throw unsafe();
    visit.open?.(local(name),attributes,depth);
  });
  parser.on("closetag",({name})=>{ visit.close?.(local(name),depth); depth--; });
  if (visit.text) { parser.on("text",visit.text); parser.on("cdata",visit.text); }
  parser.write(input).close();
}

const mainParts = {
  docx: ["word/document.xml","wordprocessingml.document"],
  xlsx: ["xl/workbook.xml","spreadsheetml.sheet"],
  pptx: ["ppt/presentation.xml","presentationml.presentation"],
} as const;
function inspectPackage(zip:Archive, part:string, type:string) {
  let found = false;
  xml(zip.read("[Content_Types].xml"),"Types",{open(_,a){
    if (/macroenabled|vbaproject|macrosheet|oleobject|activex|external(link|connection)/i.test(a.ContentType)) throw unsafe();
    if (a.PartName === "/"+part && a.ContentType === "application/vnd.openxmlformats-officedocument."+type+".main+xml") found=true;
  }});
  if (!found) throw damaged();
  const relFile = part.replace(/([^/]+)$/,"_rels/$1.rels");
  const refs = new Map<string,string>();
  for (const path of zip.entries.keys()) if (path.endsWith(".rels")) {
    xml(zip.read(path),"Relationships",{open(name,a){
      if (name!=="Relationship") return;
      // Ordinary hyperlinks contribute only their visible label. No target
      // is fetched, executed or included in the text sent to the model.
      if (/\/hyperlink$/i.test(a.Type)) return;
      if (/external/i.test(a.TargetMode) || /^(?:[a-z]+:|\/\/)/i.test(a.Target) || /\/(?:vbaProject|attachedTemplate|oleObject|externalLink)$/i.test(a.Type)) throw unsafe();
      if (path !== relFile || !/\/(?:worksheet|slide)$/.test(a.Type)) return;
      if (!a.Id || !a.Target || refs.has(a.Id)) throw damaged();
      const target = a.Target.startsWith("/") ? a.Target.slice(1) : part.split("/")[0]+"/"+a.Target;
      if (!/^(?:ppt\/slides\/[^/]+|xl\/worksheets\/[^/]+)\.xml$/i.test(target)) throw damaged();
      refs.set(a.Id,target);
    }});
  }
  return refs;
}

function parts(zip:Archive, type:"xlsx"|"pptx", refs:Map<string,string>) {
  const list:{name:string; path:string; order:number}[] = [];
  const seen = new Set<string>();
  const excel=type==="xlsx";
  xml(zip.read(mainParts[type][0]),excel?"workbook":"presentation",{open(name,a){
    if (name !== (excel?"sheet":"sldId")) return;
    if (excel && a.state && a.state!=="visible") return;
    const path = refs.get(a["r:id"]);
    if (!path || !path.startsWith(excel?"xl/":"ppt/") || seen.has(path)) throw damaged();
    seen.add(path);
    if (seen.size>200) throw tooLarge();
    list.push({name:a.name||"",path,order:seen.size});
  }});
  return list;
}

// Only visible body paragraphs contribute text. Headers, deleted revisions,
// comments, speaker notes and arbitrary metadata files are not harvested.
function paragraphs(input:string, slide:number | undefined, out:Output) {
  let text = false, skip = 0, hiddenRun = false;
  xml(input,slide?"sld":"document",{
    open(name,a,depth){
      if (skip) return;
      if (name==="sld" && slide) {
        if (a.show==="0" || a.show==="false") {skip=depth;return;}
        out.write("\n[幻灯片 "+slide+"]\n",false);
      }
      if (["del","moveFrom","instrText","Fallback"].includes(name)) {skip=depth;return;}
      if (name==="r") hiddenRun=false;
      if (name==="vanish" && a["w:val"]!=="0") hiddenRun=true;
      if (name==="t") text=!hiddenRun;
      if (name==="tab") out.write("\t");
      if (name==="br" || name==="cr") out.write("\n");
    },
    close(name,depth){
      if (skip) {if(skip===depth)skip=0;return;}
      if(name==="t") text=false;
      if(name==="p" || name==="tr") out.write("\n");
      if(name==="tc") out.write("\t");
    },
    text(value){if(text)out.write(value);},
  });
}

function sharedStrings(zip:Archive) {
  const strings:string[] = [];
  if (!zip.entries.has("xl/sharedStrings.xml")) return strings;
  let reading=false, phonetic=false, current="";
  xml(zip.read("xl/sharedStrings.xml"),"sst",{
    open(name){
      if (name==="si") current="";
      if (name==="rPh") phonetic=true;
      if (name==="t") reading=!phonetic;
    },
    close(name){
      if (name==="si") strings.push(current);
      if (name==="rPh") phonetic=false;
      if (name==="t") reading=false;
    },
    text(value){if(reading)current+=value;},
  });
  return strings;
}

function columnName(index:number) {
  let name="";
  for (let i=index;i>0;i=Math.floor((i-1)/26)) name=String.fromCharCode(65+(i-1)%26)+name;
  return name;
}
function positive(raw:string|undefined, fallback:number, max:number) {
  if (raw===undefined) return fallback;
  if (!/^\d{1,8}$/.test(raw) || +raw<1 || +raw>max) throw damaged();
  return +raw;
}

function worksheet(input:string, strings:string[], out:Output) {
  const hidden = new Uint8Array(16385);
  let row=0, col=0, hiddenRow=false, reading=false, formula=false, insideCell=false;
  let raw="", type="", address="", columnRanges=0;
  xml(input,"worksheet",{
    open(name,a){
      if (name==="col" && /^(1|true)$/.test(a.hidden)) {
        if (++columnRanges>16384) throw tooLarge();
        hidden.fill(1,positive(a.min,1,16384),positive(a.max,16384,16384)+1);
      }
      if (name==="row") {
        row=positive(a.r,row+1,1048576); col=0;
        hiddenRow=/^(1|true)$/.test(a.hidden);
      }
      if (name==="c") {
        if (!row || insideCell) throw damaged();
        insideCell=true;
        const key=a.r ?? columnName(col+1)+row;
        const ref=/^([A-Z]{1,3})(\d{1,7})$/.exec(key);
        if (!ref || +ref[2]!==row) throw damaged();
        col=Array.from(ref[1]).reduce((n,c)=>n*26+c.charCodeAt(0)-64,0);
        if (col>16384) throw damaged();
        raw=""; formula=false; type=a.t; address=key;
      }
      if (name==="f") formula=true;
      if (name==="v" || (name==="t" && type==="inlineStr")) reading=insideCell;
    },
    close(name){
      if (name==="v" || name==="t") reading=false;
      if (name==="row" && col && !hiddenRow) out.write("\n");
      if (name!=="c") return;
      insideCell=false;
      if (hiddenRow || hidden[col] || (!raw && !formula)) return;
      if (type==="s" && raw) {
        if (!/^\d{1,8}$/.test(raw) || +raw>=strings.length) throw damaged();
        raw=strings[+raw];
      }
      if (type==="b" && raw) raw=raw==="1"?"TRUE":"FALSE";
      out.write(address+"=",false);
      out.write(raw);
      if (formula) out.write(raw?"（公式缓存）":"（公式无缓存）",false);
      out.write("\t");
    },
    text(value){if(reading)raw+=value;},
  });
}

const odf = {odt:"text",ods:"spreadsheet",odp:"presentation"} as const;
function openDocument(zip:Archive,type:keyof typeof odf,out:Output) {
  if (zip.read("mimetype").trim()!=="application/vnd.oasis.opendocument."+odf[type]) throw damaged();
  if (zip.entries.has("META-INF/manifest.xml")) xml(zip.read("META-INF/manifest.xml"),"manifest",{});
  let active=false, skip=0, inParagraph=false, page=0;
  let row=0, col=0, rows=1, cols=1, cell:string|null=null, cached="", formula=false;
  const sheet=type==="ods";
  const hiddenPrefix = [0];
  function put(text:string) {
    if(cell!==null)cell+=text;
    else out.write(text);
  }
  xml(zip.read("content.xml"),"document-content",{
    open(name,a,depth){
      if(skip)return;
      if(name===odf[type])active=true;
      if(!active)return;
      const hidden = /^(collapse|filter)$/.test(a["table:visibility"]);
      if (sheet && name==="table-column") {
        const repeat=positive(a["table:number-columns-repeated"],1,16384);
        if(hiddenPrefix.length+repeat>16385)throw tooLarge();
        for(let i=0;i<repeat;i++) hiddenPrefix.push(hiddenPrefix[hiddenPrefix.length-1]+Number(hidden));
        return;
      }
      if (["annotation","notes","tracked-changes"].includes(name) || a["table:display"]==="false" ||
          a["presentation:visibility"]==="hidden" || hidden) {
        if (sheet && name==="table-row") row+=positive(a["table:number-rows-repeated"],1,1048576);
        skip=depth;return;
      }
      if (name==="page" && type==="odp") out.write("\n[幻灯片 "+(++page)+"]\n",false);
      if (sheet && name==="table") {
        row=0; hiddenPrefix.length=1;
        out.write("\n[工作表 "+(a["table:name"]||"")+"]\n",false);
      }
      if (sheet && name==="table-row") {
        rows=positive(a["table:number-rows-repeated"],1,1048576);
        if(row+rows>1048576)throw tooLarge();
        col=0;
      }
      if (sheet && (name==="table-cell" || name==="covered-table-cell")) {
        cols=positive(a["table:number-columns-repeated"],1,16384);
        if(col+cols>16384)throw tooLarge();
        const last=hiddenPrefix.length-1;
        if(hiddenPrefix[Math.min(last,col+cols)]!==hiddenPrefix[Math.min(last,col)]) {
          col+=cols; skip=depth; return;
        }
        cell="";
        cached=a["office:value"]??a["office:date-value"]??a["office:boolean-value"]??a["office:string-value"]??"";
        formula=!!a["table:formula"];
      }
      if (name==="p" || name==="h") inParagraph=true;
      if (inParagraph && name==="line-break") put("\n");
      if (inParagraph && name==="s") put(" ");
      if (inParagraph && name==="tab") put("\t");
    },
    close(name,depth){
      if(skip){if(depth===skip)skip=0;return;}
      if (!active)return;
      if (name===odf[type])active=false;
      if (name==="p" || name==="h"){inParagraph=false;put("\n");}
      if (sheet && (name==="table-cell" || name==="covered-table-cell")) {
        const value=cell?.trim()||cached;
        if(value || formula) {
          const last=cols>1||rows>1?":"+columnName(col+cols)+(row+rows):"";
          out.write(columnName(col+1)+(row+1)+last+"=",false);
          out.write(value);
          if(formula)out.write(value?"（公式缓存）":"（公式无缓存）",false);
          out.write("\t");
        }
        cell=null;
        col+=cols;
      }
      if(sheet && name==="table-row") {row+=rows;out.write("\n");}
    },
    text(value){if(active && inParagraph && !skip)put(value);},
  });
}

export async function extractOfficeText(bytes:Buffer, extension:string):Promise<string> {
  try {
    const zip=officeArchive(bytes), out=new Output();
    if (extension==="odt" || extension==="ods" || extension==="odp") {
      openDocument(zip,extension,out);
    } else if (extension==="docx" || extension==="pptx" || extension==="xlsx") {
      const [part,type]=mainParts[extension];
      const refs=inspectPackage(zip,part,type);
      if (extension==="docx") paragraphs(zip.read(part),undefined,out);
      else if (extension==="pptx") {
        for (const item of parts(zip,extension,refs)) paragraphs(zip.read(item.path),item.order,out);
      } else {
        const strings=sharedStrings(zip);
        for (const item of parts(zip,extension,refs)) {
          out.write("\n[工作表 "+item.name+" · 单元格原始值]\n",false);
          worksheet(zip.read(item.path),strings,out);
        }
      }
    } else throw damaged();
    return out.finish();
  } catch(error) {
    if (error instanceof DocumentInputError) throw error;
    // Never include ZIP entry names, parser diagnostics or snippets from the user's document.
    throw damaged();
  }
}
