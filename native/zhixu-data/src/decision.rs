//! Independently project dated cents for up to three branches. No business identifiers.
use serde::Deserialize;
use serde_json::{json, Value};

const BAD: &str = "invalid_projection";
type Result<T> = std::result::Result<T, &'static str>;
#[derive(Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
struct Branch {
    opening: Option<String>,
    amount: String,
    deposit: String,
    due: usize,
    spend: String,
    delayed: usize,
    flows: Vec<Flow>,
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Flow {
    day: usize,
    inflow: String,
    outflow: String,
    customer: String,
}
// 28 digits * 92 buckets * 2 directions is well within i128.
fn cents(s: &str) -> Result<i128> {
    if s.is_empty() || s.len() > 28 || !s.bytes().all(|x| x.is_ascii_digit()) {
        return Err(BAD);
    }
    s.parse().map_err(|_| BAD)
}
fn branch(p: Branch) -> Result<Value> {
    if p.due > 270 || p.delayed > 90 || p.flows.len() > 92 {
        return Err(BAD);
    }
    let cash = p.opening.as_deref().map(cents).transpose()?;
    let total = cents(&p.amount)?;
    let advance = cents(&p.deposit)?;
    if advance > total {
        return Err(BAD);
    }
    let mut changes = [0i128; 91];
    let mut deferred = 0;
    let mut schedule = |d: usize, v: i128| {
        if let Some(bucket) = changes.get_mut(d) {
            *bucket += v;
        } else {
            deferred += v;
        }
    };
    schedule(0, advance - cents(&p.spend)?);
    schedule(p.due, total - advance);
    for f in p.flows {
        let incoming = cents(&f.inflow)?;
        let from_customer = cents(&f.customer)?;
        if f.day > 90 || from_customer > incoming {
            return Err(BAD);
        }
        schedule(f.day, incoming - from_customer - cents(&f.outflow)?);
        schedule(f.day + p.delayed, from_customer);
    }
    let initial = cash.unwrap_or(0);
    let mut balances = Vec::with_capacity(changes.len());
    let mut current = initial;
    for delta in changes {
        current += delta;
        balances.push(current);
    }
    let (day, &low) = balances
        .iter()
        .enumerate()
        .min_by_key(|(_, v)| **v)
        .ok_or(BAD)?;
    let due = p.due.min(balances.len());
    let deficit = |v: &[i128]| (-v.iter().copied().min().unwrap_or(0)).max(0);
    let before = deficit(&balances[..due]);
    let still = deficit(&balances[due..]).max(before - (total - advance));
    Ok(json!({
        "balance":balances.iter().map(ToString::to_string).collect::<Vec<String>>(),
        "need":(initial-low).max(0).to_string(),
        "gap":cash.map(|_|(-low).max(0).to_string()),
        "lowestDay":day,
        "firstGap":cash.and_then(|_|balances.iter().position(|b| *b<0)),
        "requiredDeposit":cash.filter(|_|still==0).map(|_|(advance+before).to_string()),
        "uncovered":cash.map(|_|still.to_string()),
        "outside":deferred.to_string(),
        "end":current.to_string()
    }))
}
pub fn execute(data: &[u8]) -> Result<Value> {
    let requests: Vec<Option<Branch>> = serde_json::from_slice(data).map_err(|_| BAD)?;
    if requests.len() != 3 {
        return Err(BAD);
    }
    let mut result = Vec::with_capacity(3);
    for item in requests {
        result.push(match item {
            Some(p) => branch(p)?,
            None => Value::Null,
        });
    }
    Ok(Value::Array(result))
}

#[cfg(test)]
mod tests {
    use super::*;
    fn example() -> Value {
        json!({"opening":"90","amount":"1000","deposit":"100","due":45,"spend":"0","delayed":10,
          "flows":[{"day":0,"inflow":"300","outflow":"300","customer":"300"},
            {"day":81,"inflow":"10","outflow":"0","customer":"10"}]})
    }
    fn run(p: Value) -> Result<Value> {
        let v = execute(json!([p, null, null]).to_string().as_bytes())?;
        Ok(v[0].clone())
    }
    #[test]
    fn deferral_and_prepaid_threshold() {
        let r = run(example()).unwrap();
        assert_eq!(r["gap"], "110");
        assert_eq!(r["requiredDeposit"], "210");
        assert_eq!(r["balance"][0], "-110");
        assert_eq!(r["outside"], "10");
        assert_eq!(r["end"], "1090");
    }
    #[test]
    fn no_invented_balance() {
        let mut p = example();
        p["opening"] = Value::Null;
        let r = run(p).unwrap();
        assert_eq!(r["need"], "200");
        assert!(r["firstGap"].is_null());
        assert!(r["requiredDeposit"].is_null());
    }
    #[test]
    fn collecting_earlier_does_not_cover_a_permanent_loss() {
        let mut p = example();
        p["spend"] = json!("2000");
        let r = run(p).unwrap();
        assert!(r["requiredDeposit"].is_null());
        assert_eq!(r["uncovered"], "1210");
    }
    #[test]
    fn invalid_amount_and_bucket_fail_closed() {
        for (key, v) in [
            ("deposit", json!("1001")),
            ("due", json!(271)),
            ("opening", json!("-1")),
            ("spend", json!("99999999999999999999999999999")),
        ] {
            let mut p = example();
            p[key] = v;
            assert!(run(p).is_err());
        }
        let mut p = example();
        p["flows"][0]["customer"] = json!("301");
        assert!(run(p).is_err());
        assert!(execute(b"[]").is_err());
    }
}
