# Order scenarios and personal follow-up

[中文](decision.md) · [English overview](../../README.en.md)

Open **销售 → 经营中心 → 接单推演** or click **接单推演** in a quotation. In a fresh desktop trial, create the fictional company and choose **比较接单方案** on the dashboard. On a narrow screen, use **调整条件** to edit assumptions.

## Try the example

Leave overdue receivables out, enter zero for opening cash, and keep the extra payment at zero. Use the approved quotation before converting it or changing inventory.

| CNY unless stated | A · Original volume | B · 50% more | B · Wait for delivery |
| --- | ---: | ---: | ---: |
| Ship on day | 7 | 7 | 11 |
| Gross sale including tax | 11,304.00 | 16,956.00 | 16,956.00 |
| Estimated gross profit | 2,799.54 | 3,954.31 | 4,199.31 |
| Film to buy immediately | 0 kg | 250 kg | 0 kg |
| Additional cash purchase today | 0.00 | 3,045.35 | 0.00 |

The quotation supplies quantities, units, prices and tax rates. The other terms are assumptions. Scenario B assumes a 10% spot cost increase, inbound goods arriving seven days late and the customer paying 30 days late. You need 870 kg of film and have 620 kg. The 800 kg purchase originally due on day four would arrive on day eleven.

1. Expand a product under **逐项核对货源** to see stock, planned deliveries and the purchase price reference.
2. Choose **用此条件重算 B** to try shipping on day eleven. This avoids an extra spot purchase under the stated assumptions. Delaying shipment also moves the balance payment.
3. To keep the original date, reset and select **协商预收**. A 30% advance would be CNY 5,086.80. Confirm both supply and credit before agreeing.
4. Move the slider or use the arrow keys to check the three closing balances from today through day 90. **不接单** is the baseline without this order.
5. Choose **仅保存方案** to keep a personal version. Search by customer, quotation or task number. **我的方案记录** shows the latest 20 events. Loading historical terms recalculates them against current records.

## How to read the results

- Blank opening cash means unknown. The chart then shows cumulative net inflow and the minimum opening balance required. A zero means you have explicitly assumed no opening funds. Closing balances do not show intraday timing.
- Gross profit uses tax-exclusive sales and estimated inventory and purchase costs. Extra payments affect cash only. Missing costs and unpriced shortages are marked for review. The system does not silently assume zero costs.
- Stock is allocated once per scenario, even across repeated products. Approved incoming supply counts only if it would arrive on time. An emergency purchase uses the latest same-unit receipt, adjusted by the cost assumption and tax, and assumes immediate payment. Existing purchase commitments are not charged again. Check any payables yet to be recorded.
- Overdue receivables are excluded by default. You can model collecting them today. Late payment affects the selected customer's scheduled receivables and the new order balance. Advances are still received today. The baseline keeps existing terms. Overdue payables fall on day zero. Undated balances and amounts beyond the horizon are identified separately.
- A proposal checks when available and inbound goods could cover demand, then recalculates any advance needed in whole percentage points. Where a full advance would still fall short, check the remaining gap.
- Each calculation covers one quotation of 1–200 rows, up to 5,000 stock positions and 5,000 incoming lines. It never posts a sale, reserves goods, changes the ledger or waives an approval.

## Optional follow-up

Confirm **委托数字员工跟进** to enable periodic checks. The service evaluates the stored terms as if you accepted the order today. Update the starting balance and relative dates when circumstances change. Checks normally run every few minutes in batches of up to 20 while the service and worker are running. **立即复核** checks saved assumptions on demand.

The worker creates or reuses a CRM task assigned to the employee who opted in. Other staff with normal CRM access may see the task. The task contains no scenario amounts or verbatim customer messages. After you complete the task, the next unchanged review clears the alert. Changed findings can trigger a new task. A changed quotation version pauses reviews. Conversion or cancellation ends them. Pausing preserves existing tasks.

Review requires reporting, finance, sales orders, customers, quotations, products, inventory and supplier read access. Automated follow-up additionally requires CRM read and customer write access. The worker rechecks membership and permissions. Audit entries record the initiating employee and operation.

No cloud model is required. With a configured assistant, **请 AI 复核** lets you review the destination before sending a qualitative comparison. Only predefined risk labels and relative comparisons are sent. No amounts, record identifiers, customer names or free-text business records are sent. The model cannot execute actions or change the figures. Provider charges may apply.

## Reproducing the checks

After installing project dependencies, set `VALIDATION_POSTGRES_BIN` to a local directory containing initdb and pg_ctl. Run `npm run test:growth -- --decision`. The checks run in a temporary cluster with a fictional company.

For an optional browser pass, set `VALIDATION_PLAYWRIGHT_MODULE` to the absolute entry file of a trusted local Playwright module. The default browser is installed Edge. Set `VALIDATION_BROWSER_PATH` to use a Chromium executable instead. The in-memory page calls the same test database through the read and preview handlers. It covers five window widths from 320 to 820 pixels, explicit acceptance of proposed terms, the cash timeline and rescheduling delivery.