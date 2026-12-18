//! Relevance is computed only over authorized, pre-filtered display labels.
//! SQL can also match hidden contact fields, so no candidate is discarded here.
use serde::Deserialize;
use serde_json::{json, Value};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Input {
    v: u8,
    terms: Vec<String>,
    rows: Vec<Row>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    kind: usize,
    fields: Vec<String>,
}

fn quality(field: &str, term: &str) -> u32 {
    if field == term {
        4
    } else if field.starts_with(term) {
        3
    } else if field.contains(term) {
        1
    } else {
        0
    }
}

fn score(row: &Row, terms: &[String], phrase: &str) -> u32 {
    let best = |term: &str| {
        row.fields
            .iter()
            .enumerate()
            .map(|(i, field)| quality(field, term) * if i < 2 { 4 } else { 1 })
            .max()
            .unwrap_or_default()
    };
    let phrase_bonus = row.fields[..2]
        .iter()
        .map(|field| quality(field, phrase))
        .max()
        .unwrap_or_default();
    phrase_bonus * 100 + terms.iter().map(|term| best(term)).sum::<u32>()
}

pub fn execute(input: &[u8]) -> Result<Value, &'static str> {
    if input.len() > 4 * 1024 * 1024 {
        return Err("search_too_large");
    }
    let Input { v, terms, rows } = serde_json::from_slice(input).map_err(|_| "invalid_search")?;
    if v != 1
        || !(1..=6).contains(&terms.len())
        || terms.iter().any(|s| s.is_empty() || s.len() > 512)
        || rows.len() > 30
        || rows
            .iter()
            .any(|r| r.kind >= 4 || !(2..=5).contains(&r.fields.len()))
    {
        return Err("invalid_search");
    }
    let phrase = terms.join(" ");
    let mut seen = [0; 4];
    let mut ranked = Vec::with_capacity(rows.len());
    for (i, row) in rows.iter().enumerate() {
        let rank = seen[row.kind];
        seen[row.kind] += 1;
        ranked.push((std::cmp::Reverse(score(row, &terms, &phrase)), rank, i));
    }
    ranked.sort_unstable();
    let order: Vec<_> = ranked.iter().map(|x| x.2).collect();
    Ok(json!({"v": 1, "order": order}))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn chinese_compound_match_prefers_direct_phrase() {
        let result = execute(
            json!({"v":1,"terms":["华东","采购"],"rows":[
                {"kind":3,"fields":["d-1","","华东","采购"]},
                {"kind":2,"fields":["采购二部","ab","华东"]},
                {"kind":1,"fields":["华东 采购","cd"]} ]})
            .to_string()
            .as_bytes(),
        )
        .unwrap();
        assert_eq!(result["order"], json!([2, 1, 0]));
    }

    #[test]
    fn malformed_or_excessive_requests_are_rejected() {
        for data in [
            json!({"v":1,"terms":["%"],"rows":[{"kind":4,"fields":["a","b"]}]}),
            json!({"v":1,"terms":[""],"rows":[]}),
            json!({"v":2,"terms":["abc"],"rows":[]}),
            json!({"v":1,"terms":["abc"],"rows":[{"kind":2,"fields":[]}]}),
        ] {
            assert!(execute(data.to_string().as_bytes()).is_err());
        }
    }
}
