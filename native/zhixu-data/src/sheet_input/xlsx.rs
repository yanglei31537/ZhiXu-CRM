//! XLSX only. Read bounded ZIP members directly and ignore dimension hints.
//! Never allocate a dense range based on the last cell or the XLSX counts.
mod styles;
mod table;
use super::{Budget, ReadResult, Sheet, MAX_SHEETS};
use quick_xml::{
    events::{BytesStart, Event},
    Reader, XmlVersion,
};
use std::{
    collections::{HashMap, HashSet},
    io::{BufReader, Cursor, Read},
};
use zip::ZipArchive;

const BAD: &str = "invalid_xlsx";
const UNSAFE: &str = "unsafe_workbook";
const LARGE: &str = "expanded_too_large";
const MAX_ARCHIVE: u64 = 160 * 1024 * 1024;
type Archive<'a> = ZipArchive<Cursor<&'a [u8]>>;

enum Mark<'a> {
    Start(&'a BytesStart<'a>),
    Text(&'a str),
    End(&'a str),
}

fn attr(el: &BytesStart<'_>, name: &str) -> ReadResult<Option<String>> {
    for a in el.attributes() {
        let a = a.map_err(|_| BAD)?;
        if a.key.into_inner() == name {
            return a
                .normalized_value(XmlVersion::Implicit1_0)
                .map(|s| Some(s.into_owned()))
                .map_err(|_| BAD);
        }
    }
    Ok(None)
}

fn required(el: &BytesStart<'_>, name: &str) -> ReadResult<String> {
    attr(el, name)?.filter(|s| !s.is_empty()).ok_or(BAD)
}

fn walk(
    zip: &mut Archive<'_>,
    path: &str,
    mut visit: impl FnMut(Mark<'_>) -> ReadResult<()>,
) -> ReadResult<()> {
    let member = zip.by_name(path).map_err(|_| BAD)?;
    let size = member.size();
    let input = BufReader::new(member.take(size + 1));
    let mut reader = Reader::from_reader(input.take(0));
    reader.config_mut().expand_empty_elements = true;
    let mut buf = Vec::with_capacity(1024);
    let (mut depth, mut root) = (0, false);
    loop {
        buf.clear();
        // Per-event ceiling also bounds a single huge tag, comment or unclosed CDATA.
        reader.get_mut().set_limit(1024 * 1024);
        let item = reader.read_event_into(&mut buf).map_err(|_| BAD)?;
        if reader.get_ref().limit() == 0 {
            return Err(LARGE);
        }
        match item {
            Event::Start(ref el) => {
                if depth == 0 && root {
                    return Err(BAD);
                }
                root = true;
                depth += 1;
                if depth > 64 || el.len() > 64 * 1024 || el.name().into_inner().len() > 256 {
                    return Err(LARGE);
                }
                if el.len() > 256 && el.attributes().nth(64).is_some() {
                    return Err(LARGE);
                }
                match el.local_name().into_inner() {
                    "f" | "formula" | "calculatedColumnFormula" | "totalsRowFormula" => {
                        return Err("formula_not_allowed")
                    }
                    "externalReferences" | "externalLink" | "oleObject" | "ddeLink" => {
                        return Err(UNSAFE)
                    }
                    _ => visit(Mark::Start(el))?,
                }
            }
            Event::End(ref el) => {
                if depth == 0 {
                    return Err(BAD);
                }
                depth -= 1;
                visit(Mark::End(el.local_name().into_inner()))?;
            }
            Event::Text(ref t) => {
                if depth == 0 && !t.trim().is_empty() {
                    return Err(BAD);
                }
                visit(Mark::Text(t))?;
            }
            Event::CData(ref t) => visit(Mark::Text(t))?,
            Event::GeneralRef(ref r) => {
                if let Some(c) = r.resolve_char_ref().map_err(|_| BAD)? {
                    visit(Mark::Text(c.encode_utf8(&mut [0; 4])))?;
                } else {
                    visit(Mark::Text(
                        quick_xml::escape::resolve_xml_entity(r).ok_or(BAD)?,
                    ))?;
                }
            }
            Event::DocType(_) | Event::PI(_) => return Err(UNSAFE),
            Event::Eof => break,
            _ => {}
        }
    }
    if !root || depth != 0 || reader.get_ref().get_ref().get_ref().limit() != 1 {
        return Err(BAD);
    }
    Ok(())
}

fn inspect(zip: &mut Archive<'_>) -> ReadResult<HashSet<String>> {
    if zip.len() > 1024 {
        return Err(LARGE);
    }
    if zip.offset() != 0
        || zip.metadata().has_duplicate_names()
        || zip.has_overlapping_entries().map_err(|_| BAD)?
    {
        return Err(UNSAFE);
    }
    let mut names = HashSet::new();
    let mut normalized = HashSet::new();
    let mut remaining = MAX_ARCHIVE;
    for i in 0..zip.len() {
        let file = zip.by_index_raw(i).map_err(|_| BAD)?;
        let name = file.name().map_err(|_| BAD)?.into_owned();
        let key = name.to_ascii_lowercase();
        if name.len() > 512
            || name.contains(['\\', ':', '\0'])
            || name.starts_with('/')
            || name.split('/').any(|p| matches!(p, ".." | "."))
            || file.is_symlink()
            || file.encrypted()
            || !normalized.insert(key.clone())
            || key.contains("vbaproject")
            || key.contains("externallinks/")
            || key.contains("macrosheets/")
            || key.contains("activex/")
            || key.contains("embeddings/")
            || key.ends_with(".bin")
            || key.ends_with("/connections.xml")
        {
            return Err(UNSAFE);
        }
        remaining = remaining.checked_sub(file.size()).ok_or(LARGE)?;
        if (key.ends_with(".rels") || key == "[content_types].xml" || key == "xl/workbook.xml")
            && file.size() > 5 * 1024 * 1024
        {
            return Err(LARGE);
        }
        names.insert(name);
    }
    Ok(names)
}

fn links(zip: &mut Archive<'_>, names: &HashSet<String>) -> ReadResult<HashMap<String, String>> {
    let mut worksheets = HashMap::new();
    walk(zip, "[Content_Types].xml", |mark| {
        if let Mark::Start(el) = mark {
            if let Some(t) = attr(el, "ContentType")? {
                let t = t.to_ascii_lowercase();
                if ["macro", "vba", "activex", "externallink", "oleobject"]
                    .iter()
                    .any(|s| t.contains(s))
                {
                    return Err(UNSAFE);
                }
            }
        }
        Ok(())
    })?;
    for path in names
        .iter()
        .filter(|s| s.to_ascii_lowercase().ends_with(".rels"))
    {
        walk(zip, path, |mark| {
            let Mark::Start(el) = mark else { return Ok(()) };
            if el.local_name().into_inner() != "Relationship" {
                return Ok(());
            }
            let target = required(el, "Target")?;
            let kind = required(el, "Type")?;
            if attr(el, "TargetMode")?.is_some_and(|m| !m.eq_ignore_ascii_case("Internal"))
                || target.contains([':', '\\'])
                || target.starts_with("//")
                || kind.ends_with("/externalLink")
            {
                return Err(UNSAFE);
            }
            if path == "xl/_rels/workbook.xml.rels" && kind.ends_with("/worksheet") {
                let id = required(el, "Id")?;
                let file = if let Some(abs) = target.strip_prefix('/') {
                    abs.to_owned()
                } else {
                    format!("xl/{}", target.trim_start_matches("./"))
                };
                if !file.starts_with("xl/worksheets/")
                    || !file.ends_with(".xml")
                    || !names.contains(&file)
                    || worksheets.insert(id, file).is_some()
                {
                    return Err(BAD);
                }
                if worksheets.len() > MAX_SHEETS {
                    return Err("too_many_sheets");
                }
            }
            Ok(())
        })?;
    }
    Ok(worksheets)
}

pub(super) fn read(input: &[u8], budget: &mut Budget) -> ReadResult<Vec<Sheet>> {
    if !input.starts_with(b"PK\x03\x04") {
        return Err(BAD);
    }
    let mut zip = ZipArchive::new(Cursor::new(input)).map_err(|_| BAD)?;
    let names = inspect(&mut zip)?;
    let mut links = links(&mut zip, &names)?;
    let mut order = Vec::new();
    let mut date1904 = false;
    let mut unique_names = HashSet::new();
    let mut unique_paths = HashSet::new();
    walk(&mut zip, "xl/workbook.xml", |mark| {
        let Mark::Start(el) = mark else { return Ok(()) };
        match el.local_name().into_inner() {
            "workbookPr" => {
                date1904 = matches!(attr(el, "date1904")?.as_deref(), Some("1" | "true"))
            }
            "sheet" => {
                if order.len() >= MAX_SHEETS {
                    return Err("too_many_sheets");
                }
                let name = required(el, "name")?;
                let path = links.remove(&required(el, "r:id")?).ok_or(BAD)?;
                if name.trim().is_empty()
                    || name.len() > 255
                    || !unique_names.insert(name.trim().to_lowercase())
                    || !unique_paths.insert(path.clone())
                {
                    return Err(BAD);
                }
                order.push((name, path));
            }
            _ => {}
        }
        Ok(())
    })?;
    if order.is_empty() || !links.is_empty() {
        return Err(BAD);
    }
    let strings = if names.contains("xl/sharedStrings.xml") {
        table::shared(&mut zip)?
    } else {
        Vec::new()
    };
    let styles = if names.contains("xl/styles.xml") {
        styles::read(&mut zip)?
    } else {
        Vec::new()
    };
    let mut sheets = Vec::new();
    for (name, path) in order {
        let mut sheet = Sheet {
            name,
            ..Sheet::default()
        };
        table::read(
            &mut zip, &path, &mut sheet, budget, &strings, &styles, date1904,
        )?;
        if !sheet.rows.is_empty() {
            sheets.push(sheet);
        }
    }
    Ok(sheets)
}
