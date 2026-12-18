use super::*;
use std::io::{Cursor, Write};
use zip::{write::SimpleFileOptions, ZipWriter};

fn book(rows: &str, extra: &str) -> Vec<u8> {
    let mut zip = ZipWriter::new(Cursor::new(Vec::new()));
    let xml = format!(
        r#"<worksheet><dimension ref="A1:XFD1048576"/><sheetData>
    <row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>日期</t></is></c><c r="C1" t="s"><v>1</v></c></row>{rows}</sheetData></worksheet>"#
    );
    for (name, data) in [
        (
            "[Content_Types].xml",
            r#"<Types><Override ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/></Types>"#,
        ),
        (
            "xl/workbook.xml",
            r#"<workbook><workbookPr date1904="0"/><sheets><sheet name="深圳&amp;杭州" r:id="rId1"/></sheets></workbook>"#,
        ),
        (
            "xl/_rels/workbook.xml.rels",
            r#"<Relationships><Relationship Id="rId1" Target="worksheets/sheet1.xml" Type="office/worksheet"/></Relationships>"#,
        ),
        (
            "xl/sharedStrings.xml",
            r#"<sst uniqueCount="4294967295"><si><r><t>编</t></r><r><t>号</t></r></si><si><t>合计</t></si></sst>"#,
        ),
        (
            "xl/styles.xml",
            r#"<styleSheet><numFmts><numFmt numFmtId="164" formatCode="yyyy-mm-dd"/><numFmt numFmtId="165" formatCode="0000"/></numFmts><cellXfs><xf/><xf numFmtId="164"/><xf numFmtId="165"/></cellXfs></styleSheet>"#,
        ),
        ("xl/worksheets/sheet1.xml", xml.as_str()),
        ("xl/worksheets/_rels/sheet1.xml.rels", extra),
    ] {
        if !data.is_empty() {
            zip.start_file(name, SimpleFileOptions::default()).unwrap();
            zip.write_all(data.as_bytes()).unwrap();
        }
    }
    zip.finish().unwrap().into_inner()
}

#[test]
fn csv_preserves_bom_quoted_newlines_leading_zeros_and_missing_fields() {
    let data = "\u{feff}客户,金额,备注\r\n\"大海,\"\"商贸\"\"\",-2.00,\"一\n二\"\r\n001,30\r\n";
    let sheets = parse("csv", data.as_bytes()).unwrap();
    assert_eq!(sheets[0].headers, ["客户", "金额", "备注"]);
    assert_eq!(sheets[0].rows[0], ["大海,\"商贸\"", "-2.00", "一\n二"]);
    assert_eq!(sheets[0].rows[1], ["001", "30", ""]);
    assert_eq!(parse("csv", b"a;b\n4;5").unwrap()[0].rows[0], ["4", "5"]);
    assert_eq!(parse("csv", b"a\tb\n4\t5").unwrap()[0].rows[0], ["4", "5"]);
}

#[test]
fn csv_rejects_ambiguous_or_unsafe_input() {
    for (data, reason) in [
        ("a,A\n1,2", "invalid_headers"),
        ("a,\n1,2", "invalid_headers"),
        ("a\n1,2", "invalid_headers"),
        ("__proto__\n1", "invalid_headers"),
        ("a\n\"open", "invalid_csv"),
        ("a\n\"foo\"bad", "invalid_csv"),
        ("a\n =WEBSERVICE()", "formula_not_allowed"),
        ("a\n\n", "empty_file"),
    ] {
        assert_eq!(parse("csv", data.as_bytes()).unwrap_err(), reason);
    }
    assert_eq!(parse("csv", b"a\n\xff").unwrap_err(), "invalid_csv");
    assert_eq!(
        parse("csv", format!("a\n{}", "甲".repeat(2001)).as_bytes()).unwrap_err(),
        "cell_too_long"
    );
    assert_eq!(
        parse("csv", format!("a\n{}", ",".repeat(100)).as_bytes()).unwrap_err(),
        "too_many_columns"
    );
}

#[test]
fn csv_100k_limit_is_inclusive() {
    let mut text = format!("a,b\n{}", "1,2\n".repeat(MAX_ROWS));
    assert_eq!(
        parse("csv", text.as_bytes()).unwrap()[0].rows.len(),
        MAX_ROWS
    );
    text.push_str("3,4\n");
    assert_eq!(parse("csv", text.as_bytes()).unwrap_err(), "too_many_rows");
}

#[test]
fn xlsx_bounds_sparse_data_reads_rich_text_dates_and_codes() {
    let bytes = book(
        r#"<row r="2"><c r="A2" s="2"><v>8</v></c><c r="B2" s="1"><v>45292</v></c><c r="C2"><v>12.30</v></c></row>
      <row r="1048576"><c r="A1048576" t="inlineStr"><is><t>汉&amp;&#23383;</t></is></c><c r="C1048576" t="b"><v>0</v></c></row>"#,
        "",
    );
    let mut sheets = parse("xlsx", &bytes).unwrap();
    let sheet = sheets.remove(0);
    assert_eq!(sheet.name, "深圳&杭州");
    assert_eq!(sheet.headers, ["编号", "日期", "合计"]);
    assert_eq!(sheet.rows.len(), 2);
    assert_eq!(sheet.rows[0], ["0008", "2024-01-01", "12.30"]);
    assert_eq!(sheet.rows[1], ["汉&字", "", "false"]);
}

#[test]
fn xlsx_rejects_formula_external_target_and_out_of_range_data() {
    for (cell, reason) in [
        (r#"<c r="A2"><f>4+4</f><v>8</v></c>"#, "formula_not_allowed"),
        (r#"<c r="XFD2"><v>9</v></c>"#, "too_many_columns"),
        (r#"<c r="D2"><v>9</v></c>"#, "invalid_headers"),
        (r#"<c r="A2" t="s"><v>200</v></c>"#, "invalid_xlsx"),
        (r#"<c r="A2" s="1"><v>60</v></c>"#, "cell_error"),
        (r#"<c r="A2" t="e"><v>#N/A</v></c>"#, "cell_error"),
    ] {
        let bytes = book(&format!(r#"<row r="2">{cell}</row>"#), "");
        assert_eq!(parse("xlsx", &bytes).unwrap_err(), reason);
    }
    let refs = r#"<Relationships><Relationship Id="other" TargetMode="External" Target="https://example.org/" Type="link"/></Relationships>"#;
    assert_eq!(
        parse("xlsx", &book("", refs)).unwrap_err(),
        "unsafe_workbook"
    );
}
