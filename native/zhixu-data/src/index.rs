use crate::protocol::Row;
use std::collections::HashMap;

const SOURCE: u8 = 1;
const CODE: u8 = 2;
const TAX: u8 = 4;

// Three independent key spaces. Structural keys keep slashes, control characters
// and all Unicode data distinct without introducing a delimiter convention.
type Key<'a> = (&'a str, &'a str, &'a str);

/// Input rows are active and have unique database ids. Output positions retain
/// their original order so the native process never needs a database id.
pub fn evaluate<'a>(rows: &'a [Row]) -> Vec<(u8, Vec<i32>)> {
    let mut source = HashMap::with_capacity(rows.len());
    let mut code = HashMap::with_capacity(rows.len());
    let mut tax = HashMap::new();
    let mut hits: HashMap<Key<'_>, i32> = HashMap::with_capacity(rows.len() * 2);
    let mut flags = vec![0u8; rows.len()];

    for (i, Row(entity, external, target, customer, number, _)) in rows.iter().enumerate() {
        let mut mark = |first: &usize, bit: u8| {
            if *first != i {
                flags[*first] |= bit;
                flags[i] |= bit;
            }
        };
        mark(source.entry((entity, external)).or_insert(i), SOURCE);
        let scope = if entity == "customer_org_unit" {
            customer.as_str()
        } else {
            ""
        };
        mark(code.entry((entity, target, scope)).or_insert(i), CODE);
        if !number.is_empty() {
            mark(tax.entry((entity, number)).or_insert(i), TAX);
        }

        // Index both scoped and unscoped lookups. A row matching on both codes
        // must still count only once. Keep the first hit even after ambiguity.
        let mut register = |key: Key<'a>| {
            hits.entry(key)
                .and_modify(|first| *first = -first.abs())
                .or_insert((i + 1) as i32);
        };
        register((entity, external, ""));
        if target != external {
            register((entity, target, ""));
        }
        if !customer.is_empty() {
            register((entity, external, customer));
            if target != external {
                register((entity, target, customer));
            }
        }
    }

    rows.iter()
        .zip(flags)
        .map(|(Row(_, _, _, _, _, deps), flags)| {
            let matches = deps
                .0
                .iter()
                .map(|(entity, key, scope)| {
                    hits.get(&(entity.as_str(), key.as_str(), scope.as_str()))
                        .copied()
                        .unwrap_or(0)
                })
                .collect();
            (flags, matches)
        })
        .collect()
}
