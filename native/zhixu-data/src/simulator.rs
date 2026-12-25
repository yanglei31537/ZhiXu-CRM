//! One numeric-only simulation request. No identifiers, customer data or persistence.
//! Prices/quantities and rates are millionths. Cash is cents and margins are bps.
use serde::Deserialize;
use serde_json::{json, Value};

const UNIT: i128 = 1_000_000;
const CENT: i128 = 10_000_000_000;
const INVALID: &str = "invalid_request";
type Result<T> = std::result::Result<T, &'static str>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Day {
    day: usize,
    incoming: String,
    outgoing: String,
    selected: String,
}

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "lowercase", deny_unknown_fields)]
enum Scenario {
    Cash {
        v: u8,
        days: Vec<Day>,
        cash: Option<String>,
    },
    Cost {
        v: u8,
        qty: String,
        sale: String,
        vat: String,
        cost: String,
        exposed: String,
        shock: String,
    },
    Order {
        v: u8,
        qty: String,
        sale: String,
        vat: String,
        available: String,
        #[serde(rename = "stockCost")]
        stock_cost: String,
        buy: String,
        #[serde(rename = "buyVat")]
        buy_vat: String,
        cash: Option<String>,
    },
}

// Bounded before multiplication: prices and quantities < 10^18, stressed price
// < 2*10^18. Cash sums are <= 91 * 10^28. All intermediates fit i128.
fn digits(input: &str, width: usize) -> Result<i128> {
    if input.is_empty() || input.len() > width || !input.bytes().all(|b| b.is_ascii_digit()) {
        return Err(INVALID);
    }
    input.parse().map_err(|_| INVALID)
}
fn amount(input: &str) -> Result<i128> {
    digits(input, 28)
}
fn value(input: &str) -> Result<i128> {
    digits(input, 18)
}
fn fraction(input: &str) -> Result<i128> {
    let n = digits(input, 7)?;
    if n > UNIT {
        return Err(INVALID);
    }
    Ok(n)
}
fn round(n: i128, d: i128) -> i128 {
    n.signum() * ((n.abs() + d / 2) / d)
}
fn money(qty: i128, price: i128) -> i128 {
    round(qty * price, CENT)
}
fn sales(qty: &str, sale: &str, vat: &str) -> Result<(i128, i128, i128)> {
    let qty = value(qty)?;
    if qty == 0 {
        return Err(INVALID);
    }
    let gross = money(qty, value(sale)?);
    Ok((qty, gross, round(gross * UNIT, UNIT + fraction(vat)?)))
}
fn margin(net: i128, cost: i128) -> Value {
    let rate = (net > 0).then(|| round((net - cost) * 10_000, net).to_string());
    json!({"cost": cost.to_string(), "profit": (net - cost).to_string(), "rate":rate})
}

fn cash_flow(days: Vec<Day>, cash: Option<i128>) -> Result<Value> {
    if days.len() > 91 {
        return Err(INVALID);
    }
    let mut base = [0_i128; 91];
    let mut delayed = [0_i128; 91];
    let mut seen = [false; 91];
    for d in days {
        if d.day > 90 || seen[d.day] {
            return Err(INVALID);
        }
        seen[d.day] = true;
        let incoming = amount(&d.incoming)?;
        let selected = amount(&d.selected)?;
        if selected > incoming {
            return Err(INVALID);
        }
        base[d.day] = incoming - amount(&d.outgoing)? - selected;
        delayed[d.day] = selected;
    }
    let rows = [0, 30, 60, 90].map(|delay| {
        let (mut net, mut reserve) = (0, 0);
        let (mut peak, mut first_gap) = (None, None);
        let mut checkpoints = Vec::with_capacity(3);
        for (day, movement) in base.iter().enumerate() {
            net += movement;
            if day >= delay {
                net += delayed[day - delay];
            }
            if -net > reserve {
                reserve = -net;
                peak = Some(day);
            }
            if first_gap.is_none() && cash.is_some_and(|c| c + net < 0) {
                first_gap = Some(day);
            }
            if matches!(day, 30 | 60 | 90) {
                checkpoints.push((cash.unwrap_or(0) + net).to_string());
            }
        }
        json!({"delay":delay,"reserve":reserve.to_string(),"peakDay":peak,"firstGap":first_gap,
            "gap":cash.map(|c| (reserve - c).max(0).to_string()),"checkpoints":checkpoints})
    });
    Ok(json!({"kind":"cash","rows":rows}))
}

pub fn execute(data: &[u8]) -> Result<Value> {
    let input: Scenario = serde_json::from_slice(data).map_err(|_| INVALID)?;
    match input {
        Scenario::Cash { v: 1, days, cash } => {
            cash_flow(days, cash.as_deref().map(amount).transpose()?)
        }
        Scenario::Cost {
            v: 1,
            qty,
            sale,
            vat,
            cost,
            exposed,
            shock,
        } => {
            let (qty, gross, net) = sales(&qty, &sale, &vat)?;
            let (cost, exposed) = (value(&cost)?, value(&exposed)?);
            if exposed > cost {
                return Err(INVALID);
            }
            let shock = match shock.strip_prefix('-') {
                Some(n) => -fraction(n)?,
                None => fraction(&shock)?,
            };
            let next = round(cost * UNIT + exposed * shock, UNIT);
            Ok(
                json!({"kind":"cost","gross":gross.to_string(),"net":net.to_string(),
                "before":margin(net,money(qty,cost)),"after":margin(net,money(qty,next)),"next":next.to_string()}),
            )
        }
        Scenario::Order {
            v: 1,
            qty,
            sale,
            vat,
            available,
            stock_cost,
            buy,
            buy_vat,
            cash,
        } => {
            let (qty, gross, net) = sales(&qty, &sale, &vat)?;
            let available = value(&available)?;
            let missing = (qty - available).max(0);
            let inventory = money(qty - missing, value(&stock_cost)?);
            let purchase = money(missing, value(&buy)?);
            let payment = purchase + round(purchase * fraction(&buy_vat)?, UNIT);
            let cash = cash.as_deref().map(amount).transpose()?;
            let mut order = json!({"kind":"order","gross":gross.to_string(),"net":net.to_string(),
                "used":(qty-missing).to_string(),"remaining":(available-qty).max(0).to_string(),
                "missing":missing.to_string(),"inventory":inventory.to_string(),"purchase":purchase.to_string(),
                "payment":payment.to_string(),"gap":cash.map(|c| (payment-c).max(0).to_string())});
            order.as_object_mut().ok_or(INVALID)?.extend(
                margin(net, inventory + purchase)
                    .as_object()
                    .ok_or(INVALID)?
                    .clone(),
            );
            Ok(order)
        }
        _ => Err("unsupported_version"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rejects_bad_bounds_or_names() {
        for bad in [
            r#"{"v":1,"kind":"cash","days":[{"day":91,"incoming":"0","outgoing":"1","selected":"0"}]}"#,
            r#"{"v":1,"kind":"cash","days":[],"customer":"x"}"#,
            r#"{"v":1,"kind":"cost","qty":"1000000000000000000","sale":"1","cost":"0","exposed":"0","shock":"0","vat":"0"}"#,
            r#"{"v":1,"kind":"cost","qty":"1","sale":"1","cost":"2","exposed":"3","shock":"0","vat":"0"}"#,
            r#"{"v":2,"kind":"cash","days":[]}"#,
        ] {
            assert!(execute(bad.as_bytes()).is_err());
        }
    }
    #[test]
    fn delayed_receipt_outside_horizon_stays_out() {
        let result = execute(br#"{"v":1,"kind":"cash","cash":"20","days":[{"day":1,"incoming":"100","outgoing":"50","selected":"100"}]}"#).unwrap();
        assert_eq!(result["rows"][3]["gap"], "30");
        assert_eq!(result["rows"][3]["checkpoints"][2], "-30");
        assert_eq!(result["rows"][0]["gap"], "0");
    }
}
