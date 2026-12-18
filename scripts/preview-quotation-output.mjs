import "./validation-typescript-loader.mjs";
import { createServer } from "node:http";
import { mkdir, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

if (!process.argv.includes("--synthetic-only")) throw new Error("Use --synthetic-only; this preview never reads business records");
const { QUOTATION_OUTPUT_CSP, renderQuotationHtml, validateQuotationSnapshot } = await import("../lib/quotation-output.ts");
const lines = Array.from({ length: 12 }, (_, i) => ({ lineNumber: i + 1, productCode: `TEST-${String(i + 1).padStart(3, "0")}`, productName: `隔离验收商品 ${i + 1}`, specification: "电子组件 · 测试规格（非真实业务数据）", unit: "件", quantity: "3.0000", unitPrice: "113.0000", taxRate: "0.130000", amountExcludingTax: "300.00", taxAmount: "39.00", amountIncludingTax: "339.00", notes: i === 1 ? "这是一段用于检查换行的商品备注。所有商品为测试数据，不得用于真实交易。" : "" }));
const quote = validateQuotationSnapshot({ id: 1, revision: 2, quoteNumber: "仅用于验收-QT-001", customerName: "隔离测试客户（虚构）", customerGroupName: "虚构客户集团", orgUnitName: "研发采购部", quoteDate: "2026-01-01", validUntil: "2026-01-31", status: "approved", notes: "用于验证中文、长文本、金额、历史版本与纸张排版；不代表真实报价。", createdBy: "验收制单人", approvedBy: "验收审核人", amountExcludingTax: "3600.00", taxAmount: "468.00", amountIncludingTax: "4068.00", lines }, 1, 2);
const html = renderQuotationHtml({ quote, company: { name: "虚构供应商 · 仅用于验收", taxNumber: "测试税号", address: "不涉及真实地址", phone: "不涉及真实电话" }, currentRevision: 3, currentStatus: "cancelled", snapshotHash: "0".repeat(64), snapshotCreatedAt: "2026-01-01T08:00:00Z", generatedAt: "2026-11-06T08:00:00Z", expired: true });
const directory = fileURLToPath(new URL("../work/crm-progress/", import.meta.url));
await mkdir(directory, { recursive: true });
await writeFile(new URL("../work/crm-progress/quotation-output-synthetic.html", import.meta.url), html);
const server = createServer((request, response) => {
  if (request.method !== "GET" || request.url !== "/") { response.writeHead(404); response.end(); return; }
  response.writeHead(200, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store", "Content-Security-Policy": QUOTATION_OUTPUT_CSP + "; sandbox allow-modals", "X-Content-Type-Options": "nosniff" });
  response.end(html);
});
server.listen(3003, "127.0.0.1", () => console.log("Synthetic quotation preview: http://127.0.0.1:3003/ (no database access)"));
process.on("SIGINT", () => server.close(() => process.exit(0)));
process.on("SIGTERM", () => server.close(() => process.exit(0)));
