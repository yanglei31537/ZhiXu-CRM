// Public inputs are decimal strings. The v1 native protocol and results use signed
// integer strings: cents for money, millionths for quantity/price/tax, bps for margins.
export type DayFlow = { day: number; incoming: string; outgoing: string; selected: string };
export type Scenario =
  | { kind: "cash"; cash: string; days: DayFlow[] }
  | { kind: "cost"; qty: string; sale: string; vat: string; cost: string; exposed: string; shock: string }
  | { kind: "order"; qty: string; sale: string; vat: string; available: string; stockCost: string; buy: string; buyVat: string; cash: string };
export type ScenarioKind = Scenario["kind"];
export const delayOptions = [0, 30, 60, 90] as const;
export const simulatorAccess = ["reports.read", "finance.read", "orders.read", "customers.read"];
export const materialAccess = ["inventory.read", "products.read", "suppliers.read"];
export function maySimulate(permissions: readonly string[], kind: ScenarioKind) {
  return simulatorAccess.every(p => permissions.includes(p)) &&
    (kind === "cash" || materialAccess.every(p => permissions.includes(p)));
}

export function resolveScenario(phrase = ""): { kind: ScenarioKind; delay: number; shock: string; qty: string; notice: string } {
  const text = phrase.slice(0, 256).normalize("NFKC").replace(/\s/g, "");
  const cost = /原料|原材料|采购|涨价|降价|成本|毛利/.test(text);
  const order = /新单|新订单|接单|接一|接下|接了|库存|补货|(?:能否|能不能)接.{0,8}单/.test(text);
  const change = /(?:涨价?|上升|增加|上涨|提高|降低|下降|降价?|下跌|跌价?|变动)([+-]?\d{1,3}(?:\.\d{1,2})?)%/.exec(text);
  const days = /(?:推迟|晚|延后|延迟|拖延|延期|延|慢)(?:回款|付款|支付|了)?(\d{1,6})天/.exec(text);
  const requested = days ? Number(days[1]) : 30;
  const supported = [30, 60, 90].includes(requested);
  const quantity = /(?:^|[^\d.])(\d{1,12}(?:\.\d{1,6})?)(?:件|个|套|台|箱|吨|千克|公斤|米|只|份)/.exec(text);
  return {
    kind: days || /回款|延期付款/.test(text) ? "cash" : order ? "order" : cost ? "cost" : "cash",
    delay: supported ? requested : 30,
    notice: supported ? "" : "暂不支持延迟 " + requested + " 天，当前对照 30、60、90 天三种假设。",
    shock: change ? (/降|跌/.test(change[0]) ? "-" + change[1].replace(/^[+-]/, "") : change[1].replace(/^\+/, "")) :
      cost && text.includes("%") ? "" : /降|跌/.test(text) ? "-10" : "10",
    qty: quantity?.[1] ?? "",
  };
}

const zero = BigInt(0), unit = BigInt(1_000_000), cents = BigInt("10000000000");
const positive = (v: bigint) => v < zero ? zero : v;
const round = (n: bigint, d: bigint) => (n < zero ? BigInt(-1) : BigInt(1)) * (((n < zero ? -n : n) + d / BigInt(2)) / d);
const money = (qty: bigint, price: bigint) => round(qty * price, cents);
function checkKeys(input: unknown, keys: string[]) {
  if (input === null || typeof input !== "object" || Array.isArray(input) ||
    Object.keys(input).length !== keys.length || keys.some(k => !Object.hasOwn(input, k))) throw new RangeError("试算参数不完整或包含未知字段");
}
export function scaled(raw: string, label: string, scale = 6, signed = false) {
  const digits = scale === 2 ? 26 : 12;
  if (typeof raw !== "string" || !raw.trim()) throw new RangeError("请填写" + label);
  if (raw.length > 32 || !new RegExp("^" + (signed ? "-?" : "") + "\\d{1," + digits + "}(?:\\.\\d{1," + scale + "})?$").test(raw.trim()))
    throw new RangeError(label + "须为" + (signed ? "" : "非负") + "数字，整数最多 " + digits + " 位，小数最多 " + scale + " 位");
  const [whole, decimal = ""] = raw.trim().replace(/^-/, "").split(".");
  return BigInt(whole + decimal.padEnd(scale, "0")) * (raw.trim().startsWith("-") ? BigInt(-1) : BigInt(1));
}
function percent(raw: string, label: string, signed = false) {
  const n = scaled(raw, label, 4, signed);
  if (n > unit || n < -unit) throw new RangeError(label + "应在 " + (signed ? "-100" : "0") + "% 到 100% 之间");
  return n;
}
const cashInput = (value: string) => value === "" ? null : scaled(value, "可用现金", 2).toString();
export function normalizeScenario(s: Scenario) {
  if (s?.kind === "cash") {
    checkKeys(s, ["kind", "days", "cash"]);
    if (!Array.isArray(s.days) || s.days.length > 91) throw new RangeError("仅支持今天至第 90 天");
    const seen = new Set<number>();
    const days = s.days.map(d => {
      checkKeys(d, ["day", "incoming", "outgoing", "selected"]);
      if (!Number.isInteger(d.day) || d.day < 0 || d.day > 90 || seen.has(d.day)) throw new RangeError("账期超出范围或重复");
      seen.add(d.day);
      const incoming = scaled(d.incoming, "预计收款", 2), selected = scaled(d.selected, "客户回款", 2);
      if (selected > incoming) throw new RangeError("客户回款不能超过当日总收款");
      return { day: d.day, incoming: String(incoming), outgoing: String(scaled(d.outgoing, "预计付款", 2)), selected: String(selected) };
    });
    return { v: 1, kind: s.kind, cash: cashInput(s.cash), days };
  }
  if (s?.kind !== "cost" && s?.kind !== "order") throw new RangeError("请选择试算方案");
  checkKeys(s, ["kind", "qty", "sale", "vat", ...(s.kind === "cost" ? ["cost", "exposed", "shock"] : ["available", "stockCost", "buy", "buyVat", "cash"])]);
  const qty = scaled(s.qty, "数量");
  if (qty === zero) throw new RangeError("数量须大于零");
  const base = { v: 1, qty: String(qty), sale: String(scaled(s.sale, "含税售价")), vat: String(percent(s.vat, "销项税率")) };
  if (s.kind === "cost") {
    const cost = scaled(s.cost, "单位成本"), exposed = scaled(s.exposed, "受影响的单位成本");
    if (exposed > cost) throw new RangeError("受影响的部分不能高于单位成本");
    return { ...base, kind: s.kind, cost: String(cost), exposed: String(exposed), shock: String(percent(s.shock, "涨跌幅", true)) };
  }
  const available = scaled(s.available, "可用库存");
  const price = (raw: string, label: string, needed: boolean, rate = false) =>
    String(raw === "" && !needed ? zero : rate ? percent(raw, label) : scaled(raw, label));
  return { ...base, kind: s.kind, available: String(available), cash: cashInput(s.cash),
    stockCost: price(s.stockCost, "库存单位成本", available > zero),
    buy: price(s.buy, "补货未税单价", qty > available), buyVat: price(s.buyVat, "采购税率", qty > available, true) };
}
export type NormalScenario = ReturnType<typeof normalizeScenario>;

export function evaluateScenario(s: NormalScenario) {
  const cash = s.cash != null ? BigInt(s.cash) : null;
  if (s.kind === "cash") {
    const rows = delayOptions.map(delay => {
      const flow = Array<bigint>(91).fill(zero);
      for (const day of s.days) {
        flow[day.day] += BigInt(day.incoming) - BigInt(day.outgoing) - BigInt(day.selected);
        if (day.day + delay <= 90) flow[day.day + delay] += BigInt(day.selected);
      }
      let net = zero, reserve = zero, peakDay: number | null = null, firstGap: number | null = null;
      const checkpoints: string[] = [];
      flow.forEach((value, day) => {
        net += value;
        if (-net > reserve) { reserve = -net; peakDay = day; }
        if (cash !== null && cash + net < zero && firstGap === null) firstGap = day;
        if (day === 30 || day === 60 || day === 90) checkpoints.push(String((cash ?? zero) + net));
      });
      return { delay, reserve: String(reserve), peakDay, firstGap,
        gap: cash === null ? null : String(positive(reserve - cash)), checkpoints };
    });
    return { kind: s.kind, rows };
  }
  const qty = BigInt(s.qty), gross = money(qty, BigInt(s.sale)), net = round(gross * unit, unit + BigInt(s.vat));
  const sales = { gross: String(gross), net: String(net) };
  const margin = (cost: bigint) => ({ cost: String(cost), profit: String(net - cost),
    rate: net === zero ? null : String(round((net - cost) * BigInt(10_000), net)) });
  if (s.kind === "cost") {
    const cost = BigInt(s.cost);
    const next = round(cost * unit + BigInt(s.exposed) * BigInt(s.shock), unit);
    return { kind: s.kind, ...sales, before: margin(money(qty, cost)), after: margin(money(qty, next)), next: String(next) };
  }
  const available = BigInt(s.available), missing = positive(qty - available);
  const inventory = money(qty - missing, BigInt(s.stockCost)), purchase = money(missing, BigInt(s.buy));
  const payment = purchase + round(purchase * BigInt(s.buyVat), unit);
  return { kind: s.kind, ...sales, ...margin(inventory + purchase), used: String(qty - missing),
    remaining: String(positive(available - qty)), missing: String(missing), inventory: String(inventory),
    purchase: String(purchase), payment: String(payment), gap: cash === null ? null : String(positive(payment - cash)) };
}
export type ScenarioResult = ReturnType<typeof evaluateScenario>;
