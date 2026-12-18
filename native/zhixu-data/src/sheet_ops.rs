//! One private, short-lived workspace per file. No global index, user data on
//! disk, regex evaluation or floating-point arithmetic.
use crate::sheet_input::Sheet;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;
use std::io::{self, Write};

const MAX_FOLDED_BYTES: usize = 32 * 1024 * 1024;
const MAX_OUTPUT_BYTES: usize = 12 * 1024 * 1024;
const MAX_GROUPS: usize = 30;
const SCALE: i128 = 1_000_000;
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(tag = "op", rename_all = "lowercase", deny_unknown_fields)]
enum Request {
    Info {},
    Query {
        sheet: usize,
        #[serde(default)]
        q: String,
        column: Option<usize>,
        amount: Option<usize>,
        multiplier: Option<usize>,
        group: Option<usize>,
        #[serde(default)]
        offset: usize,
        limit: usize,
    },
    Export {
        sheet: usize,
        #[serde(default)]
        q: String,
        column: Option<usize>,
        #[serde(default)]
        offset: usize,
        limit: usize,
    },
    Batch {
        sheet: usize,
        #[serde(default)]
        offset: usize,
        limit: usize,
    },
}

#[derive(Serialize)]
struct SheetInfo<'a> {
    name: &'a str,
    headers: &'a [String],
    rows: usize,
}

#[derive(Serialize)]
struct Batch<'a> {
    offset: usize,
    rows: Vec<&'a Vec<String>>,
}

#[derive(Serialize)]
struct Preview<'a> {
    index: usize,
    values: &'a [String],
}

#[derive(Serialize)]
struct Page<'a> {
    total: usize,
    offset: usize,
    rows: Vec<Preview<'a>>,
    summary: Option<&'a Value>,
}

// Count escaped JSON bytes before cloning the selected values. A file with long
// cells or many control characters must not allocate an unbounded response.
struct Budget(usize);
impl Write for Budget {
    fn write(&mut self, data: &[u8]) -> io::Result<usize> {
        self.0 = self
            .0
            .checked_sub(data.len())
            .ok_or(io::ErrorKind::FileTooLarge)?;
        Ok(data.len())
    }
    fn flush(&mut self) -> io::Result<()> {
        Ok(())
    }
}

fn bounded(value: impl Serialize) -> Result<Value> {
    serde_json::to_writer(Budget(MAX_OUTPUT_BYTES), &value).map_err(|_| "batch_too_large")?;
    serde_json::to_value(value).map_err(|_| "invalid_request")
}

pub struct Workspace {
    sheets: Vec<Sheet>,
    active: Option<Selection>,
}

impl Workspace {
    pub fn new(sheets: Vec<Sheet>) -> Self {
        Self {
            sheets,
            active: None,
        }
    }

    fn select(
        &mut self,
        sheet: usize,
        column: Option<usize>,
        query: &str,
    ) -> Result<(&Sheet, &mut Selection)> {
        let s = self.sheets.get(sheet).ok_or("invalid_sheet")?;
        if column.is_some_and(|i| i >= s.headers.len()) {
            return Err("invalid_column");
        }
        let terms = split_terms(query)?;
        if self
            .active
            .as_ref()
            .is_none_or(|a| a.sheet != sheet || a.column != column)
        {
            self.active = Some(Selection::new(sheet, column, s.rows.len()));
        }
        let selection = self.active.as_mut().ok_or("invalid_sheet")?;
        selection.search(&s.rows, terms);
        Ok((s, selection))
    }

    pub fn execute(&mut self, req: Value) -> Result<Value> {
        let req: Request = serde_json::from_value(req).map_err(|_| "invalid_request")?;
        match req {
            Request::Info {} => {
                #[derive(Serialize)]
                struct Info<'a> {
                    sheets: Vec<SheetInfo<'a>>,
                }
                bounded(Info {
                    sheets: self
                        .sheets
                        .iter()
                        .map(|s| SheetInfo {
                            name: &s.name,
                            headers: &s.headers,
                            rows: s.rows.len(),
                        })
                        .collect(),
                })
            }
            Request::Batch {
                sheet,
                offset,
                limit,
            } => {
                if !(1..=2000).contains(&limit) {
                    return Err("invalid_limit");
                }
                let s = self.sheets.get(sheet).ok_or("invalid_sheet")?;
                // Batches deliberately ignore the active filter. Advancing the
                // offset always covers the same contiguous original rows.
                let remaining = s.rows.get(offset..).ok_or("invalid_request")?;
                bounded(Batch {
                    offset,
                    rows: remaining.iter().take(limit).collect(),
                })
            }
            Request::Export {
                sheet,
                q,
                column,
                offset,
                limit,
            } => {
                if !(1..=2000).contains(&limit) {
                    return Err("invalid_limit");
                }
                let (s, selection) = self.select(sheet, column, &q)?;
                let remaining = selection.hits.get(offset..).ok_or("invalid_request")?;
                bounded(Batch {
                    offset,
                    rows: remaining
                        .iter()
                        .take(limit)
                        .map(|&id| &s.rows[id])
                        .collect(),
                })
            }
            Request::Query {
                sheet,
                q,
                column,
                amount,
                multiplier,
                group,
                offset,
                limit,
            } => {
                if !(1..=100).contains(&limit) {
                    return Err("invalid_limit");
                }
                let (s, selection) = self.select(sheet, column, &q)?;
                if amount.is_none() && multiplier.is_some() {
                    return Err("invalid_request");
                }
                if [amount, multiplier, group]
                    .into_iter()
                    .flatten()
                    .any(|i| i >= s.headers.len())
                {
                    return Err("invalid_column");
                }
                let summary = match amount {
                    None => None,
                    Some(amount) => {
                        if selection.stats.as_ref().is_none_or(|c| {
                            c.amount != amount || c.multiplier != multiplier || c.group != group
                        }) {
                            selection.stats = Some(Stats {
                                amount,
                                multiplier,
                                group,
                                value: summarize(
                                    &s.rows,
                                    &selection.hits,
                                    amount,
                                    multiplier,
                                    group,
                                )?,
                            });
                        }
                        selection.stats.as_ref().map(|c| &c.value)
                    }
                };
                let rows = selection
                    .hits
                    .iter()
                    .skip(offset)
                    .take(limit)
                    .map(|&index| Preview {
                        index,
                        values: &s.rows[index],
                    })
                    .collect();
                bounded(Page {
                    total: selection.hits.len(),
                    offset,
                    rows,
                    summary,
                })
            }
        }
    }
}

struct Stats {
    amount: usize,
    multiplier: Option<usize>,
    group: Option<usize>,
    value: Value,
}

struct Selection {
    sheet: usize,
    column: Option<usize>,
    index: Option<FoldedRows>,
    terms: Vec<String>,
    hits: Vec<usize>,
    stats: Option<Stats>,
}

impl Selection {
    fn new(sheet: usize, column: Option<usize>, count: usize) -> Self {
        Self {
            sheet,
            column,
            index: None,
            terms: Vec::new(),
            hits: (0..count).collect(),
            stats: None,
        }
    }

    fn search(&mut self, rows: &[Vec<String>], terms: Vec<String>) {
        if self.terms == terms {
            return;
        }
        self.stats = None;
        if terms.is_empty() {
            self.hits.clear();
            self.hits.extend(0..rows.len());
        } else {
            let column = self.column;
            let index = self
                .index
                .get_or_insert_with(|| FoldedRows::build(rows, column));
            // When typing progressively, reuse the result set if the new
            // terms still require every earlier term.
            if !self
                .terms
                .iter()
                .all(|old| terms.iter().any(|new| new.contains(old)))
            {
                self.hits.clear();
                self.hits.extend(0..rows.len());
            }
            let mut scratch = String::new();
            self.hits.retain(|&id| {
                let text = index.get(id).unwrap_or_else(|| {
                    scratch.clear();
                    append_row(&mut scratch, &rows[id], column);
                    &scratch
                });
                terms.iter().all(|t| text.contains(t))
            });
        }
        self.terms = terms;
    }
}

fn split_terms(q: &str) -> Result<Vec<String>> {
    if q.chars().count() > 160 || q.contains('\0') {
        return Err("invalid_query");
    }
    let mut terms: Vec<String> = q
        .split_whitespace()
        .map(|token| token.chars().flat_map(char::to_lowercase).collect())
        .collect();
    terms.sort_unstable_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    terms.dedup();
    Ok(terms)
}

// A single contiguous normalized index for the current sheet / search scope.
// Oversize workbooks fall back to folding the unindexed suffix one row at a
// time. The input remains available in full for stats and verbatim export.
struct FoldedRows {
    text: String,
    ends: Vec<usize>,
}

impl FoldedRows {
    fn build(rows: &[Vec<String>], column: Option<usize>) -> Self {
        let mut text = String::new();
        let mut ends = Vec::with_capacity(rows.len() + 1);
        ends.push(0);
        for row in rows {
            // Allow conservatively for Unicode case expansion before
            // appending the next row.
            let bytes = match column {
                Some(i) => row.get(i).map_or(0, |s| s.len() + 1),
                None => row.iter().map(|s| s.len() + 1).sum(),
            };
            if bytes > (MAX_FOLDED_BYTES - text.len()) / 3 {
                break;
            }
            append_row(&mut text, row, column);
            ends.push(text.len());
        }
        Self { text, ends }
    }

    fn get(&self, id: usize) -> Option<&str> {
        let end = *self.ends.get(id + 1)?;
        Some(&self.text[self.ends[id]..end])
    }
}

fn append_row(output: &mut String, row: &[String], column: Option<usize>) {
    // A separator forbidden in query tokens prevents "ab" from matching
    // adjoining cells "a","b". Distinct tokens may each match a different cell.
    let fields = match column {
        Some(i) => row.get(i..=i).unwrap_or_default(),
        None => row,
    };
    for text in fields {
        output.extend(text.chars().flat_map(char::to_lowercase));
        output.push('\0');
    }
}

#[derive(Default)]
struct Group {
    sum: i128,
    count: usize,
}

// Each factor has six fractional digits. Round the twelve-place product
// exactly once, before adding this line to either its group or the total.
fn line_amount(a: i128, b: i128) -> Result<i128> {
    const CENT: i128 = SCALE / 100;
    const DIVISOR: i128 = SCALE * CENT;
    let product = a.checked_mul(b).ok_or("numeric_overflow")?;
    let mut cents = product / DIVISOR;
    if (product % DIVISOR).abs() >= DIVISOR / 2 {
        cents = cents
            .checked_add(product.signum())
            .ok_or("numeric_overflow")?;
    }
    cents.checked_mul(CENT).ok_or("numeric_overflow")
}

fn summarize(
    rows: &[Vec<String>],
    hits: &[usize],
    amount: usize,
    multiplier: Option<usize>,
    group: Option<usize>,
) -> Result<Value> {
    let mut sum = 0i128;
    let (mut min, mut max) = (None::<i128>, None::<i128>);
    let (mut valid, mut blank, mut invalid) = (0usize, 0usize, 0usize);
    let mut groups: HashMap<&str, Group> = HashMap::new();
    for &index in hits {
        let row = &rows[index];
        let raw = row.get(amount).map_or("", |s| s.trim());
        let factor = multiplier.map(|col| row.get(col).map_or("", |s| s.trim()));
        if raw.is_empty() || factor.is_some_and(str::is_empty) {
            blank += 1;
            continue;
        }
        let Some(n) = parse_decimal(raw) else {
            invalid += 1;
            continue;
        };
        let n = if let Some(factor) = factor {
            let Some(value) = parse_decimal(factor) else {
                invalid += 1;
                continue;
            };
            line_amount(n, value)?
        } else {
            n
        };
        valid += 1;
        sum = sum.checked_add(n).ok_or("numeric_overflow")?;
        min = Some(min.map_or(n, |x| x.min(n)));
        max = Some(max.map_or(n, |x| x.max(n)));
        if let Some(col) = group {
            let name = row.get(col).map_or("", |s| s.trim());
            let g = groups.entry(name).or_default();
            g.sum = g.sum.checked_add(n).ok_or("numeric_overflow")?;
            g.count += 1;
        }
    }
    let group_count = groups.len();
    let mut top: Vec<_> = groups.into_iter().collect();
    let by_sum =
        |a: &(&str, Group), b: &(&str, Group)| b.1.sum.cmp(&a.1.sum).then_with(|| a.0.cmp(b.0));
    if top.len() > MAX_GROUPS {
        top.select_nth_unstable_by(MAX_GROUPS, by_sum);
        top.truncate(MAX_GROUPS);
    }
    top.sort_unstable_by(by_sum);
    let top: Vec<Value> = top
        .into_iter()
        .map(|(name, g)| json!({"name":name, "sum": decimal_text(g.sum), "count":g.count}))
        .collect();
    Ok(json!({
        "sum":decimal_text(sum), "min":min.map(decimal_text), "max":max.map(decimal_text),
        "valid":valid, "invalid":invalid, "blank":blank, "groupCount":group_count, "groups":top
    }))
}

fn decimal_text(scaled: i128) -> String {
    let magnitude = scaled.unsigned_abs();
    let scale = SCALE as u128;
    let sign = if scaled < 0 { "-" } else { "" };
    let mut out = format!("{sign}{}", magnitude / scale);
    if !magnitude.is_multiple_of(scale) {
        let fraction = format!(".{:06}", magnitude % scale);
        out.push_str(fraction.trim_end_matches('0'));
    }
    out
}

// Treat malformed grouping, ambiguous text and values requiring rounding as
// invalid instead of silently summing a numeric prefix or truncating cents.
fn parse_decimal(raw: &str) -> Option<i128> {
    let raw = raw.trim();
    let (mut body, accounting) = match raw.chars().next()? {
        '(' => (raw.strip_prefix('(')?.strip_suffix(')')?.trim(), true),
        '（' => (raw.strip_prefix('（')?.strip_suffix('）')?.trim(), true),
        _ => (raw, false),
    };
    if let Some(rest) = body.strip_suffix('元') {
        body = rest.trim_end();
    }
    let mut currency = false;
    if let Some(rest) = body.strip_prefix(['¥', '￥']) {
        currency = true;
        body = rest.trim_start();
    }
    let mut negative = accounting;
    if let Some(rest) = body.strip_prefix(['+', '-', '−']) {
        if accounting {
            return None;
        }
        negative = !body.starts_with('+');
        body = rest.trim_start();
    }
    if !currency {
        if let Some(rest) = body.strip_prefix(['¥', '￥']) {
            body = rest.trim_start();
        }
    }
    let (integer, fraction) = match body.split_once('.') {
        Some((_, "")) => return None,
        Some((a, b)) => (a, b.trim_end_matches('0')),
        None => (body, ""),
    };
    if body.is_empty() || fraction.len() > 6 {
        return None;
    }
    let mut value = 0i128;
    if !integer.is_empty() {
        let mut groups = integer.split([',', '，']).peekable();
        let mut first = true;
        while let Some(digits) = groups.next() {
            if digits.is_empty()
                || (first && groups.peek().is_some() && digits.len() > 3)
                || (!first && digits.len() != 3)
            {
                return None;
            }
            for d in digits.bytes() {
                if !d.is_ascii_digit() {
                    return None;
                }
                value = value.checked_mul(10)?.checked_add(i128::from(d - b'0'))?;
            }
            first = false;
        }
    }
    let mut part = 0i128;
    for d in fraction.bytes() {
        if !d.is_ascii_digit() {
            return None;
        }
        part = part * 10 + i128::from(d - b'0');
    }
    value = value
        .checked_mul(SCALE)?
        .checked_add(part * 10i128.pow(6 - fraction.len() as u32))?;
    if negative {
        value.checked_neg()
    } else {
        Some(value)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn fixture() -> Workspace {
        let sales = Sheet {
            name: "销售".into(),
            headers: vec!["品名".into(), "城市".into(), "金额".into()],
            rows: [
                ["XY-1", "上海", "¥1,234.50"],
                ["xy-2", "上海", "（0.2）"],
                ["xY-3", "北京", "0.1"],
                ["A-1", "上海", "无"],
                ["xy-4", "上海", ""],
                ["%_*", "北京", "-0.10"],
            ]
            .map(|r| r.map(str::to_owned).to_vec())
            .to_vec(),
        };
        let other = Sheet {
            name: "其他".into(),
            headers: vec!["类别".into()],
            rows: vec![vec!["xy".into()]],
        };
        Workspace::new(vec![sales, other])
    }

    #[test]
    fn exact_decimal_currency_and_rejections() {
        for (raw, expected) in [
            ("￥1，000.0100元", "1000.01"),
            ("−¥1,234,567.89", "-1234567.89"),
            (" ¥ -0.000001 ", "-0.000001"),
            ("−.2000", "-0.2"),
            ("（5.60）", "-5.6"),
            ("+12.0000000", "12"),
            ("(0.00)", "0"),
            ("9007199254740993.01", "9007199254740993.01"),
        ] {
            assert_eq!(decimal_text(parse_decimal(raw).unwrap()), expected);
        }
        for raw in [
            "",
            "1e3",
            "价格1",
            "1,2",
            "1,23,456",
            "1,,234",
            "1.00.00",
            "(1",
            "(-8)",
            "-+",
            "∞",
            "-",
            ".",
            ".0+0",
            "2.00000001",
            "1.1%",
            "12.9a",
            "1 2",
            "1.01，000",
            "¥¥1",
        ] {
            assert_eq!(parse_decimal(raw), None, "unexpected {raw}");
        }
        assert_eq!(parse_decimal(&"9".repeat(2000)), None);
        let max = decimal_text(i128::MAX);
        assert_eq!(parse_decimal(&max), Some(i128::MAX));
        assert_eq!(
            summarize(&[vec![max], vec!["1".into()]], &[0, 1], 0, None, None),
            Err("numeric_overflow")
        );
    }

    #[test]
    fn line_products_round_before_grouping_and_refresh_cached_stats() {
        let mut w = Workspace::new(vec![Sheet {
            name: "明细".into(),
            headers: ["部门", "单价", "数量"].map(str::to_owned).to_vec(),
            rows: [
                ["A", "￥1.005", "1"],
                ["A", "0.0025", "2"],
                ["B", ".25", "-4.02"],
                ["B", "0.004999", "1"],
                ["B", "0.004999", "-1"],
                ["B", "12", ""],
                ["B", " ", "2"],
                ["B", "12", "缺少"],
                ["B", "无", "2"],
            ]
            .map(|row| row.map(str::to_owned).to_vec())
            .to_vec(),
        }]);
        let mut query = json!({"op":"query", "sheet":0, "limit":1, "amount":1, "group":0 });
        let original = w.execute(query.clone()).unwrap();
        assert_eq!(original["summary"]["valid"], 7);
        query["multiplier"] = json!(2);
        let reply = w.execute(query.clone()).unwrap();
        assert_eq!(
            reply["summary"],
            json!({
                "sum":"0.01","min":"-1.01","max":"1.01","valid":5,"blank":2,"invalid":2,
                "groups":[{"name":"A","sum":"1.02","count":2},{"name":"B","sum":"-1.01","count":3}],
                "groupCount":2
            })
        );
        query["multiplier"] = Value::Null;
        assert_eq!(w.execute(query.clone()).unwrap(), original);
        query["multiplier"] = json!(2);
        query["q"] = json!("A");
        assert_eq!(w.execute(query).unwrap()["summary"]["sum"], "1.02");
        assert_eq!(line_amount(i128::MAX, 2), Err("numeric_overflow"));
    }

    #[test]
    fn stats_cover_filtered_set_not_just_page() {
        let mut w = fixture();
        let mut query = json!({"op":"query","sheet":0,"amount":2,"group":1,"offset":1,"limit":1});
        let result = w.execute(query.clone()).unwrap();
        assert_eq!(result["total"], 6);
        assert_eq!(
            result["rows"],
            json!([{"index":1,"values":["xy-2","上海","（0.2）"]}])
        );
        assert_eq!(
            result["summary"],
            json!({
                "sum":"1234.3","min":"-0.2","max":"1234.5","valid":4,"invalid":1,"blank":1,
                "groups":[{"name":"上海","sum":"1234.3","count":2},{"name":"北京","sum":"0","count":2}],
                "groupCount":2
            })
        );
        query["q"] = json!("上 xy");
        let result = w.execute(query.clone()).unwrap();
        assert_eq!(result["total"], 3);
        assert_eq!(result["summary"]["valid"], 2);
        assert_eq!(result["summary"]["blank"], 1);
        assert_eq!(result["summary"]["groupCount"], 1);
        query["amount"] = json!(1);
        let result = w.execute(query.clone()).unwrap();
        assert_eq!(result["summary"]["invalid"], 3);
        assert_eq!(result["summary"]["sum"], "0");
        assert!(result["summary"]["min"].is_null());
        query["amount"] = Value::Null;
        assert!(w.execute(query).unwrap()["summary"].is_null());
    }

    #[test]
    fn typed_prefix_backspace_scope_and_sheet_changes_keep_original_order() {
        let mut w = fixture();
        for (sheet, q, column, expected) in [
            (0, "x", None, vec![0, 1, 2, 4]),
            (0, "xy 上", None, vec![0, 1, 4]),
            (0, "  上海 XY-2 XY-2 ", None, vec![1]),
            (0, "XY-2 上", Some(0), vec![]),
            (0, "xy", Some(0), vec![0, 1, 2, 4]),
            (0, "xy", Some(1), vec![]),
            (0, "1上", None, vec![]),
            (0, "%_*", None, vec![5]),
            (1, "xy", None, vec![0]),
            (0, "", None, vec![0, 1, 2, 3, 4, 5]),
        ] {
            let reply = w
                .execute(json!({"op":"query","sheet":sheet,"column":column,"q":q,"limit":40}))
                .unwrap();
            let indices = reply["rows"]
                .as_array()
                .unwrap()
                .iter()
                .map(|r| r["index"].as_u64().unwrap())
                .collect::<Vec<_>>();
            assert_eq!(indices, expected, "{sheet}:{q}:{column:?}");
        }
    }

    #[test]
    fn export_filters_but_import_batches_do_not() {
        let mut w = fixture();
        assert_eq!(
            w.execute(json!({"op":"info"})).unwrap()["sheets"][0],
            json!({"name":"销售","headers":["品名","城市","金额"],"rows":6})
        );
        let out = w
            .execute(json!({"op":"export","sheet":0,"q":"京","offset":1,"limit":2000}))
            .unwrap();
        assert_eq!(out, json!({"offset":1,"rows":[["%_*","北京","-0.10"]]}));
        let out = w
            .execute(json!({"op":"batch","sheet":0,"offset":1,"limit":2}))
            .unwrap();
        assert_eq!(
            out,
            json!({"offset":1,"rows":[["xy-2","上海","（0.2）"],["xY-3","北京","0.1"]]})
        );
        assert_eq!(
            w.execute(json!({"op":"export","sheet":0,"q":"京","offset":2,"limit":2}))
                .unwrap()["rows"],
            json!([])
        );
    }

    #[test]
    fn high_cardinality_top_groups_are_stable() {
        let rows: Vec<_> = (0..100)
            .map(|i| vec![format!("G{i:02}"), format!("{}", i / 2)])
            .collect();
        let stats = summarize(&rows, &(0..100).collect::<Vec<_>>(), 1, None, Some(0)).unwrap();
        assert_eq!(stats["groupCount"], 100);
        assert_eq!(stats["groups"].as_array().unwrap().len(), 30);
        assert_eq!(stats["groups"][0]["name"], "G98");
        assert_eq!(stats["groups"][1]["name"], "G99");
        assert_eq!(stats["groups"][29]["name"], "G71");
    }

    #[test]
    fn query_and_json_bytes_are_bounded() {
        let mut w = fixture();
        for req in [
            json!({"op":"query","sheet":0,"column":3,"limit":1}),
            json!({"op":"query","sheet":0,"amount":-1,"limit":1}),
            json!({"op":"query","sheet":0,"multiplier":1,"limit":1}),
            json!({"op":"query","sheet":0,"amount":1,"multiplier":3,"limit":1}),
            json!({"op":"query","sheet":0,"group":4,"limit":1}),
            json!({"op":"query","sheet":1,"q":"\0","limit":1}),
            json!({"op":"query","sheet":1,"q":"上".repeat(161),"limit":1}),
            json!({"op":"query","sheet":0,"limit":101}),
            json!({"op":"info","foo":1}),
            json!({"op":"export","sheet":5,"limit":1}),
            json!({"op":"export","sheet":1,"offset":2,"limit":1}),
            json!({"op":"batch","sheet":1,"limit":0}),
            json!({"op":"batch","sheet":0,"limit":2001}),
            json!({"op":"batch","sheet":0,"q":"filter","limit":10}),
        ] {
            assert!(w.execute(req).is_err());
        }
        let cell = "\u{1}".repeat(2000);
        assert_eq!(bounded(vec![&cell; 1100]), Err("batch_too_large"));
    }

    #[test]
    fn unindexed_suffix_is_never_lost() {
        let mut w = fixture();
        w.execute(json!({"op":"query","sheet":0,"q":"上海","limit":40}))
            .unwrap();
        w.active
            .as_mut()
            .unwrap()
            .index
            .as_mut()
            .unwrap()
            .ends
            .truncate(2);
        let r = w
            .execute(json!({"op":"query","sheet":0,"q":"上海 xy","limit":40}))
            .unwrap();
        assert_eq!(r["total"], 3);
        assert_eq!(r["rows"][2]["index"], 4);
    }

    #[test]
    fn benchmark_100k() {
        use std::time::Instant;
        let rows = (0..100_000usize)
            .map(|i| {
                vec![
                    format!("SO-{i:06}"),
                    if i % 2 == 0 { "上海" } else { "宁波" }.to_owned(),
                    format!("企业{:04}", i % 1000),
                    format!("产品{}", i % 1500),
                    format!("{}.{:02}", i % 100, i % 100),
                ]
            })
            .collect();
        let mut w = Workspace::new(vec![Sheet {
            name: "基准".into(),
            headers: ["编号", "市", "客户", "产品", "销售额"]
                .map(str::to_owned)
                .to_vec(),
            rows,
        }]);
        let mut run = |q: &str, stats: bool, offset: usize| {
            let cmd = json!({"op":"query","sheet":0,"q":q,"amount":stats.then_some(4),"group":stats.then_some(2),"offset":offset,"limit":40});
            let start = Instant::now();
            let result = w.execute(cmd).unwrap();
            (start.elapsed().as_micros(), result)
        };
        let (cold, reply) = run("上海 so-", false, 0);
        assert_eq!(reply["total"], 50_000);
        let mut search = Vec::new();
        let mut aggregate = Vec::new();
        let mut page = Vec::new();
        for n in 0..11 {
            let (us, reply) = run(
                if n % 2 == 0 {
                    "宁波 so-"
                } else {
                    "上海 so-"
                },
                false,
                0,
            );
            assert_eq!(reply["total"], 50_000);
            search.push(us);
            let (us, reply) = run("", true, 0);
            assert_eq!(reply["summary"]["valid"], 100_000);
            assert_eq!(reply["summary"]["sum"], "4999500");
            assert_eq!(reply["summary"]["groupCount"], 1000);
            aggregate.push(us);
            page.push(run("", true, 40).0);
        }
        search.sort_unstable();
        aggregate.sort_unstable();
        page.sort_unstable();
        println!("100,000 rows x 5. Cold index + search = {cold} us. Medians across 11 runs: search {} us, sum + 1,000 groups {} us, cached page {} us.",search[5],aggregate[5],page[5]);
    }
}
