import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";

// Optional browser pass for the guarded lab integration test. No network listener:
// local pages get bundled in memory, and fetches call the real route handlers.
export async function validateReceiptUI({ props, request, receipts, responses, quotations }) {
  const { build } = await import("esbuild");
  const { chromium } = await import(pathToFileURL(process.env.VALIDATION_PLAYWRIGHT_MODULE).href);
  const bundle = await build({
    stdin: {
      contents: `import React from "react"; import {createRoot} from "react-dom/client";
        import ReceiptsPanel from "./app/components/ReceiptsPanel";
        import QuotationsPage from "./app/components/QuotationsPage";
        import ExternalReceipt from "./app/receipt/ExternalReceipt";
        const props = ${JSON.stringify(props)};
        createRoot(document.getElementById("root")).render(<React.StrictMode>
          {location.pathname === "/receipt" ? <ExternalReceipt/> : location.pathname === "/quotes"
            ? <QuotationsPage {...props} detailTarget={{id:props.targetId}}/> : <ReceiptsPanel {...props}/>}
        </React.StrictMode>);`,
      loader: "tsx", resolveDir: process.cwd(),
    },
    bundle: true, write: false, outdir: "memory-only", jsx: "automatic", loader: { ".css": "local-css" },
  });
  const script = bundle.outputFiles.find(file => file.path.endsWith(".js")).text;
  const css = bundle.outputFiles.find(file => file.path.endsWith(".css")).text;
  const globals = (await readFile("app/globals.css", "utf8")).replace('@import "tailwindcss";', "");
  const theme = await readFile("app/zhixu-theme.css", "utf8");
  const origin = "http://127.0.0.1";
  const executablePath = process.env.VALIDATION_BROWSER_PATH;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : { channel: "msedge" }) });
  try {
    const context = await browser.newContext({ viewport: { width: 320, height: 760 } });
    const errors = [];
    context.on("page", page => page.on("pageerror", e => errors.push(e.name)));
    await context.route("**/*", async route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (["/", "/receipt", "/quotes"].includes(url.pathname)) {
        return route.fulfill({ status: 200, contentType: "text/html; charset=utf-8",
          body: '<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>' +
            globals + theme + css + '</style><div id="root"></div><script src="/ui.js"></script>' });
      }
      if (url.pathname === "/ui.js") return route.fulfill({ status: 200, contentType: "text/javascript", body: script });
      if (!["/api/growth/receipts", "/api/growth/receipts/respond", "/api/quotations"].includes(url.pathname)) return route.abort();
      const external = url.pathname.endsWith("/respond");
      assert.ok(!url.hash && (!external || !url.search));
      const endpoint = external ? responses : url.pathname === "/api/quotations" ? quotations : receipts;
      const response = await endpoint[req.method()](request(req.postDataJSON(), external, url.search));
      return route.fulfill({ status: response.status, contentType: "application/json", body: await response.text() });
    });
    const internal = await context.newPage(), customer = await context.newPage();
    internal.setDefaultTimeout(5000); customer.setDefaultTimeout(5000);
    const fits = async page => {
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth ? [] :
        [document.documentElement.scrollWidth, window.innerWidth, ...[...document.querySelectorAll("body *")]
          .filter(el => !el.closest("table") && (el.scrollWidth > el.clientWidth || el.getBoundingClientRect().right > window.innerWidth))
          .map(el => [el.tagName, el.className, el.clientWidth, el.scrollWidth, Math.round(el.getBoundingClientRect().right)])]);
      assert.deepEqual(overflow, [], "receipt page must not overflow the viewport");
    };
    const click = (page, name) => page.getByRole("button", { name, exact: true }).click();
    const quote = await context.newPage();
    quote.setDefaultTimeout(8000);
    await quote.setViewportSize({ width: 1280, height: 800 });
    await quote.goto(origin + "/quotes");
    await quote.getByText("v3 回签 · 未发起").waitFor();
    const convert = quote.getByRole("button", { name: "确认成交并转订单", exact: true });
    await convert.click();
    await quote.getByText("v3 回签 · 未发起").waitFor();
    await quote.getByText(/确认客户已接受此报价/).waitFor();
    await click(quote, "取消");
    await internal.goto(origin);
    await click(internal, "查看差异");
    await internal.getByText("所比较的报价内容一致。").waitFor();
    await click(internal, "发起链接回签");
    await fits(internal);
    await click(internal, "确认生成链接");
    const url = await internal.getByLabel("本次回签链接").inputValue();
    assert.ok(url.startsWith(origin + "/receipt#") && new URL(url).hash.length === 44);
    await fits(internal);
    await click(quote, "刷新回签");
    await quote.getByText("v3 回签 · 链接待回复").waitFor();
    assert.ok(await convert.isDisabled());
    await customer.goto(url).catch(() => { throw new Error("failed to load confirmation page"); });
    await customer.getByText("演示商品").waitFor();
    assert.ok(customer.url() === origin + "/receipt");
    await fits(customer);
    await customer.getByLabel("要求修改").check();
    await customer.getByLabel("您的姓名或称呼").fill("演示填报人");
    await customer.getByLabel("请说明需要调整的内容").fill("调整数量");
    await customer.getByRole("checkbox").check();
    await click(customer, "提交 · 要求修改");
    await customer.getByText(/已记录您的回复/).waitFor();
    await click(quote, "刷新回签");
    await quote.getByText("v3 回签 · 要求修改").waitFor();
    assert.ok(await convert.isDisabled());
    await click(internal, "刷新回执");
    await internal.getByText(/外部回复 · 要求修改/).waitFor();
    assert.equal(await internal.getByLabel("本次回签链接").count(), 0);
    await fits(internal);
    await internal.setViewportSize({ width: 1280, height: 800 });
    await click(internal, "返回报价列表");
    await internal.getByRole("columnheader", { name: "当前版本回签" }).waitFor();
    await fits(internal);
    assert.deepEqual(errors, []);
  } finally { await browser.close(); }
}
