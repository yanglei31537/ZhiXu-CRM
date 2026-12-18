export const DEFAULT_BUSINESS_TIME_ZONE = "Asia/Shanghai";

function validDate(value: Date) {
  if (!(value instanceof Date) || Number.isNaN(value.getTime())) throw new Error("invalid_dashboard_time");
  return value;
}

export function formatDashboardDate(value: Date, timeZone = DEFAULT_BUSINESS_TIME_ZONE) {
  const date = validDate(value);
  const calendarDate = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    year: "numeric",
    month: "long",
    day: "numeric",
  }).format(date);
  const weekday = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    weekday: "long",
  }).format(date);
  return `${calendarDate} · ${weekday}`;
}

export function dashboardGreeting(value: Date, timeZone = DEFAULT_BUSINESS_TIME_ZONE) {
  const date = validDate(value);
  const hourPart = new Intl.DateTimeFormat("zh-CN", {
    timeZone,
    hour: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date).find(part => part.type === "hour")?.value;
  const hour = Number(hourPart);
  if (!Number.isInteger(hour)) return "你好";
  if (hour < 6) return "凌晨好";
  if (hour < 9) return "早上好";
  if (hour < 12) return "上午好";
  if (hour < 14) return "中午好";
  if (hour < 18) return "下午好";
  return "晚上好";
}
