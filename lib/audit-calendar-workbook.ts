import ExcelJS, { type Cell, type Worksheet } from "exceljs";
import type { AuditRange } from "./audit-calendar";
import type { AuditLogItem } from "./audit-log";
import { BUSINESS_TIME_ZONE } from "./business-date";

const black = "FF000000", white = "FFFFFFFF";
const weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"];
const dateTime = new Intl.DateTimeFormat("sv-SE", {
  timeZone: BUSINESS_TIME_ZONE, year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23",
});
const display = (text: string) => text.replace(/[\u202a-\u202e\u2066-\u2069\ufeff]/gu, "")
  .replace(/[\p{Cc}\u2028\u2029]+/gu, " ").trim();
const mondayIndex = (iso: string) => (new Date(iso+"T00:00:00Z").getUTCDay()+6)%7;
type Counts = {total:number; failed:number};

function prepare(input: AuditRange, items: AuditLogItem[], generated: Date) {
  if (!items.length) throw new Error("empty_audit_export");
  const days = new Map<string,Counts>(), months = new Map<string,Counts>();
  const {companyId,dateFrom,dateTo} = input;
  const counts = { success:0, failed:0, pending:0, cancelled:0 };
  const labels = { success:"已完成", failed:"未成功", pending:"待处理", cancelled:"已取消" };
  const rows = items.map(item=>{
    const stamp = dateTime.format(new Date(item.createdAt)), day=stamp.slice(0,10);
    if (item.companyId !== companyId || day < dateFrom || day > dateTo) throw new Error("audit_period_mismatch");
    const failed = item.outcome === "failed";
    counts[item.outcome]++;
    function count(map:Map<string,Counts>, key:string) {
      const counts=map.get(key) ?? {total:0,failed:0};
      counts.total++;
      if (failed) counts.failed++;
      map.set(key,counts);
    }
    count(days,day);
    count(months,day.slice(0,7));
    // Only the same fields visible in the audit view are candidates for export.
    return {
      stamp, day, id:String(item.id), actor:display(item.actor), employee:String(item.actorUserId ?? "系统"),
      type:display(item.entityLabel), object:display(item.entityId || "—"),
      outcome:labels[item.outcome], summary:display(item.summary)
    };
  });
  const company=display(items[0].companyName)+"（编号 "+companyId+"）";
  const period=(dateFrom===dateTo ? dateFrom : dateFrom+" 至 "+dateTo)+"（北京时间）";
  const filter=(input.entityFilter==="all"?"全部对象":display(items[0].entityLabel))+
    (input.query?" · 关键词「"+display(input.query)+"」":"");
  const totals="共 "+items.length+" 条，已完成 "+counts.success+" 条，未成功 "+counts.failed+" 条"+
    (counts.pending ? "，待处理 "+counts.pending+" 条":"")+(counts.cancelled ? "，已取消 "+counts.cancelled+" 条":"");
  const meta=filter+" · 生成于 "+dateTime.format(generated);
  return {company,period,meta,totals,rows,days,months};
}

// Each event stays on a single physical line, including pasted multi-line fields.
// The UTF-8 marker and CRLF also work with older Windows text viewers.
export function auditPlainText(input:AuditRange,items:AuditLogItem[],generated:Date) {
  const data=prepare(input,items,generated);
  const lines=["操作日记 · "+data.company, data.period, data.meta, data.totals];
  let previous="";
  for (const row of data.rows) {
    if (previous!==row.day) {
      previous=row.day;
      const counts=data.days.get(row.day)!;
      lines.push("",row.day+" "+weekdays[mondayIndex(row.day)]+"（"+counts.total+" 条"+
        (counts.failed?"，未成功 "+counts.failed+" 条":"")+"）");
    }
    const actor=row.actor+(row.employee==="系统"?"":" #"+row.employee);
    lines.push([row.stamp.slice(11),actor,row.outcome,row.summary,row.type+" "+row.object,"日志 #"+row.id]
      .map(field=>field.replaceAll("|","｜")).join(" | "));
  }
  return new TextEncoder().encode("\ufeff"+lines.join("\r\n")+"\r\n");
}

const thin = { style:"thin", color:{argb:black} } as const;
const light = { style:"hair", color:{argb:black} } as const;
function style(cell: Cell, text: string, bold=false, left=false, size=9.5) {
  cell.value = text; // shared string, never a formula
  cell.numFmt = "@";
  cell.font = { name:"Microsoft YaHei", size, bold, color:{argb:black} };
  cell.fill = { type:"pattern", pattern:"solid", fgColor:{argb:white} };
  cell.alignment = {horizontal:left?"left":"center", vertical:"middle", wrapText:true};
}

function lines(value:string,width:number) {
  let units=0;
  for (const ch of value) units+=ch.codePointAt(0)!>255 ? 2:1;
  return Math.max(1,Math.ceil(units/(width-1)));
}
function band(sheet:Worksheet,row:number,text:string,bold=false,size=9.5) {
  sheet.mergeCells(row,1,row,sheet.columnCount);
  const r=sheet.getRow(row);
  r.height=(size>10?21:16)*lines(text,Math.floor(sheet.columns.reduce((sum,c)=>sum+(c.width??0),0)*0.88));
  style(r.getCell(1),text,bold,true,size);
}
function setup(sheet:Worksheet,columns:number[],summary:boolean,singlePage:boolean) {
  sheet.columns=columns.map(width=>({width}));
  sheet.views=[{showGridLines:false,state:"frozen",ySplit:4}];
  sheet.pageSetup={
    paperSize:9,orientation:summary?"portrait":"landscape",horizontalCentered:true,fitToPage:true,
    fitToWidth:1,fitToHeight:singlePage?1:0,blackAndWhite:true,
    margins:{top:0.3,bottom:0.4,left:0.3,right:0.3,header:0.15,footer:0.2}
  };
  sheet.headerFooter.oddFooter="&L智序 CRM · &A&R第 &P 页";
  sheet.pageSetup.printTitlesRow="1:4";
}

export async function auditCalendarWorkbook(input:AuditRange,items:AuditLogItem[],generated:Date) {
  const data=prepare(input,items,generated);
  const book=new ExcelJS.Workbook();
  book.creator="智序 CRM"; book.created=generated; book.title="操作日记 · "+data.period;
  const calendar=book.addWorksheet("操作月历"), detail=book.addWorksheet("操作明细");
  const widths=[10,21,13,10,14,16,10,44];
  setup(calendar,Array(7).fill(15),true,data.months.size<=3);
  setup(detail,widths,false,false);
  for (const sheet of [calendar,detail]) {
    band(sheet,1,sheet.name+" · "+data.period,true,12);
    band(sheet,2,data.company+" · "+data.totals);
    band(sheet,3,data.meta);
  }
  const header=detail.getRow(4);
  header.height=18;
  ["日志编号","操作时间（北京）","操作人","员工编号","对象类型","对象编号","结果","操作摘要"].forEach((label,index)=>{
    const cell=header.getCell(index+1);
    style(cell,label,true,false,9);
    cell.border={top:thin,bottom:thin};
  });
  data.rows.forEach((item,index)=>{
    const fields=[item.id,item.stamp,item.actor,item.employee,item.type,item.object,item.outcome,item.summary];
    const row=detail.getRow(index+5);
    row.height=Math.min(400,2+14*Math.max(...fields.map((v,j)=>lines(v,widths[j]))));
    fields.forEach((value,j)=>{
      const cell=row.getCell(j+1);
      style(cell,value,j===6&&value==="未成功",j===7);
      cell.border={bottom:light};
    });
  });
  detail.pageSetup.printArea="A1:H"+(4+data.rows.length);
  detail.autoFilter="A4:H"+(4+data.rows.length);

  band(calendar,4,"日期后为操作条数，括号内为未成功条数。空格在范围外，无操作的月份省略。");
  let rowNumber=5, block=0;
  for (const [month,counts] of data.months) {
    if (block > 0 && block%3===0) calendar.getRow(rowNumber-1).addPageBreak();
    block++;
    band(calendar,rowNumber++,month+" · "+counts.total+" 条，未成功 "+counts.failed+" 条",true,10);
    const headerRow=calendar.getRow(rowNumber++);
    headerRow.height=16;
    weekdays.forEach((label,j)=>{
      const cell=headerRow.getCell(j+1);
      style(cell,label,true);
      cell.border={top:thin,bottom:thin};
    });
    const start=month+"-01", offset=mondayIndex(start);
    const end=new Date(start+"T00:00:00Z");
    end.setUTCMonth(end.getUTCMonth()+1,0);
    const last=end.getUTCDate();
    for (let week=0;week*7-offset<last;week++) {
      const first=week*7-offset+1;
      const dayId=(day:number)=>month+"-"+String(day).padStart(2,"0");
      if (dayId(Math.min(last,first+6))<input.dateFrom || dayId(Math.max(1,first))>input.dateTo) continue;
      const row=calendar.getRow(rowNumber++);
      row.height=18;
      for (let j=0;j<7;j++) {
        const day=first+j, iso=dayId(day), counts=data.days.get(iso);
        let text="";
        if (day>=1 && day<=last && iso>=input.dateFrom && iso<=input.dateTo) {
          text=day+"日"+(counts?" "+counts.total+"条"+(counts.failed?"("+counts.failed+")":""):"");
        }
        if (lines(text,15)>1) row.height=30;
        const cell=row.getCell(j+1);
        style(cell,text,!!counts,false,9);
        cell.border={bottom:light,left:light,right:light};
      }
    }
  }
  band(calendar,rowNumber,"制表人 ____________      审核人 ____________      审核日期 ____________");
  calendar.pageSetup.printArea="A1:G"+rowNumber;
  return new Uint8Array(await book.xlsx.writeBuffer());
}
