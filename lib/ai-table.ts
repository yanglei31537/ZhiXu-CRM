// Spreadsheet cells are values, never model instructions. Only the chosen template can select an operation.
export type BatchModule = {
  moduleId:number; name:string; revision:number; mode:string;
  fields:{key:string;label:string;type:string;required:boolean;options?:string[]}[];
};
type Template = {kind:string;label:string;columns:[string,string][];module?:BatchModule};
const product: Template["columns"] = [["code","商品编码"],["name","名称"],["specification","规格"],["model","型号"],["barcode","条码"],["unit","单位"],["taxRate","税率"]];
export function batchTemplates(permissions:readonly string[],modules:BatchModule[]):Template[] {
  const options:Template[] = [];
  const has = (...grants:string[]) => grants.every(p=>permissions.includes(p));
  if (has("customers.read","customers.write","crm.read")) {
    options.push({kind:"customers.create",label:"新增客户",columns:[["name","客户名称"],["contactName","联系人"],["contactPhone","联系电话"],["email","邮箱"],["taxNumber","税号"]]});
    options.push({kind:"crm.followup",label:"登记客户跟进",columns:[["query","客户编码"],["businessDate","业务日期"],["subject","主题"],["content","沟通内容"],["nextSubject","回访事项"],["nextDueDate","回访日期"]]});
  }
  if (has("products.read","orders.read","orders.write","quotations.read","customers.read")) {
    options.push({kind:"quotations.create",label:"新增报价草稿（每行一单）",columns:[["query","客户编码"],["businessDate","报价日期"],["validUntil","有效期至"],["product","商品编码"],["quantity","数量"],["unitPrice","含税单价"],["taxRate","税率"],["notes","备注"]]});
  }
  if (has("products.read","orders.read","orders.write","customers.read")) {
    const columns:Template["columns"] = [["query","客户编码"],["customerOrderNumber","客户订单号"],["businessDate","订单日期"],
      ["product","商品编码"],["quantity","数量"],["unitPrice","含税单价"],["taxRate","税率"],["amountIncludingTax","含税总额"]];
    if (has("payments.write")) columns.push(["creditDueDate","赊销应收到期日"]);
    options.push({kind:"orders.create",label:"新建销售订单（每行一单）",columns});
  }
  if (has("products.read","products.write")) {
    options.push({kind:"products.create",label:"新增商品",columns:product});
    options.push({kind:"products.update",label:"修改商品资料",columns:[...product,["reason","修改原因"]]});
  }
  for(const m of modules) {
    const columns:Template["columns"] = [["businessDate","业务日期"]];
    if (["receivable","payable"].includes(m.mode)) columns.push(["partyName","往来方"],["dueDate","到期日"]);
    for(const f of m.fields) columns.push(["value."+f.key,columns.some(([,label])=>label===f.label) ? f.label+"（"+f.key+"）" : f.label]);
    options.push({kind:"modules.add",label:m.name+" · 新增记录",columns,module:m});
  }
  return options;
}

export function tableActions(template:Template, text:string) {
  const lines = text.replace(/^\uFEFF/,"").split(/\r\n|\r|\n/).filter(line=>line.trim());
  if(lines.length<2 || lines.length>201) throw new Error("请包含一行表头和 1 至 200 行数据。");
  const {kind,columns,module} = template;
  const headers = lines[0].split("\t").map(v=>v.trim());
  const keys = headers.map(h=>{
    const hits = columns.filter(([,label])=>label===h);
    if(!h || hits.length!==1) throw new Error("请核对表头「"+h+"」，列名须与上方一致。");
    return hits[0][0];
  });
  if(new Set(keys).size!==keys.length) throw new Error("表头不能重复。");
  return lines.slice(1).map((line,index)=>{
    const parts = line.split("\t").map(value=>value.trim());
    if(parts.length!==keys.length) throw new Error("第 "+(index+2)+" 行列数与表头不同。请用文件导入或补齐空格。");
    const data:Record<string,string> = Object.fromEntries(keys.flatMap((k,i)=>parts[i] ? [[k,parts[i]]] : []));
    const invalid = (message:string):never=>{throw new Error("第 "+(index+2)+" 行"+message);};
    if (module) {
      const values:Record<string,string|boolean> = {};
      for(const f of module.fields){
        const v=data["value."+f.key];
        if (!v && f.required) invalid("缺少"+f.label);
        if(!v) continue;
        if(f.type==="boolean") {
          if(!/^(是|否|true|false|1|0)$/i.test(v)) invalid(f.label+"请填是或否。");
          values[f.key]=/^(是|true|1)$/i.test(v);
        } else values[f.key]=v;
      }
      return {capability:kind,moduleId:module.moduleId,revision:module.revision,values,businessDate:data.businessDate,
        partyName:data.partyName,dueDate:data.dueDate};
    }
    const {code,reason,query,product,quantity,unitPrice,...fields}=data;
    if(fields.taxRate) {
      if(!/^(?:0(?:\.\d+)?|1(?:\.0+)?|\d+(?:\.\d+)?%)$/.test(fields.taxRate)) invalid("税率请写 13% 或 0.13 这样的值。");
      if(fields.taxRate.endsWith("%")) fields.taxRate=String(Number((Number(fields.taxRate.slice(0,-1))/100).toFixed(10)));
      if(Number(fields.taxRate)>1) invalid("税率超出范围。");
    }
    if (kind.startsWith("products.")) return {capability:kind,code,...(reason?{reason}:{}),
      fields:{...fields,...(fields.taxRate ? {taxRate:Number(fields.taxRate)} : {})}};
    if (kind==="orders.create" || kind==="quotations.create") return {capability:kind,query,fields:{...fields,lines:[{product,quantity,unitPrice}]}};
    if (kind==="crm.followup") return {capability:kind,query,fields:{...fields,activityKind:"note"}};
    return {capability:kind,fields};
  });
}
