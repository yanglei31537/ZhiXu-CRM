import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import vm from "node:vm";
import ts from "typescript";
import * as jsx from "react/jsx-runtime";
import "../scripts/validation-typescript-loader.mjs";
const model = await import("../lib/order-check-model.ts");
const source = await readFile(new URL("../app/components/QuoteStockReservation.tsx",import.meta.url),"utf8");
const compiled = ts.transpileModule(source,{compilerOptions:{
  jsx:ts.JsxEmit.ReactJSX,target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,
}}).outputText;
const nodes = tree => !tree || typeof tree!=="object" ? [] : Array.isArray(tree) ? tree.flatMap(nodes) : [tree,...nodes(tree.props?.children)];
const find = (tree,type,predicate=()=>true) => nodes(tree).find(node=>node.type===type && predicate(node.props));
const tick = () => new Promise(resolve=>setImmediate(resolve));

function ui(data) {
  const state = [], effects = [], exports = {};
  let cursor=0;
  const modules = {
    react:{
      useState(initial) {
        const i=cursor++;
        if (!(i in state)) state[i]=initial;
        return [state[i],n=>{state[i]=typeof n==="function" ? n(state[i]) : n;}];
      },
      useEffect(effect,dependencies) {
        const i=cursor++,old=state[i];
        if (!old || !dependencies.every((x,j)=>x===old[j])) effects.push(effect);
        state[i]=dependencies;
      },
      useImperativeHandle(ref,factory) {ref.current=factory();},
    },
    "react/jsx-runtime":jsx,"../../lib/order-check-model":model,
    "./OrderCheckPanel.module.css":{default:{}},
    "./CustomFieldValuesEditor":{default:Symbol("fields"),useCustomFieldDefinitions:()=>({fields:[],ready:true}),customValuesFromForm:()=>({})},
  };
  vm.runInNewContext(compiled,{exports,AbortController,FormData:class {},require:id=>modules[id],
    fetch:async()=>({ok:true,json:async()=>data})});
  return (component,props)=>{
    cursor=0;
    const tree=exports[component](props);
    effects.splice(0).forEach(fn=>fn());
    return tree;
  };
}

test("quote picker requires explicit warehouse/batch, honors shared stock and resets partial consent after editing",async()=>{
  const ref={current:null};
  const lot={warehouseId:9,warehouse:"北仓",productId:1,batch:"A",onHand:"4",reserved:"1"};
  const render=ui({stock:{lots:[lot,{...lot,batch:"B",onHand:"2"}]}});
  const quote={id:5,revision:3,customerId:4,amountIncludingTax:"4.00",lines:[1,2].map(id=>({
    id,productId:1,lineNumber:id,productName:"测试商品",quantity:"2.0000",unit:"件",
  }))};
  const draw=()=>render("QuoteStockReservation",{companyId:1,quote,ref});
  draw(); await tick(); draw();
  const choose = (line,index)=>find(draw(),"select",p=>p["aria-label"]===`第 ${line} 行选择仓批`)
    .props.onChange({target:{value:String(index)}});
  assert.throws(()=>ref.current({}),/至少选择/);
  choose(1,0);choose(2,0);draw();
  assert.throws(()=>ref.current({}),/仅预占部分/);
  find(draw(),"input",p=>p.type==="checkbox").props.onChange({target:{checked:true}});
  draw();
  assert.deepEqual(JSON.parse(JSON.stringify(ref.current({}).lines)),[
    {quotationLineId:1,quantity:"2",warehouseId:9,batchNumber:"A"},
    {quotationLineId:2,quantity:"1",warehouseId:9,batchNumber:"A"},
  ]);
  find(draw(),"input",p=>p.value==="1").props.onChange({target:{value:"2"}});draw();
  assert.throws(()=>ref.current({}),/仓批分配总数/);
  find(draw(),"input",p=>p.value==="2").props.onChange({target:{value:"1"}});draw();
  assert.throws(()=>ref.current({}),/仅预占部分/);
  choose(1,1);draw();
  const final=ref.current({});
  assert.equal(final.allowPartial,false);
  assert.equal(final.lines.at(-1).batchNumber,"B");
});

test("converted quote reads current reservations rather than trusting a prior submit",async()=>{
  for (const [reserved,label] of [["0","尚未锁货"],["1","部分已锁货"],["2","待发数量已锁货"]]) {
    const render=ui({reservationReady:true,order:{id:42,lines:[{remainingQuantity:"2",reservedQuantity:reserved,id:1}]},stock:[]});
    const draw=()=>render("ConvertedStockStatus",{companyId:1,orderId:42});
    draw(); await tick();
    assert.equal(find(draw(),"b").props.children,label);
  }
});
