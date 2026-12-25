import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";

// Optional pass inside the disposable PostgreSQL fixture. Use the real CSS and
// the quotation read/preview handlers, without opening a server or writing data.
export async function validateDecisionWindow({ companyId, currentUserId, targetId, permissions, read, preview }) {
  const { build } = await import("esbuild");
  const { chromium } = await import(pathToFileURL(process.env.VALIDATION_PLAYWRIGHT_MODULE).href);
  const props = { companyId, currentUserId, targetId, permissions, initialPhrase:
    "接单推演，数量增加50%，进价涨10%，客户晚付30天，预收20%，在途晚到7天" };
  const bundle = await build({
    stdin: {
      loader:"tsx", resolveDir:process.cwd(),
      contents:`import React from "react";
        import { createRoot } from "react-dom/client";
        import DecisionPanel from "./app/components/DecisionPanel";
        import ai from "./app/components/AiAssistant.module.css";
        import frame from "./app/components/AssistantWindow.module.css";
        import growth from "./app/components/GrowthCenter.module.css";
        createRoot(document.querySelector("#root")).render(
          <section id="panel" className={ai.panel+" "+frame.document}>
            <header style={{flex:"none", height:160}}>经营助手</header>
            <div id="scroll" className={growth.assist}>
              <div style={{height:194}}>接单推演</div>
              <div className={growth.embedded} data-growth-tool="decision">
                <DecisionPanel {...${JSON.stringify(props)}}/>
              </div>
            </div>
          </section>);`,
    },
    bundle:true, write:false, outdir:"memory-only", jsx:"automatic", loader:{".css":"local-css"},
  });
  const output=ext=>bundle.outputFiles.find(f=>f.path.endsWith(ext)).text;
  const executablePath=process.env.VALIDATION_BROWSER_PATH;
  const browser=await chromium.launch({headless:true,...(executablePath?{executablePath}:{channel:"msedge"})});
  try {
    const context=await browser.newContext({serviceWorkers:"block"});
    const page=await context.newPage();
    const errors=[], status=[];
    page.on("pageerror",e=>errors.push(e.name+" "+e.message.slice(0,120)));
    page.setDefaultTimeout(10000);
    const origin="http://127.0.0.1";
    await context.route("**/*",async route=>{
      const request=route.request(), url=new URL(request.url());
      if(url.origin!==origin)return route.abort();
      if(url.pathname==="/")return route.fulfill({contentType:"text/html",body:`<!doctype html><meta charset="utf-8">
        <style>* {box-sizing:border-box}body{margin:0}${output(".css")}</style>
        <div id="root"></div><script src="/app.js"></script>`});
      if(url.pathname==="/app.js")return route.fulfill({contentType:"text/javascript",body:output(".js")});
      if(url.pathname!=="/api/growth/decision")return route.abort();
      let res;
      if(request.method()==="GET")res=await read();
      else {
        const data=request.postDataJSON();
        if(data?.action!=="preview"||data.quoteId!==targetId||data.companyId!==companyId){
          errors.push("unexpected operation");return route.abort();
        }
        res=await preview(data.conditions);
      }
      status.push([request.method(),res.status]);
      return route.fulfill({status:res.status,contentType:"application/json",body:await res.text()});
    });
    await page.goto(origin);
    const table=page.locator('table[aria-label="三种接单决策对比"]');
    await table.getByText("¥3,954.31",{exact:true}).waitFor().catch(async error=>{
      assert.deepEqual(errors,[]);
      assert.deepEqual(status,[["GET",200],["POST",200]]);
      throw error;
    });
    assert.equal(await table.getByText("¥3,391.20",{exact:true}).count(),0);
    for(const width of [820,580,478,390,320]){
      await page.setViewportSize({width,height:636});
      await table.scrollIntoViewIfNeeded();
      const size=await page.evaluate(()=>{
        const panel=document.querySelector("#panel");
        const area=document.querySelector("#scroll");
        const accessible=[...area.querySelectorAll("legend,thead")].every(el=>
          getComputedStyle(el).position!=="absolute"||area.contains(el.offsetParent));
        return {outer:panel.scrollHeight-panel.clientHeight,
          horizontal:area.scrollWidth-area.clientWidth,inner:area.scrollHeight>area.clientHeight,accessible};
      });
      assert.deepEqual(size,{outer:0,horizontal:0,inner:true,accessible:true},"single scroll area at "+width+"px");
    }
    await page.getByRole("button",{name:"套用提问条件到 B",exact:true}).click();
    await table.getByText("¥3,391.20",{exact:true}).waitFor();
    const slider=page.getByRole("slider",{name:"查看指定日期的资金"});
    await slider.press("End");assert.equal(await slider.inputValue(),"90");
    await slider.press("ArrowLeft");assert.equal(await slider.inputValue(),"89");
    await page.getByRole("button",{name:"恢复默认",exact:true}).click();
    await page.getByRole("button",{name:"用此条件重算 B",exact:true}).click();
    await table.getByText("¥4,199.31",{exact:true}).waitFor();
    assert.deepEqual(errors,[]);
  } finally {await browser.close();}
}
