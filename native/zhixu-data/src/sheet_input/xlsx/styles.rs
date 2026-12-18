use super::{attr, required, walk, Archive, Mark, ReadResult, BAD, LARGE};
use chrono::{Days, NaiveDate, NaiveTime};
use std::collections::HashMap;

#[derive(Default, Clone, Copy)]
pub(super) enum Style {
    #[default]
    Raw,
    Date,
    Time,
    ZeroPad(usize),
}

fn custom(code: &str) -> Style {
    if code.len() > 1 && code.len() <= 100 && code.bytes().all(|b| b == b'0') {
        return Style::ZeroPad(code.len());
    }
    let (mut quote, mut skip, mut bracket) = (false, false, false);
    let mut time = false;
    for ch in code.chars() {
        if skip {
            skip = false;
            continue;
        }
        if ch == '"' {
            quote = !quote;
            continue;
        }
        if quote {
            continue;
        }
        match ch.to_ascii_lowercase() {
            '\\' | '_' | '*' => skip = true,
            '[' => bracket = true,
            ']' => bracket = false,
            _ if bracket => {}
            ';' => break,
            'y' | 'd' => return Style::Date,
            'h' | 's' | ':' => time = true,
            _ => {}
        }
    }
    if time {
        Style::Time
    } else {
        Style::Raw
    }
}

pub(super) fn read(zip: &mut Archive<'_>) -> ReadResult<Vec<Style>> {
    let mut lookup = HashMap::new();
    let mut styles = Vec::new();
    let mut inside = false;
    walk(zip, "xl/styles.xml", |mark| {
        match mark {
            Mark::Start(el) => match el.local_name().into_inner() {
                "numFmt" => {
                    let id = required(el, "numFmtId")?.parse::<u32>().map_err(|_| BAD)?;
                    if lookup.len() >= 65_536 {
                        return Err(LARGE);
                    }
                    lookup.insert(id, custom(&required(el, "formatCode")?));
                }
                "cellXfs" => inside = true,
                "xf" if inside => {
                    if styles.len() >= 65_536 {
                        return Err(LARGE);
                    }
                    let id = attr(el, "numFmtId")?.unwrap_or_default();
                    let id = if id.is_empty() {
                        0
                    } else {
                        id.parse::<u32>().map_err(|_| BAD)?
                    };
                    let style = lookup.get(&id).copied().unwrap_or(match id {
                        14..=17 | 22 | 27..=31 | 34..=36 | 50..=58 => Style::Date,
                        18..=21 | 32 | 33 | 45..=47 => Style::Time,
                        _ => Style::Raw,
                    });
                    styles.push(style);
                }
                _ => {}
            },
            Mark::End("cellXfs") => inside = false,
            _ => {}
        }
        Ok(())
    })?;
    Ok(styles)
}

pub(super) fn number(raw: String, style: Style, epoch1904: bool) -> ReadResult<String> {
    const ERR: &str = "cell_error";
    let n = raw.parse::<f64>().map_err(|_| ERR)?;
    if !n.is_finite() {
        return Err(ERR);
    }
    match style {
        Style::Raw => return Ok(raw),
        Style::ZeroPad(width) => {
            if raw.bytes().all(|b| b.is_ascii_digit()) {
                return Ok(format!("{raw:0>width$}"));
            }
            return Ok(raw);
        }
        _ => {}
    }
    if !(0.0..3_000_000.0).contains(&n) {
        return Err(ERR);
    }
    let millis = (n * 86_400_000.0).round() as u64;
    let days = millis / 86_400_000;
    let time = NaiveTime::from_num_seconds_from_midnight_opt(
        ((millis / 1000) % 86400) as u32,
        ((millis % 1000) * 1_000_000) as u32,
    )
    .ok_or(ERR)?;
    if matches!(style, Style::Time) {
        if days > 0 {
            return Err(ERR);
        } // avoid discarding the day in multi-day durations
        return Ok(time.to_string());
    }
    // The 1900 date system reserves serial 60 for a nonexistent leap day.
    let epoch = match (epoch1904, days) {
        (true, _) => NaiveDate::from_ymd_opt(1904, 1, 1),
        (false, 60) => return Err(ERR),
        (false, 0..60) => NaiveDate::from_ymd_opt(1899, 12, 31),
        _ => NaiveDate::from_ymd_opt(1899, 12, 30),
    }
    .ok_or(ERR)?;
    let date = epoch.checked_add_days(Days::new(days)).ok_or(ERR)?;
    if time == NaiveTime::MIN {
        Ok(date.to_string())
    } else {
        Ok(format!("{date}T{time}"))
    }
}
