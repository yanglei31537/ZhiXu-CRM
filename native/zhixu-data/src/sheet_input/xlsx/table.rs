use super::super::{MAX_CELLS, MAX_COLUMNS, MAX_TEXT};
use super::{attr, styles, walk, Archive, Budget, Mark, ReadResult, Sheet, BAD, LARGE};
use quick_xml::{events::BytesStart, XmlVersion};

fn append(dest: &mut String, text: &str) -> ReadResult<()> {
    if dest.len() + text.len() > 8_000 {
        return Err("cell_too_long");
    }
    dest.push_str(text);
    Ok(())
}

pub(super) fn shared(zip: &mut Archive<'_>) -> ReadResult<Vec<String>> {
    let mut strings = Vec::new();
    let mut current = None;
    let (mut text, mut phonetic) = (false, false);
    let mut total = 0usize;
    walk(zip, "xl/sharedStrings.xml", |mark| {
        match mark {
            Mark::Start(el) => match el.local_name().into_inner() {
                "si" => {
                    if current.is_some() {
                        return Err(BAD);
                    }
                    if strings.len() >= MAX_CELLS {
                        return Err("too_many_cells");
                    }
                    current = Some(String::new());
                }
                "rPh" => phonetic = true,
                "t" if !phonetic => text = true,
                _ => {}
            },
            Mark::Text(t) if text => append(current.as_mut().ok_or(BAD)?, t)?,
            Mark::End("t") => text = false,
            Mark::End("rPh") => phonetic = false,
            Mark::End("si") => {
                let value = current.take().ok_or(BAD)?;
                total += value.len();
                if total > MAX_TEXT {
                    return Err(LARGE);
                }
                strings.push(value);
            }
            _ => {}
        }
        Ok(())
    })?;
    Ok(strings)
}

// Ignore advisory dimensions and enforce bounds on each *actual* cell.
fn column(reference: &str, row: usize) -> ReadResult<usize> {
    let mut value = 0;
    let mut offset = 0;
    for b in reference.bytes().take_while(u8::is_ascii_alphabetic) {
        value = value * 26 + usize::from(b.to_ascii_uppercase() - b'A' + 1);
        if value > MAX_COLUMNS {
            return Err("too_many_columns");
        }
        offset += 1;
    }
    if value == 0 || reference[offset..].parse::<usize>() != Ok(row) {
        return Err(BAD);
    }
    Ok(value - 1)
}

struct Cell {
    kind: String,
    style: styles::Style,
    value: String,
    written: bool,
}
impl Cell {
    fn start(
        el: &BytesStart<'_>,
        row_number: usize,
        row: &mut Vec<String>,
        styles: &[styles::Style],
    ) -> ReadResult<Self> {
        let mut kind = String::new();
        let mut pos = row.len();
        let mut style = styles.first().copied().unwrap_or_default();
        for a in el.attributes() {
            let a = a.map_err(|_| BAD)?;
            let val = a
                .normalized_value(XmlVersion::Implicit1_0)
                .map_err(|_| BAD)?;
            match a.key.into_inner() {
                "r" => pos = column(&val, row_number)?,
                "t" => kind = val.into_owned(),
                "s" => {
                    let i = val.parse::<usize>().map_err(|_| BAD)?;
                    style = styles.get(i).copied().ok_or(BAD)?;
                }
                _ => {}
            }
        }
        if pos < row.len() {
            return Err(BAD);
        }
        if pos >= MAX_COLUMNS {
            return Err("too_many_columns");
        }
        row.resize_with(pos, String::new);
        Ok(Self {
            kind,
            style,
            value: String::new(),
            written: false,
        })
    }

    fn finish(self, shared: &[String], epoch: bool) -> ReadResult<String> {
        if self.kind == "e" {
            return Err("cell_error");
        }
        if self.value.is_empty() {
            return Ok(String::new());
        }
        match self.kind.as_str() {
            "s" => {
                let i = self.value.parse::<usize>().map_err(|_| BAD)?;
                shared.get(i).cloned().ok_or(BAD)
            }
            "str" | "inlineStr" | "d" => Ok(self.value),
            "b" => match self.value.as_str() {
                "0" | "false" => Ok("false".into()),
                "1" | "true" => Ok("true".into()),
                _ => Err(BAD),
            },
            "" | "n" => styles::number(self.value, self.style, epoch),
            _ => Err("cell_error"),
        }
    }
}

pub(super) fn read(
    zip: &mut Archive<'_>,
    path: &str,
    sheet: &mut Sheet,
    budget: &mut Budget,
    strings: &[String],
    formats: &[styles::Style],
    epoch: bool,
) -> ReadResult<()> {
    let mut row: Option<Vec<String>> = None;
    let mut cell: Option<Cell> = None;
    let mut current = 0usize;
    let (mut in_data, mut saw_data, mut text, mut phonetic) = (false, false, false, false);
    walk(zip, path, |mark| {
        match mark {
            Mark::Start(el) => match el.local_name().into_inner() {
                "sheetData" => {
                    if saw_data {
                        return Err(BAD);
                    }
                    in_data = true;
                    saw_data = true;
                }
                "row" => {
                    if row.is_some() || !in_data {
                        return Err(BAD);
                    }
                    let index = match attr(el, "r")? {
                        Some(raw) => raw.parse::<usize>().map_err(|_| BAD)?,
                        None => current + 1,
                    };
                    if index <= current || index > 1_048_576 {
                        return Err(BAD);
                    }
                    current = index;
                    row = Some(Vec::with_capacity(sheet.headers.len()));
                }
                "c" => {
                    if cell.is_some() {
                        return Err(BAD);
                    }
                    cell = Some(Cell::start(el, current, row.as_mut().ok_or(BAD)?, formats)?);
                }
                "v" if cell.is_some() => {
                    let c = cell.as_mut().ok_or(BAD)?;
                    if c.written || c.kind == "inlineStr" {
                        return Err(BAD);
                    }
                    c.written = true;
                    text = true;
                }
                "rPh" => phonetic = true,
                "t" if !phonetic && cell.is_some() => {
                    if cell.as_ref().is_none_or(|c| c.kind != "inlineStr") {
                        return Err(BAD);
                    }
                    text = true;
                }
                _ => {}
            },
            Mark::Text(t) if text => append(&mut cell.as_mut().ok_or(BAD)?.value, t)?,
            Mark::End("t" | "v") => text = false,
            Mark::End("rPh") => phonetic = false,
            Mark::End("c") => {
                let value = cell.take().ok_or(BAD)?.finish(strings, epoch)?;
                row.as_mut().ok_or(BAD)?.push(value);
            }
            Mark::End("row") => {
                let values = row.take().ok_or(BAD)?;
                sheet.add(values, budget)?;
            }
            Mark::End("sheetData") => in_data = false,
            _ => {}
        }
        Ok(())
    })?;
    if !saw_data {
        return Err(BAD);
    }
    Ok(())
}
