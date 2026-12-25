//! One local stdin request per process. No database, files, network, or business writes.
#![forbid(unsafe_code)]

mod crm_search;
mod index;
mod protocol;
mod sheet_input;
mod sheet_ops;
mod simulator;
mod decision;

use protocol::{Request, Response, VERSION};
use std::io::{self, BufRead, Read, Write};
use std::process::ExitCode;

const MAX_BYTES: usize = 32 * 1024 * 1024;

fn run(input: impl Read, mut output: impl Write) -> Result<(), &'static str> {
    let mut data = Vec::new();
    input
        .take((MAX_BYTES + 1) as u64)
        .read_to_end(&mut data)
        .map_err(|_| "read_failed")?;
    if data.len() > MAX_BYTES {
        return Err("input_too_large");
    }
    // serde accepts [field1, field2] for a struct. Require the versioned object.
    if data.iter().find(|b| !b.is_ascii_whitespace()) != Some(&b'{') {
        return Err("invalid_request");
    }
    let request: Request = serde_json::from_slice(&data).map_err(|_| "invalid_request")?;
    drop(data);
    if request.v != VERSION {
        return Err("unsupported_version");
    }
    let response = Response {
        v: VERSION,
        rows: index::evaluate(&request.rows.0),
    };
    serde_json::to_writer(&mut output, &response).map_err(|_| "write_failed")?;
    output.flush().map_err(|_| "write_failed")
}

fn respond(
    out: &mut impl Write,
    data: Result<serde_json::Value, &'static str>,
) -> Result<(), &'static str> {
    let reply = match data {
        Ok(value) => serde_json::json!({"ok":true,"data":value}),
        Err(error) => serde_json::json!({"ok":false,"error":error}),
    };
    serde_json::to_writer(&mut *out, &reply).map_err(|_| "write_failed")?;
    out.write_all(b"\n")
        .and_then(|_| out.flush())
        .map_err(|_| "write_failed")
}

// One file per child. Nothing reaches the filesystem. Only numeric bounds and
// a format tag are passed on the command line. File data precedes JSON lines.
fn sheet(
    mut input: impl BufRead,
    mut out: impl Write,
    format: &str,
    size: usize,
) -> Result<(), &'static str> {
    if !matches!(format, "xlsx" | "csv") || !(1..=MAX_BYTES).contains(&size) {
        return Err("invalid_request");
    }
    let mut bytes = vec![0; size];
    input.read_exact(&mut bytes).map_err(|_| "read_failed")?;
    let sheets = match sheet_input::parse(format, &bytes) {
        Ok(data) => data,
        Err(e) => return respond(&mut out, Err(e)),
    };
    drop(bytes);
    let mut workspace = sheet_ops::Workspace::new(sheets);
    respond(
        &mut out,
        workspace.execute(serde_json::json!({"op":"info"})),
    )?;
    loop {
        let mut frame = Vec::new();
        let n = (&mut input)
            .take(8193)
            .read_until(b'\n', &mut frame)
            .map_err(|_| "read_failed")?;
        if n == 0 {
            return Ok(());
        }
        if n > 8192 || !frame.ends_with(b"\n") {
            return Err("invalid_request");
        }
        let result = serde_json::from_slice(&frame)
            .map_err(|_| "invalid_request")
            .and_then(|command| workspace.execute(command));
        respond(&mut out, result)?;
    }
}

fn dispatch(input: impl BufRead, mut output: impl Write) -> Result<(), &'static str> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.as_slice() {
        [] => run(input, output),
        [mode, format, size] if mode == "sheet" => sheet(
            input,
            output,
            format,
            size.parse().map_err(|_| "invalid_request")?,
        ),
        [mode] if mode == "simulate" || mode == "project" => {
            let max_sim: usize = if mode == "project" { 64 * 1024 } else { 24 * 1024 };
            let mut data = Vec::new();
            input
                .take((max_sim + 1) as u64)
                .read_to_end(&mut data)
                .map_err(|_| "read_failed")?;
            if data.len() > max_sim {
                return Err("input_too_large");
            }
            let result = if mode == "project" {
                decision::execute(&data)?
            } else {
                simulator::execute(&data)?
            };
            serde_json::to_writer(&mut output, &result).map_err(|_| "write_failed")?;
            output.flush().map_err(|_| "write_failed")
        }
        [mode] if mode == "crm-search" => {
            const MAX_SEARCH: usize = 4 * 1024 * 1024;
            let mut data = Vec::new();
            input
                .take((MAX_SEARCH + 1) as u64)
                .read_to_end(&mut data)
                .map_err(|_| "read_failed")?;
            if data.len() > MAX_SEARCH {
                return Err("input_too_large");
            }
            let ordered = crm_search::execute(&data)?;
            serde_json::to_writer(&mut output, &ordered).map_err(|_| "write_failed")?;
            output.flush().map_err(|_| "write_failed")
        }
        _ => Err("invalid_request"),
    }
}

fn main() -> ExitCode {
    let input = io::stdin().lock();
    let output = io::BufWriter::new(io::stdout().lock());
    match dispatch(input, output) {
        Ok(()) => ExitCode::SUCCESS,
        Err(reason) => {
            // Do not include serde errors, identifiers, tax numbers or row contents.
            eprintln!("zhixu-data: {reason}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn stops_reading_after_the_byte_limit() {
        assert_eq!(run(io::repeat(b' '), io::sink()), Err("input_too_large"));
    }
}
