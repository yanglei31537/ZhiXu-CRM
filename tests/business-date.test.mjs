import assert from "node:assert/strict";
import test from "node:test";

import {
  BUSINESS_TIME_ZONE,
  businessToday,
  isHistoricalOrderDate,
  isStrictCalendarDate,
  MIN_HISTORICAL_ORDER_DATE,
  normalizeCalendarDate,
  normalizeHistoricalOrderDate,
} from "../lib/business-date.ts";

test("businessToday follows Asia/Shanghai across the UTC day boundary", () => {
  assert.equal(BUSINESS_TIME_ZONE, "Asia/Shanghai");
  assert.equal(businessToday(new Date("2026-07-19T15:59:59.999Z")), "2026-07-19");
  assert.equal(businessToday(new Date("2026-07-19T16:00:00.000Z")), "2026-07-20");
});

test("strict calendar dates reject impossible days and year zero", () => {
  for (const value of ["2016-02-29", "2025-01-02", "9999-12-31"]) assert.equal(isStrictCalendarDate(value), true, value);
  for (const value of ["0000-01-01", "2015-02-29", "2025-2-02", "2025-04-31", "2025-13-01"]) assert.equal(isStrictCalendarDate(value), false, value);
});

test("calendar normalization accepts explicit business formats without truncating garbage", () => {
  for (const [source, expected] of [
    ["2025-01-02", "2025-01-02"],
    ["2025/1/2", "2025-01-02"],
    ["2025.1.2", "2025-01-02"],
    ["20250102", "2025-01-02"],
    ["2025年1月2日", "2025-01-02"],
    ["2025-01-02T23:30:00+08:00", "2025-01-02"],
  ]) assert.equal(normalizeCalendarDate(source), expected, String(source));
  for (const source of ["1/2/2025", "2025-01-02垃圾", "2025-01-02T25:00:00Z", "2015-02-29"]) {
    assert.equal(normalizeCalendarDate(source), "", source);
  }
});

test("Excel numeric dates honor the workbook 1900 or 1904 date system", () => {
  assert.equal(normalizeCalendarDate(42006, { excelDateSystem: "1900" }), "2015-01-02");
  assert.equal(normalizeCalendarDate(40544, { excelDateSystem: "1904" }), "2015-01-02");
  assert.equal(normalizeCalendarDate(42006), "", "numeric dates without an XLSX epoch must not be guessed");
});

test("historical order policy distinguishes missing, invalid, too-old and future dates", () => {
  const policy = { today: "2026-07-20" };
  assert.equal(MIN_HISTORICAL_ORDER_DATE, "1900-01-01");
  assert.deepEqual(normalizeHistoricalOrderDate("", policy), { value: "", issue: "missing" });
  assert.deepEqual(normalizeHistoricalOrderDate("2025-02-29", policy), { value: "", issue: "invalid" });
  assert.deepEqual(normalizeHistoricalOrderDate("1899-12-31", policy), { value: "1899-12-31", issue: "before_minimum" });
  assert.deepEqual(normalizeHistoricalOrderDate("2026-07-21", policy), { value: "2026-07-21", issue: "future" });
  assert.deepEqual(normalizeHistoricalOrderDate("2016-07-20", policy), { value: "2016-07-20", issue: null });
  assert.equal(isHistoricalOrderDate("2016-07-20", policy), true);
  assert.equal(isHistoricalOrderDate("2026-07-21", policy), false);
});
