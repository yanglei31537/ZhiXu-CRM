use serde_json::{json, Value};
use std::io::Write;
use std::process::{Command, Output, Stdio};

fn run(payload: &[u8]) -> Output {
    let mut process = Command::new(env!("CARGO_BIN_EXE_zhixu-data"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    process.stdin.take().unwrap().write_all(payload).unwrap();
    process.wait_with_output().unwrap()
}

fn check(rows: &Value) -> Value {
    let out = run(&serde_json::to_vec(&json!({"v":1,"rows":rows})).unwrap());
    assert!(out.status.success());
    assert!(out.stderr.is_empty());
    assert!(out.stdout.len() < 512 * 1024);
    let mut result: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(result["v"], 1);
    result["rows"].take()
}

#[test]
fn entity_separation_symmetric_duplicates_and_nonempty_tax() {
    let rows = json!([
        ["customer", "第一批", "A", "", "TAX", []],
        ["supplier", "第一批", "A", "", "TAX", []],
        ["customer", "第一批", "B", "", "", []],
        ["customer", "第二批", "A", "", "", []],
        ["customer", "第三批", "D", "", "TAX", []],
        ["customer", "第一批", "A", "", "TAX", []]
    ]);
    assert_eq!(
        check(&rows),
        json!([[7, []], [0, []], [1, []], [2, []], [4, []], [7, []]])
    );
}

#[test]
fn scope_alias_cross_match_and_first_ambiguous_position() {
    let rows = json!([
        [
            "warehouse",
            "K",
            "K",
            "",
            "",
            [
                ["customer_org_unit", "部门", ""],
                ["customer_org_unit", "部门", "A"],
                ["customer_org_unit", "部门", "B"],
                ["customer_org_unit", "部门", "C"],
                ["customer_org_unit", "第三", "B"],
                ["warehouse", "K", ""]
            ]
        ],
        ["customer_org_unit", "部门", "部门", "A", "", []],
        ["customer_org_unit", "第二", "部门", "B", "", []],
        ["customer_org_unit", "第三", "部门", "B", "", []],
        ["customer_org_unit", "部门", "新编码", "B", "", []]
    ]);
    assert_eq!(
        check(&rows),
        json!([
            [0, [-2, 2, -3, 0, 4, 1]],
            [1, []],
            [2, []],
            [2, []],
            [1, []]
        ])
    );
}

#[test]
fn empty_and_maximum_batches_have_bounded_output() {
    assert_eq!(check(&json!([])), json!([]));
    let deps = vec![json!(["customer", "K", ""]); 8];
    let row = json!(["customer", "K", "K", "", "T", deps]);
    let result = check(&Value::Array(vec![row; 5000]));
    let expected = json!([7, vec![-1; 8]]);
    let results = result.as_array().unwrap();
    assert_eq!(results.len(), 5000);
    assert!(results.iter().all(|r| r == &expected));
}

#[test]
fn rejects_invalid_or_oversized_payloads_without_echoing_input() {
    let row = json!(["employee", "", "", "", "", []]);
    let deps = vec![json!(["customer", "K", ""]); 9];
    for input in [
        json!({"v":1, "rows": [row.clone()], "SECRET_FIELD": true}),
        json!({"v":2, "rows":[]}),
        json!({"v":1, "rows": [["SECRET_VALUE", "", "", "", "", deps]]}),
        json!({"v":1, "rows": vec![row; 5001]}),
        json!({"v":1, "rows": [["employee", 1, "", "", "", []]]}),
        json!([1, []]),
    ] {
        let out = run(&serde_json::to_vec(&input).unwrap());
        assert!(!out.status.success());
        assert!(out.stdout.is_empty());
        let message = String::from_utf8(out.stderr).unwrap();
        assert!(matches!(
            message.trim(),
            "zhixu-data: invalid_request" | "zhixu-data: unsupported_version"
        ));
    }
    for raw in [b"{".as_slice(), b"{\"v\":1,\"rows\":[]}{}", b"\xff"] {
        let out = run(raw);
        assert!(!out.status.success());
        assert!(out.stdout.is_empty());
    }
}

// Deliberately independent nested scans as a reference for the indexed path.
fn scan(rows: &[Value]) -> Vec<Value> {
    rows.iter()
        .enumerate()
        .map(|(i, row)| {
            let mut flags = 0;
            for (j, other) in rows.iter().enumerate() {
                if i == j || row[0] != other[0] {
                    continue;
                }
                if row[1] == other[1] {
                    flags |= 1;
                }
                if row[2] == other[2] && (row[0] != "customer_org_unit" || row[3] == other[3]) {
                    flags |= 2;
                }
                if row[4] != "" && row[4] == other[4] {
                    flags |= 4;
                }
            }
            let hits: Vec<i32> = row[5]
                .as_array()
                .unwrap()
                .iter()
                .map(|dep| {
                    let mut matches = rows.iter().enumerate().filter(|(_, candidate)| {
                        dep[0] == candidate[0]
                            && (dep[1] == candidate[1] || dep[1] == candidate[2])
                            && (dep[2] == "" || dep[2] == candidate[3])
                    });
                    match matches.next() {
                        None => 0,
                        Some((j, _)) if matches.next().is_some() => -(j as i32 + 1),
                        Some((j, _)) => j as i32 + 1,
                    }
                })
                .collect();
            json!([flags, hits])
        })
        .collect()
}

#[test]
fn adversarial_keys_and_deterministic_mixed_batch_match_scans() {
    let entities = [
        "customer_org_unit",
        "employee",
        "supplier",
        "customer",
        "product",
    ];
    let parts = ["", "X/Y", "X", "Y/Z", "Z", "A\0B", "B\0C", "中文", "😀"];
    let mut rows = vec![
        json!(["customer_org_unit", "X", "X/Y", "Z", "", []]),
        json!(["customer_org_unit", "Y", "X", "Y/Z", "", []]),
        json!(["customer_org_unit", "A", "A\0B", "C", "", []]),
        json!(["customer_org_unit", "B", "A", "B\0C", "", []]),
    ];
    for i in 0..320 {
        let entity = entities[i % entities.len()];
        let alias = format!("{}{}", parts[i % parts.len()], i % 17);
        let code = format!("{}{}", parts[i / 11 % parts.len()], i % 7);
        let scope = parts[i / 9 % parts.len()];
        let tax = if i % 3 == 0 {
            ""
        } else {
            parts[i % parts.len()]
        };
        rows.push(json!([
            entity,
            alias,
            code,
            scope,
            tax,
            [
                [entity, alias, ""],
                [entity, code, scope],
                ["customer_org_unit", "X", "Y/Z"]
            ]
        ]));
    }
    let expected = scan(&rows);
    assert_eq!(check(&Value::Array(rows)), Value::Array(expected));
}
