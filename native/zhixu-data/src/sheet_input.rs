//! Bounded tabular input. Never evaluate spreadsheet code or resolve links.
mod xlsx;

use std::collections::HashSet;

type ReadResult<T> = Result<T, &'static str>;
const MAX_ROWS: usize = 100_000;
const MAX_COLUMNS: usize = 100;
const MAX_CELLS: usize = 2_000_000;
const MAX_TEXT: usize = 64 * 1024 * 1024;
const MAX_SHEETS: usize = 20;

#[derive(Debug, Default)]
pub struct Sheet {
    pub name: String,
    pub headers: Vec<String>,
    pub rows: Vec<Vec<String>>,
}

#[derive(Default)]
struct Budget {
    cells: usize,
    bytes: usize,
    rows: usize,
}

fn check_text(s: &str) -> ReadResult<()> {
    if s.len() > 8_000 || s.encode_utf16().count() > 2_000 {
        return Err("cell_too_long");
    }
    if s.contains('\0') {
        return Err("cell_error");
    }
    // Do not turn untrusted text into a formula when a slice is opened in Excel.
    let value = s.trim_start();
    if value.starts_with(['=', '@'])
        || (value.starts_with(['+', '-']) && value.contains(['(', '!', '|', '=']))
    {
        return Err("formula_not_allowed");
    }
    Ok(())
}

impl Sheet {
    fn add(&mut self, mut row: Vec<String>, budget: &mut Budget) -> ReadResult<()> {
        if row.len() > MAX_COLUMNS {
            return Err("too_many_columns");
        }
        for cell in &row {
            check_text(cell)?;
            budget.bytes += cell.len();
            if budget.bytes > MAX_TEXT {
                return Err("expanded_too_large");
            }
        }
        // Repeated shared whitespace strings count against the expansion
        // budget even though their rows will not be shown in the preview.
        if row.iter().all(|cell| cell.trim().is_empty()) {
            return Ok(());
        }
        if self.headers.is_empty() {
            let mut seen = HashSet::new();
            for cell in &mut row {
                *cell = cell.trim().to_owned();
                let key = cell.to_lowercase();
                if key.is_empty()
                    || matches!(key.as_str(), "__proto__" | "constructor" | "prototype")
                    || !seen.insert(key)
                {
                    return Err("invalid_headers");
                }
            }
            self.headers = row;
        } else {
            if row.len() > self.headers.len() {
                return Err("invalid_headers");
            }
            budget.rows += 1;
            budget.cells += self.headers.len();
            if budget.rows > MAX_ROWS {
                return Err("too_many_rows");
            }
            if budget.cells > MAX_CELLS {
                return Err("too_many_cells");
            }
            row.resize_with(self.headers.len(), String::new);
            self.rows.push(row);
        }
        Ok(())
    }
}

pub fn parse(format: &str, input: &[u8]) -> ReadResult<Vec<Sheet>> {
    if input.is_empty() {
        return Err("empty_file");
    }
    if input.len() > 32 * 1024 * 1024 {
        return Err("file_too_large");
    }
    let mut budget = Budget::default();
    let sheets = match format {
        "xlsx" => xlsx::read(input, &mut budget)?,
        "csv" => vec![read_csv(input, &mut budget)?],
        _ => return Err("unsupported_format"),
    };
    if budget.rows == 0 {
        return Err("empty_file");
    }
    Ok(sheets)
}

// The csv crate accepts malformed quoting and arbitrarily wide records. Check
// syntax and bound field/record allocations before handing anything to it.
fn csv_dialect(bytes: &[u8]) -> ReadResult<u8> {
    let mut quoted = false;
    let mut counts = [0usize; 3];
    let delimiters = [b',', b';', b'\t'];
    for &b in bytes {
        if b == b'"' {
            quoted = !quoted;
        } else if !quoted {
            if matches!(b, b'\n' | b'\r') {
                if counts.iter().any(|&v| v > 0) {
                    break;
                }
            } else if let Some(i) = delimiters.iter().position(|&v| v == b) {
                counts[i] += 1;
            }
        }
    }
    let mut best = 0;
    for i in 1..3 {
        if counts[i] > counts[best] {
            best = i;
        }
    }
    let delimiter = delimiters[best];
    let (mut open, mut closed, mut field, mut columns) = (false, false, 0usize, 1usize);
    for &b in bytes {
        if open {
            if b == b'"' {
                open = false;
                closed = true;
            }
        } else if b == b'"' && (field == 0 || closed) {
            open = true;
            closed = false;
        } else if b == delimiter || matches!(b, b'\r' | b'\n') {
            field = 0;
            closed = false;
            columns = if b == delimiter { columns + 1 } else { 1 };
            if columns > MAX_COLUMNS {
                return Err("too_many_columns");
            }
            continue;
        } else if closed || b == b'"' {
            return Err("invalid_csv");
        }
        field += 1;
        if field > 8_002 {
            return Err("cell_too_long");
        }
    }
    if open {
        return Err("invalid_csv");
    }
    Ok(delimiter)
}

fn read_csv(input: &[u8], budget: &mut Budget) -> ReadResult<Sheet> {
    let bytes = input.strip_prefix(b"\xef\xbb\xbf").unwrap_or(input);
    let mut reader = csv::ReaderBuilder::new()
        .has_headers(false)
        .delimiter(csv_dialect(bytes)?)
        .flexible(true)
        .from_reader(bytes);
    let mut sheet = Sheet {
        name: "CSV".into(),
        ..Sheet::default()
    };
    let mut row = csv::StringRecord::new();
    while reader.read_record(&mut row).map_err(|_| "invalid_csv")? {
        sheet.add(row.iter().map(String::from).collect(), budget)?;
    }
    Ok(sheet)
}

#[cfg(test)]
mod tests;
