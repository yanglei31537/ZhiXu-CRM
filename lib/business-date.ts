export const BUSINESS_TIME_ZONE = "Asia/Shanghai";
export const MIN_HISTORICAL_ORDER_DATE = "1900-01-01";

export type ExcelDateSystem = "1900" | "1904";
export type HistoricalOrderDateIssue = "missing" | "invalid" | "before_minimum" | "future" | null;

export type CalendarDateNormalizationOptions = {
  excelDateSystem?: ExcelDateSystem;
};

export type HistoricalOrderDateOptions = CalendarDateNormalizationOptions & {
  minDate?: string;
  now?: Date;
  timeZone?: string;
  today?: string;
};

export type HistoricalOrderDateResult = {
  value: string;
  issue: HistoricalOrderDateIssue;
};

export function businessToday(now = new Date(), timeZone = BUSINESS_TIME_ZONE) {
  if (!(now instanceof Date) || Number.isNaN(now.getTime())) throw new Error("invalid_business_time");
  const parts = new Intl.DateTimeFormat("en", {
    timeZone,
    calendar: "gregory",
    numberingSystem: "latn",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).formatToParts(now);
  const year = parts.find(part => part.type === "year")?.value;
  const month = parts.find(part => part.type === "month")?.value;
  const day = parts.find(part => part.type === "day")?.value;
  const result = `${year ?? ""}-${month ?? ""}-${day ?? ""}`;
  if (!isStrictCalendarDate(result)) throw new Error("invalid_business_calendar_date");
  return result;
}

export function isStrictCalendarDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 1 || year > 9999 || month < 1 || month > 12 || day < 1) return false;
  const daysInMonth = [31, isLeapYear(year) ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  return day <= daysInMonth[month - 1];
}

export function normalizeCalendarDate(value: unknown, options: CalendarDateNormalizationOptions = {}) {
  if (value === null || value === undefined || value === "") return "";
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return "";
    const result = value.toISOString().slice(0, 10);
    return isStrictCalendarDate(result) ? result : "";
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "";
    const compactNumber = Number.isSafeInteger(value) ? normalizeCompactDate(String(value)) : "";
    if (compactNumber) return compactNumber;
    return options.excelDateSystem ? normalizeExcelSerialDate(value, options.excelDateSystem) : "";
  }
  if (typeof value !== "string") return "";
  const source = value.trim();
  if (!source) return "";

  const compact = normalizeCompactDate(source);
  if (compact) return compact;

  const separated = /^(\d{4})\s*([\-/.])\s*(\d{1,2})\s*\2\s*(\d{1,2})$/.exec(source);
  if (separated) return canonicalDate(separated[1], separated[3], separated[4]);

  const chinese = /^(\d{4})\s*年\s*(\d{1,2})\s*月\s*(\d{1,2})\s*日?$/.exec(source);
  if (chinese) return canonicalDate(chinese[1], chinese[2], chinese[3]);

  const timestamp = /^(\d{4}-\d{2}-\d{2})[Tt ](?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d(?:\.\d{1,9})?)?(?:[Zz]|[+-](?:[01]\d|2[0-3]):[0-5]\d)?$/.exec(source);
  return timestamp && isStrictCalendarDate(timestamp[1]) ? timestamp[1] : "";
}

export function normalizeHistoricalOrderDate(value: unknown, options: HistoricalOrderDateOptions = {}): HistoricalOrderDateResult {
  if (value === null || value === undefined || (typeof value === "string" && !value.trim())) {
    return { value: "", issue: "missing" };
  }
  const normalized = normalizeCalendarDate(value, options);
  if (!normalized) return { value: "", issue: "invalid" };
  const minDate = options.minDate ?? MIN_HISTORICAL_ORDER_DATE;
  const today = options.today ?? businessToday(options.now ?? new Date(), options.timeZone ?? BUSINESS_TIME_ZONE);
  if (!isStrictCalendarDate(minDate) || !isStrictCalendarDate(today)) throw new Error("invalid_historical_order_date_policy");
  if (normalized < minDate) return { value: normalized, issue: "before_minimum" };
  if (normalized > today) return { value: normalized, issue: "future" };
  return { value: normalized, issue: null };
}

export function isHistoricalOrderDate(value: unknown, options: HistoricalOrderDateOptions = {}) {
  return normalizeHistoricalOrderDate(value, options).issue === null;
}

function normalizeCompactDate(value: string) {
  const match = /^(\d{4})(\d{2})(\d{2})$/.exec(value);
  return match ? canonicalDate(match[1], match[2], match[3]) : "";
}

function canonicalDate(year: string, month: string, day: string) {
  const result = `${year.padStart(4, "0")}-${month.padStart(2, "0")}-${day.padStart(2, "0")}`;
  return isStrictCalendarDate(result) ? result : "";
}

function normalizeExcelSerialDate(value: number, dateSystem: ExcelDateSystem) {
  if (value < 0 || value > 2_958_465) return "";
  const daysFromUnixEpoch = value - 25_569 + (dateSystem === "1904" ? 1_462 : 0);
  const milliseconds = Math.round(daysFromUnixEpoch * 86_400_000);
  const date = new Date(milliseconds);
  if (Number.isNaN(date.getTime())) return "";
  const result = date.toISOString().slice(0, 10);
  return isStrictCalendarDate(result) ? result : "";
}

function isLeapYear(year: number) {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}
