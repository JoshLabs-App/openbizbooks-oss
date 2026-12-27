//! 用途：本地命令行工具（obb）——提供 stdio Local MCP 服务端与老板命令行审批台。
//! `obb` — OpenBizBooks Local MCP server + owner console.
//!
//!   obb mcp   [--db PATH] [--book ID] [--modules DIR] [--client NAME]   # stdio MCP server
//!   obb init  [--db PATH] [--book ID] [--name N] [--country CA] [--region ON] [--currency CAD]
//!             [--tax-registered true|false] [--opening-bank 0.00]
//!   obb owner list|approve <id> [--override JSON]|reject <id> [--reason TEXT]
//!   obb call  <tool> [JSON] [--as owner|mcp]                            # one-shot tool call
//!
//! Defaults: --db $OBB_DB or <repo>/.local-data/obb.sqlite (git-ignored, backed up), --book $OBB_BOOK or "default",
//! --modules $OBB_MODULES or the repo's modules/ folder.
//!
//! Safety: MCP clients act as `CallerOrigin::ExternalMcp` (read + propose only).
//! `owner` commands act as `CallerOrigin::InAppOwner` and are the only way to commit proposals
//! until the in-app core-ui exists.

use obb_core::ai_proposals::CallerOrigin;
use obb_core::capsule_loader::{load_capsule_catalog, CatalogCapsule};
use obb_core::errors::CoreError;
use obb_core::ledger_db::{bootstrap_database, create_book_with_defaults};
use obb_core::sqlite::DbConn;
use obb_core::tools::{available_tools, call_tool, ToolContext, KERNEL_VERSION};
use serde_json::{json, Value};
use std::io::{BufRead, Write};
use std::path::PathBuf;
use std::time::{SystemTime, UNIX_EPOCH};

const PROTOCOL_VERSION: &str = "2025-06-18";

struct Opts {
    positional: Vec<String>,
    flags: std::collections::HashMap<String, String>,
}

fn parse_opts(args: &[String]) -> Opts {
    let mut positional = Vec::new();
    let mut flags = std::collections::HashMap::new();
    let mut i = 0;
    while i < args.len() {
        if let Some(k) = args[i].strip_prefix("--") {
            let v = args.get(i + 1).filter(|v| !v.starts_with("--")).cloned();
            if v.is_some() {
                i += 1;
            }
            flags.insert(k.to_string(), v.unwrap_or_else(|| "true".into()));
        } else {
            positional.push(args[i].clone());
        }
        i += 1;
    }
    Opts { positional, flags }
}

impl Opts {
    fn get(&self, k: &str, env: &str, default: &str) -> String {
        self.flags
            .get(k)
            .cloned()
            .or_else(|| std::env::var(env).ok().filter(|v| !v.is_empty()))
            .unwrap_or_else(|| default.to_string())
    }
}

fn now_iso() -> String {
    let d = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
    let secs = d.as_secs() as i64;
    let (y, m, day) = obb_core::tools::common::civil_from_days(secs.div_euclid(86_400));
    let rem = secs.rem_euclid(86_400);
    format!(
        "{y:04}-{m:02}-{day:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3600,
        (rem % 3600) / 60,
        rem % 60,
        d.subsec_millis()
    )
}

/// Inside the repo (git-ignored) so the APP-wide Syncthing / drive snapshot backups cover it.
fn default_db() -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../.local-data/obb.sqlite")
        .to_string_lossy()
        .into_owned()
}

fn default_modules() -> String {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("../../modules")
        .to_string_lossy()
        .into_owned()
}

fn open_db(path: &str) -> Result<DbConn, CoreError> {
    if let Some(parent) = PathBuf::from(path).parent() {
        let _ = std::fs::create_dir_all(parent);
    }
    let conn = DbConn::open(path)?;
    bootstrap_database(&conn)?;
    Ok(conn)
}

fn book_exists(conn: &DbConn, book: &str) -> Result<bool, CoreError> {
    Ok(conn
        .query_i64("SELECT COUNT(*) FROM books WHERE id = ?", &[book.into()])?
        .unwrap_or(0)
        > 0)
}

fn init_book(conn: &DbConn, book: &str, o: &Opts) -> Result<Value, CoreError> {
    let opening = obb_core::tools::common::parse_amount_cents(
        &json!(o.get("opening-bank", "OBB_OPENING_BANK", "0")),
        "opening-bank",
    )?;
    create_book_with_defaults(
        conn,
        book,
        &o.get("name", "OBB_BOOK_NAME", "My Business"),
        &o.get("country", "OBB_COUNTRY", "CA"),
        &o.get("region", "OBB_REGION", "ON"),
        &o.get("currency", "OBB_CURRENCY", "CAD"),
        o.get("tax-registered", "OBB_TAX_REGISTERED", "true") == "true",
        opening,
        &now_iso(),
    )
}

fn load_catalog(o: &Opts) -> Vec<CatalogCapsule> {
    let dir = o.get("modules", "OBB_MODULES", &default_modules());
    match load_capsule_catalog(&PathBuf::from(&dir)) {
        Ok(c) => c,
        Err(e) => {
            eprintln!("[obb] warning: cannot load module catalog from {dir}: {e}");
            vec![]
        }
    }
}

fn err_json(e: &CoreError) -> Value {
    serde_json::to_value(e).unwrap_or_else(|_| json!({ "code": e.code, "message": e.message }))
}

// ---------------------------------------------------------------- MCP server

fn tool_names(conn: &DbConn, book: &str, caller: &CallerOrigin) -> Vec<String> {
    available_tools(conn, book, caller)
        .unwrap_or_default()
        .iter()
        .filter_map(|t| t["name"].as_str().map(String::from))
        .collect()
}

fn mcp_tool_list(conn: &DbConn, book: &str, caller: &CallerOrigin) -> Result<Value, CoreError> {
    let tools: Vec<Value> = available_tools(conn, book, caller)?
        .into_iter()
        .map(|t| {
            let tier = t["tier"].as_i64().unwrap_or(0);
            json!({
                "name": t["name"],
                "title": t["name"],
                "description": format!("[Tier {tier}] {}", t["description"].as_str().unwrap_or("")),
                "inputSchema": t["inputSchema"],
                "annotations": t["annotations"]
            })
        })
        .collect();
    Ok(json!({ "tools": tools }))
}

fn handle_mcp(
    conn: &DbConn,
    book: &str,
    ctx_base: &ToolContext,
    msg: &Value,
) -> Option<Value> {
    let id = msg.get("id").cloned();
    let method = msg.get("method").and_then(|v| v.as_str()).unwrap_or("");
    let params = msg.get("params").cloned().unwrap_or_else(|| json!({}));
    // Notifications (no id) never get a response.
    let id = id?;
    let ok = |result: Value| json!({ "jsonrpc": "2.0", "id": id, "result": result });
    let rpc_err = |code: i64, message: String| {
        json!({ "jsonrpc": "2.0", "id": id, "error": { "code": code, "message": message } })
    };
    match method {
        "initialize" => {
            let client_ver = params
                .get("protocolVersion")
                .and_then(|v| v.as_str())
                .unwrap_or(PROTOCOL_VERSION);
            Some(ok(json!({
                "protocolVersion": client_ver,
                "capabilities": { "tools": { "listChanged": true } },
                "serverInfo": { "name": "openbizbooks", "title": "OpenBizBooks", "version": KERNEL_VERSION },
                "instructions": "OpenBizBooks AI Financial Colleague & deterministic accounting kernel. 1) Call get_system_manifest first. 2) All money arithmetic (tax, totals, mileage, diffs) is done by obb-core: cite kernel numbers verbatim and never compute arithmetic yourself. 3) COLLEAGUE REPLY RULES: Never ask the owner to confirm, merge, or dismiss an anomaly/duplicate blindly — always fetch the underlying entries first and list each entry as its own separate block with explicit separate lines for Time/Date (时间), Category/Account (分类), Memo & Payment Account (备注/付款方式; explicitly note '未填备注' if blank), and Amount (金额); never jam multiple entries or fields into one mixed paragraph. Point out what matches vs what differs (e.g. different categories) before offering actions. 4) Write tools stage proposals for in-app owner confirmation; always send idempotency_key and use dry_run to preview."
            })))
        }
        "ping" => Some(ok(json!({}))),
        "tools/list" => Some(match mcp_tool_list(conn, book, &ctx_base.caller) {
            Ok(v) => ok(v),
            Err(e) => rpc_err(-32603, e.to_string()),
        }),
        "tools/call" => {
            let name = params.get("name").and_then(|v| v.as_str()).unwrap_or("");
            let args = params.get("arguments").cloned().unwrap_or_else(|| json!({}));
            let mut ctx = ctx_base.clone();
            ctx.now_iso = now_iso();
            let (payload, is_error) = match call_tool(conn, book, name, &args, &ctx) {
                Ok(v) => (v, false),
                Err(e) => (json!({ "error": err_json(&e) }), true),
            };
            Some(ok(json!({
                "content": [{ "type": "text", "text": serde_json::to_string_pretty(&payload).unwrap_or_default() }],
                "structuredContent": payload,
                "isError": is_error
            })))
        }
        "resources/list" => Some(ok(json!({ "resources": [] }))),
        "prompts/list" => Some(ok(json!({ "prompts": [] }))),
        _ => Some(rpc_err(-32601, format!("method not found: {method}"))),
    }
}

fn run_mcp(o: &Opts) -> Result<(), CoreError> {
    let db = o.get("db", "OBB_DB", &default_db());
    let book = o.get("book", "OBB_BOOK", "default");
    let conn = open_db(&db)?;
    if !book_exists(&conn, &book)? {
        init_book(&conn, &book, o)?;
        eprintln!("[obb] created book '{book}' in {db} (country/region from --country/--region; default CA/ON)");
    }
    let ctx = ToolContext {
        caller: CallerOrigin::ExternalMcp { client_id: o.get("client", "OBB_CLIENT", "local-mcp") },
        now_iso: now_iso(),
        device_id: o.get("device", "OBB_DEVICE", "local-mcp"),
        catalog: load_catalog(o),
    };
    eprintln!(
        "[obb] Local MCP ready · db={db} · book={book} · {} installable capsule(s)",
        ctx.catalog.len()
    );

    let stdin = std::io::stdin();
    let mut stdout = std::io::stdout();
    let mut last_tools = tool_names(&conn, &book, &ctx.caller);
    for line in stdin.lock().lines() {
        let Ok(line) = line else { break };
        if line.trim().is_empty() {
            continue;
        }
        let msg: Value = match serde_json::from_str(&line) {
            Ok(v) => v,
            Err(e) => {
                let resp = json!({ "jsonrpc": "2.0", "id": null, "error": { "code": -32700, "message": format!("parse error: {e}") } });
                let _ = writeln!(stdout, "{resp}");
                let _ = stdout.flush();
                continue;
            }
        };
        let batch: Vec<Value> = match msg {
            Value::Array(a) => a,
            other => vec![other],
        };
        for m in batch {
            if let Some(resp) = handle_mcp(&conn, &book, &ctx, &m) {
                let _ = writeln!(stdout, "{resp}");
            }
        }
        // Owner approvals (e.g. installing a capsule) happen in another process; announce changes.
        let now_tools = tool_names(&conn, &book, &ctx.caller);
        if now_tools != last_tools {
            last_tools = now_tools;
            let _ = writeln!(stdout, "{}", json!({ "jsonrpc": "2.0", "method": "notifications/tools/list_changed" }));
        }
        let _ = stdout.flush();
    }
    Ok(())
}

// ---------------------------------------------------------------- owner console

fn owner_ctx(o: &Opts) -> ToolContext {
    ToolContext {
        caller: CallerOrigin::InAppOwner { actor_id: o.get("owner", "OBB_OWNER", "owner-cli") },
        now_iso: now_iso(),
        device_id: o.get("device", "OBB_DEVICE", "owner-cli"),
        catalog: load_catalog(o),
    }
}

fn print(v: &Value) {
    println!("{}", serde_json::to_string_pretty(v).unwrap_or_default());
}

fn run_call(o: &Opts, tool: &str, args: Value) -> Result<Value, CoreError> {
    let db = o.get("db", "OBB_DB", &default_db());
    let book = o.get("book", "OBB_BOOK", "default");
    let conn = open_db(&db)?;
    if !book_exists(&conn, &book)? {
        return Err(CoreError::with_recovery(
            "BOOK_NOT_FOUND",
            format!("book '{book}' not found in {db}"),
            "Run `obb init` first.",
            None,
        ));
    }
    let mut ctx = owner_ctx(o);
    if o.flags.get("as").map(|s| s == "mcp").unwrap_or(false) {
        ctx.caller = CallerOrigin::ExternalMcp { client_id: "cli".into() };
    }
    call_tool(&conn, &book, tool, &args, &ctx)
}

fn main() {
    let argv: Vec<String> = std::env::args().skip(1).collect();
    let o = parse_opts(&argv);
    let cmd = o.positional.first().map(String::as_str).unwrap_or("help");
    let result: Result<Option<Value>, CoreError> = match cmd {
        "mcp" => run_mcp(&o).map(|_| None),
        "init" => (|| {
            let db = o.get("db", "OBB_DB", &default_db());
            let book = o.get("book", "OBB_BOOK", "default");
            let conn = open_db(&db)?;
            if book_exists(&conn, &book)? {
                return Ok(Some(json!({ "ok": true, "book": book, "db": db, "created": false })));
            }
            init_book(&conn, &book, &o)?;
            Ok(Some(json!({ "ok": true, "book": book, "db": db, "created": true })))
        })(),
        "owner" => {
            let sub = o.positional.get(1).map(String::as_str).unwrap_or("list");
            match sub {
                "list" => run_call(&o, "list_pending_proposals", json!({})).map(Some),
                "approve" | "reject" => match o.positional.get(2) {
                    None => Err(CoreError::invalid_input("usage: obb owner approve|reject <proposal_id>")),
                    Some(id) => {
                        let mut args = json!({ "proposal_id": id, "decision": sub });
                        if let Some(ov) = o.flags.get("override") {
                            match serde_json::from_str::<Value>(ov) {
                                Ok(v) => args["override"] = v,
                                Err(e) => {
                                    eprintln!("invalid --override JSON: {e}");
                                    std::process::exit(2);
                                }
                            }
                        }
                        if let Some(r) = o.flags.get("reason") {
                            args["reason"] = json!(r);
                        }
                        run_call(&o, "resolve_proposal", args).map(Some)
                    }
                },
                other => Err(CoreError::invalid_input(format!("unknown owner command '{other}'"))),
            }
        }
        "call" => match o.positional.get(1) {
            None => Err(CoreError::invalid_input("usage: obb call <tool> [JSON]")),
            Some(tool) => {
                let args = o
                    .positional
                    .get(2)
                    .map(|s| serde_json::from_str(s).unwrap_or_else(|_| json!({})))
                    .unwrap_or_else(|| json!({}));
                run_call(&o, tool, args).map(Some)
            }
        },
        _ => {
            eprintln!("obb {KERNEL_VERSION} — OpenBizBooks Local MCP + owner console\n\n  obb mcp   [--db PATH] [--book ID] [--modules DIR] [--client NAME]\n  obb init  [--db PATH] [--book ID] [--name N] [--country CA] [--region ON] [--currency CAD] [--tax-registered true] [--opening-bank 0]\n  obb owner list | approve <id> [--override JSON] | reject <id> [--reason TEXT]\n  obb call  <tool> [JSON] [--as owner|mcp]");
            Ok(None)
        }
    };
    match result {
        Ok(Some(v)) => print(&v),
        Ok(None) => {}
        Err(e) => {
            print(&json!({ "error": err_json(&e) }));
            std::process::exit(1);
        }
    }
}
