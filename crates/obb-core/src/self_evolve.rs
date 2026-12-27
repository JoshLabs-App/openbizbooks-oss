//! 用途：AI 自进化内环引擎（L1→L0 参数化句式骨架蒸馏同步、痛觉摩擦日志、工作台可塑自适应改造与零隐私遥测摘要）。

use crate::errors::CoreError;
use crate::oplog_sync::record_entity_mutation;
use crate::sqlite::DbConn;
use crate::taxpack::sha256_hex;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnedIntentView {
    pub id: String,
    pub book_id: String,
    pub pattern_key: String,
    pub sample_phrase: String,
    pub tool_name: String,
    pub fixed_args: Value,
    pub hit_count: i64,
    pub active: bool,
    pub updated_at: String,
}

#[derive(Debug, Clone)]
pub struct ExtractedPattern {
    pub pattern_key: String,
    pub numbers: Vec<String>,
    pub pcts: Vec<String>,
    pub spans: Vec<String>,
    pub dates: Vec<String>,
}

fn starts_with_chars(slice: &[char], pat: &str) -> bool {
    let p: Vec<char> = pat.chars().collect();
    slice.len() >= p.len() && slice[..p.len()] == p[..]
}

fn starts_with_ascii_word(slice: &[char], word: &str) -> bool {
    let w: Vec<char> = word.chars().collect();
    if slice.len() < w.len() {
        return false;
    }
    for (a, b) in slice[..w.len()].iter().zip(w.iter()) {
        if !a.eq_ignore_ascii_case(b) {
            return false;
        }
    }
    slice
        .get(w.len())
        .map(|c| !c.is_ascii_alphanumeric())
        .unwrap_or(true)
}

fn is_span_unit_at(chars: &[char], idx: usize) -> bool {
    let tail = &chars[idx..];
    const ZH_UNITS: &[&str] = &["个月份", "个月", "公里", "期", "天", "年"];
    if ZH_UNITS.iter().any(|u| starts_with_chars(tail, u)) {
        return true;
    }
    const EN_UNITS: &[&str] = &[
        "months", "month", "miles", "mile", "years", "year", "days", "day", "km",
    ];
    EN_UNITS.iter().any(|u| starts_with_ascii_word(tail, u))
}

/// Normalizes a natural-language command into a reusable parameterized skeleton
/// (`{date_0}`, `{pct_0}`, `{span_0}`, `{num_0}`).
pub fn extract_intent_pattern(raw: &str) -> ExtractedPattern {
    extract_intent_pattern_with_span(raw, true)
}

fn extract_intent_pattern_with_span(raw: &str, allow_span: bool) -> ExtractedPattern {
    let trimmed = raw
        .trim()
        .trim_matches(|c: char| matches!(c, '?' | '？' | '!' | '！' | '.' | '。' | ',' | '，'));
    let mut dates = Vec::new();
    let mut numbers = Vec::new();
    let mut pcts = Vec::new();
    let mut spans = Vec::new();
    let mut out = String::with_capacity(trimmed.len() + 16);
    let chars: Vec<char> = trimmed.chars().collect();
    let mut i = 0usize;

    while i < chars.len() {
        // Match YYYY-MM-DD
        if i + 10 <= chars.len()
            && chars[i..i + 4].iter().all(|c| c.is_ascii_digit())
            && chars[i + 4] == '-'
            && chars[i + 5..i + 7].iter().all(|c| c.is_ascii_digit())
            && chars[i + 7] == '-'
            && chars[i + 8..i + 10].iter().all(|c| c.is_ascii_digit())
        {
            let d: String = chars[i..i + 10].iter().collect();
            let idx = dates.len();
            dates.push(d);
            out.push_str(&format!("{{date_{idx}}}"));
            i += 10;
            continue;
        }

        // Match currency-prefixed or standalone numbers (e.g. $1,250.50, 6.5%, 36 个月, or 60)
        let mut had_currency = false;
        if matches!(chars[i], '$' | '¥' | '€' | '£')
            && i + 1 < chars.len()
            && chars[i + 1].is_ascii_digit()
        {
            had_currency = true;
            i += 1;
        }
        if chars[i].is_ascii_digit() {
            let mut num = String::new();
            while i < chars.len() && (chars[i].is_ascii_digit() || chars[i] == ',' || chars[i] == '.') {
                if chars[i] != ',' {
                    num.push(chars[i]);
                }
                i += 1;
            }
            let mut look = i;
            while look < chars.len() && chars[look].is_whitespace() {
                look += 1;
            }
            if !had_currency && look < chars.len() && chars[look] == '%' {
                let idx = pcts.len();
                pcts.push(num);
                out.push_str(&format!("{{pct_{idx}}}"));
            } else if !had_currency && allow_span && look < chars.len() && is_span_unit_at(&chars, look) {
                let idx = spans.len();
                spans.push(num);
                out.push_str(&format!("{{span_{idx}}}"));
            } else {
                let idx = numbers.len();
                numbers.push(num);
                out.push_str(&format!("{{num_{idx}}}"));
            }
            continue;
        }

        if chars[i].is_whitespace() {
            if !out.ends_with(' ') && !out.is_empty() {
                out.push(' ');
            }
        } else {
            for lc in chars[i].to_lowercase() {
                out.push(lc);
            }
        }
        i += 1;
    }

    ExtractedPattern {
        pattern_key: out.trim().to_string(),
        numbers,
        pcts,
        spans,
        dates,
    }
}

fn match_numeric_slot(clean: &str, list: &[String], prefix: &str) -> Option<String> {
    if !clean.chars().all(|c| c.is_ascii_digit() || c == '.') || clean.is_empty() {
        return None;
    }
    let clean_f = clean.parse::<f64>().ok();
    for (idx, item) in list.iter().enumerate() {
        if !item.is_empty() && (clean == *item || (clean_f.is_some() && clean_f == item.parse::<f64>().ok())) {
            return Some(format!("$slot:{prefix}_{idx}"));
        }
    }
    None
}

fn match_f64_slot(val: Option<f64>, list: &[String], prefix: &str) -> Option<String> {
    let target = val?;
    for (idx, item) in list.iter().enumerate() {
        if item.parse::<f64>().ok() == Some(target) {
            return Some(format!("$slot:{prefix}_{idx}"));
        }
    }
    None
}

fn templatize_args(args: &Value, ext: &ExtractedPattern) -> Value {
    templatize_with_hint(args, None, ext)
}

fn templatize_with_hint(args: &Value, key_hint: Option<&str>, ext: &ExtractedPattern) -> Value {
    let hint = key_hint.unwrap_or("").to_ascii_lowercase();
    let prefers_pct = hint.contains("pct") || hint.contains("rate") || hint.contains("apr") || hint.contains("tax");
    let prefers_span = hint.contains("month") || hint.contains("term") || hint.contains("span") || hint.contains("day") || hint.contains("year");

    match args {
        Value::String(s) => {
            let trimmed = s.trim();
            for (idx, d) in ext.dates.iter().enumerate() {
                if trimmed == *d {
                    return json!(format!("$slot:date_{idx}"));
                }
            }
            if trimmed.ends_with('%') {
                let pct_clean = trimmed.trim_end_matches('%').trim();
                if let Some(slot) = match_numeric_slot(pct_clean, &ext.pcts, "pct") {
                    return json!(slot);
                }
                return Value::String(s.clone());
            }
            if trimmed.starts_with(['$', '¥', '€', '£']) {
                let num_clean = trimmed.trim_start_matches(['$', '¥', '€', '£']).replace(',', "");
                if let Some(slot) = match_numeric_slot(&num_clean, &ext.numbers, "num") {
                    return json!(slot);
                }
                return Value::String(s.clone());
            }
            let clean = trimmed.replace(',', "");
            let order: [(&[String], &str); 3] = if prefers_pct {
                [(&ext.pcts, "pct"), (&ext.numbers, "num"), (&ext.spans, "span")]
            } else if prefers_span {
                [(&ext.spans, "span"), (&ext.numbers, "num"), (&ext.pcts, "pct")]
            } else {
                [(&ext.numbers, "num"), (&ext.spans, "span"), (&ext.pcts, "pct")]
            };
            for (list, prefix) in order {
                if let Some(slot) = match_numeric_slot(&clean, list, prefix) {
                    return json!(slot);
                }
            }
            Value::String(s.clone())
        }
        Value::Number(num) => {
            let order: [(&[String], &str); 3] = if prefers_pct {
                [(&ext.pcts, "pct"), (&ext.numbers, "num"), (&ext.spans, "span")]
            } else if prefers_span {
                [(&ext.spans, "span"), (&ext.numbers, "num"), (&ext.pcts, "pct")]
            } else {
                [(&ext.numbers, "num"), (&ext.spans, "span"), (&ext.pcts, "pct")]
            };
            for (list, prefix) in order {
                if let Some(slot) = match_f64_slot(num.as_f64(), list, prefix) {
                    return json!(slot);
                }
            }
            Value::Number(num.clone())
        }
        Value::Array(arr) => Value::Array(arr.iter().map(|x| templatize_with_hint(x, key_hint, ext)).collect()),
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                if k == "idempotency_key" || k == "source_ref" || k == "dry_run" {
                    continue;
                }
                out.insert(k.clone(), templatize_with_hint(v, Some(k.as_str()), ext));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}

fn hydrate_args(tpl: &Value, ext: &ExtractedPattern) -> Option<Value> {
    match tpl {
        Value::String(s) if s.starts_with("$slot:num_") => {
            let idx: usize = s.trim_start_matches("$slot:num_").parse().ok()?;
            Some(json!(ext.numbers.get(idx)?.clone()))
        }
        Value::String(s) if s.starts_with("$slot:pct_") => {
            let idx: usize = s.trim_start_matches("$slot:pct_").parse().ok()?;
            Some(json!(ext.pcts.get(idx)?.clone()))
        }
        Value::String(s) if s.starts_with("$slot:span_") => {
            let idx: usize = s.trim_start_matches("$slot:span_").parse().ok()?;
            Some(json!(ext.spans.get(idx)?.clone()))
        }
        Value::String(s) if s.starts_with("$slot:date_") => {
            let idx: usize = s.trim_start_matches("$slot:date_").parse().ok()?;
            Some(json!(ext.dates.get(idx)?.clone()))
        }
        Value::Array(arr) => {
            let mut out = Vec::with_capacity(arr.len());
            for x in arr {
                out.push(hydrate_args(x, ext)?);
            }
            Some(Value::Array(out))
        }
        Value::Object(map) => {
            let mut out = Map::new();
            for (k, v) in map {
                out.insert(k.clone(), hydrate_args(v, ext)?);
            }
            Some(Value::Object(out))
        }
        other => Some(other.clone()),
    }
}

/// Distills a cloud L1 tool call into a synced L0 book-scoped intent pattern (`jm_learned_intents`).
pub fn learn_intent_rule(
    conn: &DbConn,
    book_id: &str,
    sample_phrase: &str,
    tool_name: &str,
    resolved_args: &Value,
    device_id: &str,
    now_iso: &str,
) -> Result<LearnedIntentView, CoreError> {
    let allow_span = tool_name.trim() != "propose_mileage_trip";
    let ext = extract_intent_pattern_with_span(sample_phrase, allow_span);
    if ext.pattern_key.is_empty() || tool_name.trim().is_empty() {
        return Err(CoreError::invalid_input("sample_phrase and tool_name are required"));
    }
    let templated = templatize_args(resolved_args, &ext);
    let rule_id = format!(
        "li_{}",
        &sha256_hex(format!("{book_id}:{}", ext.pattern_key).as_bytes())[..16]
    );

    conn.execute(
        r#"INSERT INTO jm_learned_intents
           (id, book_id, pattern_key, sample_phrase, tool_name, fixed_args_json, hit_count, active, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?)
           ON CONFLICT(book_id, pattern_key) DO UPDATE SET
             sample_phrase = excluded.sample_phrase,
             tool_name = excluded.tool_name,
             fixed_args_json = excluded.fixed_args_json,
             hit_count = jm_learned_intents.hit_count + 1,
             active = 1,
             updated_at = excluded.updated_at"#,
        &[
            rule_id.as_str().into(),
            book_id.into(),
            ext.pattern_key.as_str().into(),
            sample_phrase.trim().into(),
            tool_name.trim().into(),
            templated.to_string().into(),
            now_iso.into(),
            now_iso.into(),
        ],
    )?;

    let actual_id = conn
        .query_string(
            "SELECT id FROM jm_learned_intents WHERE book_id = ? AND pattern_key = ?",
            &[book_id.into(), ext.pattern_key.as_str().into()],
        )?
        .unwrap_or(rule_id);

    record_entity_mutation(conn, book_id, "learned_intent", &actual_id, "upsert", device_id, now_iso)?;
    get_learned_intent(conn, &actual_id)?
        .ok_or_else(|| CoreError::new("INTERNAL_ERROR", "learned intent missing after upsert"))
}

fn valid_pct_slots(ext: &ExtractedPattern) -> bool {
    ext.pcts.iter().all(|p| {
        p.parse::<f64>()
            .ok()
            .map(|v| v.is_finite() && v > 0.0 && v <= 100.0)
            .unwrap_or(false)
    })
}

/// Zero-token L0 lookup against synced learned intents; increments `hit_count` when matched.
pub fn match_learned_intent(
    conn: &DbConn,
    book_id: &str,
    raw_phrase: &str,
    now_iso: &str,
) -> Result<Option<Value>, CoreError> {
    let mut ext = extract_intent_pattern(raw_phrase);
    if ext.pattern_key.is_empty() || !valid_pct_slots(&ext) {
        return Ok(None);
    }
    let mut rows = conn.query_json_rows(
        r#"SELECT id, pattern_key, sample_phrase, tool_name, fixed_args_json, hit_count
           FROM jm_learned_intents
           WHERE book_id = ? AND pattern_key = ? AND active = 1 LIMIT 1"#,
        &[book_id.into(), ext.pattern_key.as_str().into()],
    )?;
    if rows.is_empty() {
        let ext_mileage = extract_intent_pattern_with_span(raw_phrase, false);
        if ext_mileage.pattern_key != ext.pattern_key && valid_pct_slots(&ext_mileage) {
            rows = conn.query_json_rows(
                r#"SELECT id, pattern_key, sample_phrase, tool_name, fixed_args_json, hit_count
                   FROM jm_learned_intents
                   WHERE book_id = ? AND pattern_key = ? AND tool_name = 'propose_mileage_trip' AND active = 1 LIMIT 1"#,
                &[book_id.into(), ext_mileage.pattern_key.as_str().into()],
            )?;
            if !rows.is_empty() {
                ext = ext_mileage;
            }
        }
    }
    let Some(r) = rows.first() else {
        return Ok(None);
    };
    let tpl_raw = r.get("fixed_args_json").and_then(|v| v.as_str()).unwrap_or("{}");
    let tpl: Value = serde_json::from_str(tpl_raw).unwrap_or_else(|_| json!({}));
    let Some(hydrated) = hydrate_args(&tpl, &ext) else {
        return Ok(None);
    };
    let id = r.get("id").and_then(|v| v.as_str()).unwrap_or("");
    let hits = r.get("hit_count").and_then(|v| v.as_i64()).unwrap_or(1) + 1;
    let _ = conn.execute(
        "UPDATE jm_learned_intents SET hit_count = ?, updated_at = ? WHERE id = ?",
        &[hits.into(), now_iso.into(), id.into()],
    );
    Ok(Some(json!({
        "id": id,
        "patternKey": ext.pattern_key,
        "tool": r.get("tool_name").and_then(|v| v.as_str()).unwrap_or(""),
        "args": hydrated,
        "hitCount": hits,
    })))
}

pub fn list_learned_intents(conn: &DbConn, book_id: &str) -> Result<Vec<LearnedIntentView>, CoreError> {
    let rows = conn.query_json_rows(
        "SELECT * FROM jm_learned_intents WHERE book_id = ? AND active = 1 ORDER BY hit_count DESC, updated_at DESC",
        &[book_id.into()],
    )?;
    Ok(rows.into_iter().map(row_to_intent).collect())
}

pub fn delete_learned_intent(
    conn: &DbConn,
    book_id: &str,
    intent_id: &str,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    conn.execute(
        "DELETE FROM jm_learned_intents WHERE id = ? AND book_id = ?",
        &[intent_id.into(), book_id.into()],
    )?;
    record_entity_mutation(conn, book_id, "learned_intent", intent_id, "delete", device_id, now_iso)?;
    Ok(json!({ "deleted": true, "id": intent_id }))
}

fn get_learned_intent(conn: &DbConn, id: &str) -> Result<Option<LearnedIntentView>, CoreError> {
    let mut rows = conn.query_json_rows("SELECT * FROM jm_learned_intents WHERE id = ?", &[id.into()])?;
    Ok(rows.pop().map(row_to_intent))
}

fn row_to_intent(r: Map<String, Value>) -> LearnedIntentView {
    let raw = r.get("fixed_args_json").and_then(|v| v.as_str()).unwrap_or("{}");
    LearnedIntentView {
        id: r.get("id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        book_id: r.get("book_id").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        pattern_key: r.get("pattern_key").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        sample_phrase: r.get("sample_phrase").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        tool_name: r.get("tool_name").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
        fixed_args: serde_json::from_str(raw).unwrap_or_else(|_| json!({})),
        hit_count: r.get("hit_count").and_then(|v| v.as_i64()).unwrap_or(1),
        active: r.get("active").and_then(|v| v.as_i64()).unwrap_or(1) != 0,
        updated_at: r.get("updated_at").and_then(|v| v.as_str()).unwrap_or_default().to_string(),
    }
}

/// Records an in-app friction / pain signal (`proposal_override`, `proposal_rejected`, `l0_miss`, `capability_gap`).
pub fn record_friction_event(
    conn: &DbConn,
    book_id: &str,
    kind: &str,
    target_key: &str,
    detail: &Value,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let id = format!(
        "fr_{}",
        &sha256_hex(format!("{book_id}:{kind}:{target_key}:{now_iso}:{}", detail).as_bytes())[..18]
    );
    conn.execute(
        r#"INSERT OR REPLACE INTO jm_friction_events
           (id, book_id, kind, target_key, detail_json, resolved, created_at)
           VALUES (?, ?, ?, ?, ?, 0, ?)"#,
        &[
            id.as_str().into(),
            book_id.into(),
            kind.into(),
            target_key.into(),
            detail.to_string().into(),
            now_iso.into(),
        ],
    )?;
    Ok(json!({ "recorded": true, "id": id }))
}

pub fn read_ui_adaptations(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let raw = conn
        .query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
        .unwrap_or_else(|| "{}".into());
    let meta: Value = serde_json::from_str(&raw).unwrap_or_else(|_| json!({}));
    Ok(meta.get("uiAdaptations").cloned().unwrap_or_else(|| {
        json!({ "quickChips": [], "defaults": {}, "history": [] })
    }))
}

/// Inspects learned intents, unresolved friction hotspots, active UI adaptations, and actionable self-improvement suggestions.
pub fn inspect_evolution_state(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let intents = list_learned_intents(conn, book_id)?;
    let saved_ai_calls: i64 = intents.iter().map(|x| (x.hit_count - 1).max(0)).sum();
    let adaptations = read_ui_adaptations(conn, book_id)?;
    let existing_chips: Vec<String> = adaptations
        .get("quickChips")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|c| c.get("command").and_then(|v| v.as_str()).map(String::from))
                .collect()
        })
        .unwrap_or_default();

    let friction_rows = conn.query_json_rows(
        r#"SELECT kind, target_key, COUNT(*) AS cnt, MAX(detail_json) AS sample_detail
           FROM jm_friction_events
           WHERE book_id = ? AND resolved = 0
           GROUP BY kind, target_key
           ORDER BY cnt DESC LIMIT 12"#,
        &[book_id.into()],
    )?;

    let mut suggestions = Vec::new();

    // Suggestion 1: Promote high-frequency learned phrases into 1-tap quick chips
    for li in &intents {
        if li.hit_count >= 2 && !existing_chips.contains(&li.sample_phrase) {
            suggestions.push(json!({
                "id": format!("sug_chip_{}", li.id),
                "kind": "add_quick_chip",
                "title": format!("把常用指令「{}」变成首页一键按钮", li.sample_phrase),
                "reason": format!("你已经用过 {} 次同类句式，钉在输入框上方可 1 秒直达（0 Token）。", li.hit_count),
                "patch": {
                    "addChip": { "label": li.sample_phrase.chars().take(12).collect::<String>(), "command": li.sample_phrase }
                }
            }));
        }
    }

    // Suggestion 2: Friction-driven workflow / category / module synthesis suggestions
    for fr in &friction_rows {
        let kind = fr.get("kind").and_then(|v| v.as_str()).unwrap_or("");
        let target = fr.get("target_key").and_then(|v| v.as_str()).unwrap_or("");
        let cnt = fr.get("cnt").and_then(|v| v.as_i64()).unwrap_or(0);
        let detail: Value = fr
            .get("sample_detail")
            .and_then(|v| v.as_str())
            .and_then(|s| serde_json::from_str(s).ok())
            .unwrap_or_else(|| json!({}));

        if kind == "proposal_override" && cnt >= 2 {
            let new_acct = detail.get("expenseAccount").and_then(|v| v.as_str()).unwrap_or("8810");
            suggestions.push(json!({
                "id": format!("sug_override_{target}"),
                "kind": "set_default_preference",
                "title": format!("减少重复手改：将「{}」设为你的高频默认偏好", if target.is_empty() { new_acct } else { target }),
                "reason": format!("检测到你已连续 {cnt} 次手动修改同类卡片，应用后默认按你的习惯预填，随时可撤销。"),
                "frictionTarget": target,
                "patch": {
                    "setDefault": { "preferredExpenseAccount": new_acct }
                }
            }));
        } else if kind == "capability_gap" && !target.is_empty() {
            suggestions.push(json!({
                "id": format!("sug_synth_{}", &sha256_hex(target.as_bytes())[..8]),
                "kind": "synthesize_capsule",
                "title": format!("用 AI 为你生长专属功能模块：「{}」", target),
                "reason": "当前已装模块未覆盖该业务单据，可由 AI 定制专属功能模块并经本地校验验算后启用。",
                "prompt": target
            }));
        }
    }

    Ok(json!({
        "learnedIntents": intents,
        "savedAiCalls": saved_ai_calls,
        "frictionHotspots": friction_rows,
        "adaptations": adaptations,
        "suggestions": suggestions,
    }))
}

/// Applies or undoes a reversible UI / workflow adaptation stored in `books.metadata_json.uiAdaptations`.
pub fn apply_ui_adaptation(
    conn: &DbConn,
    book_id: &str,
    patch: &Value,
    undo: bool,
    device_id: &str,
    now_iso: &str,
) -> Result<Value, CoreError> {
    let raw = conn
        .query_string("SELECT metadata_json FROM books WHERE id = ?", &[book_id.into()])?
        .ok_or_else(|| CoreError::not_found("BOOK_NOT_FOUND", format!("book '{book_id}' not found")))?;
    let mut meta: Map<String, Value> = serde_json::from_str(&raw).unwrap_or_default();
    let cur = meta
        .get("uiAdaptations")
        .cloned()
        .unwrap_or_else(|| json!({ "quickChips": [], "defaults": {}, "history": [] }));
    let mut cur_obj = cur.as_object().cloned().unwrap_or_default();

    if undo {
        let mut hist = cur_obj
            .get("history")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        if let Some(prev) = hist.pop() {
            let mut restored = prev.as_object().cloned().unwrap_or_default();
            restored.insert("history".into(), Value::Array(hist));
            cur_obj = restored;
        }
    } else {
        let mut snapshot_no_hist = cur_obj.clone();
        snapshot_no_hist.remove("history");
        let mut hist = cur_obj
            .get("history")
            .and_then(|v| v.as_array())
            .cloned()
            .unwrap_or_default();
        hist.push(Value::Object(snapshot_no_hist));
        if hist.len() > 10 {
            hist.remove(0);
        }

        if let Some(chip) = patch.get("addChip") {
            let mut chips = cur_obj
                .get("quickChips")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default();
            let cmd = chip.get("command").and_then(|v| v.as_str()).unwrap_or("");
            if !cmd.is_empty() && !chips.iter().any(|c| c.get("command").and_then(|v| v.as_str()) == Some(cmd)) {
                chips.push(chip.clone());
            }
            cur_obj.insert("quickChips".into(), Value::Array(chips));
        }
        if let Some(rem) = patch.get("removeChipCommand").and_then(|v| v.as_str()) {
            let chips: Vec<Value> = cur_obj
                .get("quickChips")
                .and_then(|v| v.as_array())
                .cloned()
                .unwrap_or_default()
                .into_iter()
                .filter(|c| c.get("command").and_then(|v| v.as_str()) != Some(rem))
                .collect();
            cur_obj.insert("quickChips".into(), Value::Array(chips));
        }
        if let Some(defs) = patch.get("setDefault").and_then(|v| v.as_object()) {
            let mut dmap = cur_obj
                .get("defaults")
                .and_then(|v| v.as_object())
                .cloned()
                .unwrap_or_default();
            for (k, v) in defs {
                dmap.insert(k.clone(), v.clone());
            }
            cur_obj.insert("defaults".into(), Value::Object(dmap));
        }
        cur_obj.insert("history".into(), Value::Array(hist));

        if let Some(ft) = patch.get("resolveFrictionTarget").and_then(|v| v.as_str()) {
            let _ = conn.execute(
                "UPDATE jm_friction_events SET resolved = 1 WHERE book_id = ? AND target_key = ?",
                &[book_id.into(), ft.into()],
            );
        }
    }

    let updated_adapt = Value::Object(cur_obj);
    meta.insert("uiAdaptations".into(), updated_adapt.clone());
    conn.execute(
        "UPDATE books SET metadata_json = ?, updated_at = ? WHERE id = ?",
        &[Value::Object(meta).to_string().into(), now_iso.into(), book_id.into()],
    )?;
    record_entity_mutation(conn, book_id, "book", book_id, "upsert", device_id, now_iso)?;
    Ok(updated_adapt)
}

/// Exports a strictly zero-PII structural evolution digest for cloud collective evolution & RFC synthesis.
pub fn export_redacted_evolution_digest(conn: &DbConn, book_id: &str) -> Result<Value, CoreError> {
    let friction = conn.query_json_rows(
        r#"SELECT kind, COUNT(*) AS count
           FROM jm_friction_events
           WHERE book_id = ?
           GROUP BY kind"#,
        &[book_id.into()],
    )?;
    let gaps = conn.query_json_rows(
        r#"SELECT target_key, COUNT(*) AS count
           FROM jm_friction_events
           WHERE book_id = ? AND kind IN ('capability_gap', 'error_hit')
           GROUP BY target_key ORDER BY count DESC LIMIT 8"#,
        &[book_id.into()],
    )?;
    let intents = conn.query_json_rows(
        r#"SELECT tool_name, COUNT(*) AS rule_count, COALESCE(SUM(hit_count), 0) AS total_hits
           FROM jm_learned_intents
           WHERE book_id = ? AND active = 1
           GROUP BY tool_name"#,
        &[book_id.into()],
    )?;
    Ok(json!({
        "schema": "obb.evolution-digest/v1",
        "piiStripped": true,
        "frictionCounts": friction,
        "capabilitySignals": gaps,
        "distilledIntentStats": intents,
    }))
}
