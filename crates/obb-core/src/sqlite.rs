//! 用途：零第三方 Rust 依赖的 libsqlite3 安全封装（兼容 Native、Android 与 WASM）。
//! Minimal, memory-safe wrapper over `libsqlite3` (Native system lib, Android `exsqlite3_*`, WASM: bundled `sqlite-wasm-rs`).
//!
//! Includes `in_savepoint(name, commit, f)` so `dry_run` proposals can execute real SQLite constraints
//! and triggers inside a savepoint and deterministically roll back with zero persisted mutations.

use crate::errors::CoreError;
use serde_json::{Map, Number, Value};
#[cfg(not(target_arch = "wasm32"))]
use std::ffi::c_double;
use std::ffi::{c_char, c_int, c_void, CStr, CString};
use std::ptr;

const SQLITE_OK: c_int = 0;
const SQLITE_ROW: c_int = 100;
const SQLITE_DONE: c_int = 101;

const SQLITE_OPEN_READWRITE: c_int = 0x00000002;
const SQLITE_OPEN_CREATE: c_int = 0x00000004;
const SQLITE_OPEN_FULLMUTEX: c_int = 0x00010000;

const SQLITE_INTEGER: c_int = 1;
const SQLITE_FLOAT: c_int = 2;
const SQLITE_TEXT: c_int = 3;
const SQLITE_BLOB: c_int = 4;
const SQLITE_NULL: c_int = 5;

#[cfg(not(target_arch = "wasm32"))]
#[repr(C)]
pub struct sqlite3 {
    _priv: [u8; 0],
}

#[cfg(not(target_arch = "wasm32"))]
#[repr(C)]
pub struct sqlite3_stmt {
    _priv: [u8; 0],
}

// WASM: SQLite is compiled into the module itself (sqlite-wasm-rs, in-memory VFS) and its
// five OS hooks are implemented in Rust (`crate::wasm_host`), so the .wasm has zero imports
// and runs identically in browsers, Node and Cloudflare Workers.
#[cfg(target_arch = "wasm32")]
pub use sqlite_wasm_rs::{
    sqlite3, sqlite3_bind_double, sqlite3_bind_int64, sqlite3_bind_null, sqlite3_bind_text,
    sqlite3_busy_timeout, sqlite3_changes, sqlite3_column_bytes,
    sqlite3_column_count, sqlite3_column_double, sqlite3_column_int64, sqlite3_column_name,
    sqlite3_column_text, sqlite3_column_type, sqlite3_errmsg, sqlite3_exec, sqlite3_finalize,
    sqlite3_deserialize, sqlite3_free, sqlite3_malloc64, sqlite3_open_v2, sqlite3_prepare_v2,
    sqlite3_progress_handler, sqlite3_serialize, sqlite3_step, sqlite3_stmt,
};

#[cfg(target_arch = "wasm32")]
unsafe fn sqlite3_close_v2(db: *mut sqlite3) -> c_int {
    sqlite_wasm_rs::sqlite3_close(db)
}

// 步数上限用的进度回调：WASM 用内置 SQLite；iOS/macOS/Linux 用系统 libsqlite3；Android 的 exsqlite3_* 垫片未必导出它，不挂上限。
#[cfg(all(not(target_arch = "wasm32"), not(target_os = "android")))]
#[cfg_attr(any(target_os = "macos", target_os = "ios", target_os = "linux"), link(name = "sqlite3"))]
extern "C" {
    fn sqlite3_progress_handler(
        db: *mut sqlite3,
        n: c_int,
        cb: Option<unsafe extern "C" fn(*mut c_void) -> c_int>,
        arg: *mut c_void,
    );
}

type SqliteDestructor = Option<unsafe extern "C" fn(*mut c_void)>;

fn sqlite_transient() -> SqliteDestructor {
    unsafe { std::mem::transmute::<isize, SqliteDestructor>(-1isize) }
}

macro_rules! sqlite_extern {
    ($(fn $name:ident($($arg:ident : $ty:ty),* $(,)?) $(-> $ret:ty)?;)*) => {
        #[cfg(not(target_arch = "wasm32"))]
        #[cfg_attr(
            any(target_os = "macos", target_os = "ios", target_os = "linux"),
            link(name = "sqlite3")
        )]
        extern "C" {
            $(
                #[cfg_attr(target_os = "android", link_name = concat!("ex", stringify!($name)))]
                fn $name($($arg : $ty),*) $(-> $ret)?;
            )*
        }
    };
}

sqlite_extern! {
    fn sqlite3_open_v2(
        filename: *const c_char,
        pp_db: *mut *mut sqlite3,
        flags: c_int,
        z_vfs: *const c_char,
    ) -> c_int;
    fn sqlite3_close_v2(db: *mut sqlite3) -> c_int;
    fn sqlite3_errmsg(db: *mut sqlite3) -> *const c_char;
    fn sqlite3_busy_timeout(db: *mut sqlite3, ms: c_int) -> c_int;
    fn sqlite3_exec(
        db: *mut sqlite3,
        sql: *const c_char,
        callback: Option<unsafe extern "C" fn(*mut c_void, c_int, *mut *mut c_char, *mut *mut c_char) -> c_int>,
        arg: *mut c_void,
        errmsg: *mut *mut c_char,
    ) -> c_int;
    fn sqlite3_free(ptr: *mut c_void);
    fn sqlite3_prepare_v2(
        db: *mut sqlite3,
        z_sql: *const c_char,
        n_byte: c_int,
        pp_stmt: *mut *mut sqlite3_stmt,
        pz_tail: *mut *const c_char,
    ) -> c_int;
    fn sqlite3_step(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_finalize(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_column_count(stmt: *mut sqlite3_stmt) -> c_int;
    fn sqlite3_column_name(stmt: *mut sqlite3_stmt, n: c_int) -> *const c_char;
    fn sqlite3_column_type(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
    fn sqlite3_column_int64(stmt: *mut sqlite3_stmt, i_col: c_int) -> i64;
    fn sqlite3_column_double(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_double;
    fn sqlite3_column_text(stmt: *mut sqlite3_stmt, i_col: c_int) -> *const u8;
    fn sqlite3_column_bytes(stmt: *mut sqlite3_stmt, i_col: c_int) -> c_int;
    fn sqlite3_bind_null(stmt: *mut sqlite3_stmt, idx: c_int) -> c_int;
    fn sqlite3_bind_int64(stmt: *mut sqlite3_stmt, idx: c_int, val: i64) -> c_int;
    fn sqlite3_bind_double(stmt: *mut sqlite3_stmt, idx: c_int, val: c_double) -> c_int;
    fn sqlite3_bind_text(
        stmt: *mut sqlite3_stmt,
        idx: c_int,
        val: *const c_char,
        n: c_int,
        destructor: SqliteDestructor,
    ) -> c_int;
    fn sqlite3_changes(db: *mut sqlite3) -> c_int;
    fn sqlite3_serialize(
        db: *mut sqlite3,
        z_schema: *const c_char,
        pi_size: *mut i64,
        m_flags: std::ffi::c_uint,
    ) -> *mut u8;
    fn sqlite3_deserialize(
        db: *mut sqlite3,
        z_schema: *const c_char,
        p_data: *mut u8,
        sz_db: i64,
        sz_buf: i64,
        m_flags: std::ffi::c_uint,
    ) -> c_int;
    fn sqlite3_malloc64(n: u64) -> *mut c_void;
}

#[derive(Debug, Clone)]
pub enum SqlParam {
    Null,
    Int(i64),
    Float(f64),
    Text(String),
}

impl From<&str> for SqlParam {
    fn from(s: &str) -> Self {
        Self::Text(s.to_string())
    }
}
impl From<String> for SqlParam {
    fn from(s: String) -> Self {
        Self::Text(s)
    }
}
impl From<Option<String>> for SqlParam {
    fn from(v: Option<String>) -> Self {
        match v {
            Some(s) => Self::Text(s),
            None => Self::Null,
        }
    }
}
impl From<Option<&str>> for SqlParam {
    fn from(v: Option<&str>) -> Self {
        match v {
            Some(s) => Self::Text(s.to_string()),
            None => Self::Null,
        }
    }
}
impl From<i64> for SqlParam {
    fn from(v: i64) -> Self {
        Self::Int(v)
    }
}
impl From<Option<i64>> for SqlParam {
    fn from(v: Option<i64>) -> Self {
        match v {
            Some(n) => Self::Int(n),
            None => Self::Null,
        }
    }
}
impl From<f64> for SqlParam {
    fn from(v: f64) -> Self {
        Self::Float(v)
    }
}
impl From<Option<f64>> for SqlParam {
    fn from(v: Option<f64>) -> Self {
        match v {
            Some(n) => Self::Float(n),
            None => Self::Null,
        }
    }
}
impl From<bool> for SqlParam {
    fn from(b: bool) -> Self {
        Self::Int(if b { 1 } else { 0 })
    }
}

pub struct DbConn {
    raw: *mut sqlite3,
    /// Open transaction / savepoint depth: nested `in_transaction` calls become savepoints.
    depth: std::cell::Cell<u32>,
}

unsafe impl Send for DbConn {}

impl Drop for DbConn {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe {
                sqlite3_close_v2(self.raw);
            }
            self.raw = ptr::null_mut();
        }
    }
}

impl DbConn {
    pub fn open(path: &str) -> Result<Self, CoreError> {
        let c_path =
            CString::new(path).map_err(|e| CoreError::invalid_input(format!("invalid db path: {e}")))?;
        let mut db: *mut sqlite3 = ptr::null_mut();
        let rc = unsafe {
            sqlite3_open_v2(
                c_path.as_ptr(),
                &mut db,
                SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE | SQLITE_OPEN_FULLMUTEX,
                ptr::null(),
            )
        };
        if rc != SQLITE_OK || db.is_null() {
            let msg = if db.is_null() {
                format!("sqlite3_open_v2 failed ({rc})")
            } else {
                let err = unsafe { CStr::from_ptr(sqlite3_errmsg(db)).to_string_lossy().into_owned() };
                unsafe { sqlite3_close_v2(db) };
                err
            };
            return Err(CoreError::from_sqlite_err(msg));
        }
        unsafe {
            sqlite3_busy_timeout(db, 5000);
        }
        let conn = Self { raw: db, depth: std::cell::Cell::new(0) };
        conn.exec_batch("PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON;")?;
        Ok(conn)
    }

    pub fn open_in_memory() -> Result<Self, CoreError> {
        Self::open(":memory:")
    }

    /// Whole-database snapshot (SQLite file format bytes) for browser storage / cloud backup.
    pub fn serialize(&self) -> Result<Vec<u8>, CoreError> {
        let mut size: i64 = 0;
        let p = unsafe { sqlite3_serialize(self.raw, c"main".as_ptr(), &mut size, 0) };
        if p.is_null() {
            return Err(CoreError::new("SQLITE_ERROR", "sqlite3_serialize failed"));
        }
        let out = unsafe { std::slice::from_raw_parts(p, size as usize).to_vec() };
        unsafe { sqlite3_free(p as *mut c_void) };
        Ok(out)
    }

    /// Replaces the `main` database with `bytes` (produced by [`DbConn::serialize`]).
    /// The connection becomes memory-backed and resizable.
    pub fn deserialize(&self, bytes: &[u8]) -> Result<(), CoreError> {
        if bytes.len() < 100 || &bytes[..16] != b"SQLite format 3\0" {
            return Err(CoreError::invalid_input("not a SQLite database image"));
        }
        let len = bytes.len() as i64;
        let buf = unsafe { sqlite3_malloc64(bytes.len() as u64) } as *mut u8;
        if buf.is_null() {
            return Err(CoreError::new("SQLITE_NOMEM", "sqlite3_malloc64 failed"));
        }
        unsafe { std::ptr::copy_nonoverlapping(bytes.as_ptr(), buf, bytes.len()) };
        // SQLITE_DESERIALIZE_FREEONCLOSE (1) | SQLITE_DESERIALIZE_RESIZEABLE (2)
        let rc = unsafe { sqlite3_deserialize(self.raw, c"main".as_ptr(), buf, len, len, 1 | 2) };
        if rc != SQLITE_OK {
            return Err(CoreError::from_sqlite_err(self.last_error()));
        }
        Ok(())
    }

    fn last_error(&self) -> String {
        unsafe {
            let p = sqlite3_errmsg(self.raw);
            if p.is_null() {
                "unknown sqlite error".to_string()
            } else {
                CStr::from_ptr(p).to_string_lossy().into_owned()
            }
        }
    }

    pub fn exec_batch(&self, sql: &str) -> Result<(), CoreError> {
        let c_sql =
            CString::new(sql).map_err(|e| CoreError::invalid_input(format!("sql nul byte: {e}")))?;
        let mut err_ptr: *mut c_char = ptr::null_mut();
        let rc =
            unsafe { sqlite3_exec(self.raw, c_sql.as_ptr(), None, ptr::null_mut(), &mut err_ptr) };
        if rc != SQLITE_OK {
            let msg = if !err_ptr.is_null() {
                let s = unsafe { CStr::from_ptr(err_ptr).to_string_lossy().into_owned() };
                unsafe { sqlite3_free(err_ptr as *mut c_void) };
                s
            } else {
                self.last_error()
            };
            return Err(CoreError::from_sqlite_err(format!(
                "SQLite exec error ({rc}): {msg}"
            )));
        }
        Ok(())
    }

    pub fn execute(&self, sql: &str, params: &[SqlParam]) -> Result<usize, CoreError> {
        let stmt = self.prepare_and_bind(sql, params)?;
        let rc = unsafe { sqlite3_step(stmt.raw) };
        if rc != SQLITE_DONE && rc != SQLITE_ROW {
            return Err(CoreError::from_sqlite_err(format!(
                "SQLite step error ({rc}): {}",
                self.last_error()
            )));
        }
        let changed = unsafe { sqlite3_changes(self.raw) };
        Ok(changed.max(0) as usize)
    }

    pub fn query_json_rows(
        &self,
        sql: &str,
        params: &[SqlParam],
    ) -> Result<Vec<Map<String, Value>>, CoreError> {
        let stmt = self.prepare_and_bind(sql, params)?;
        let col_count = unsafe { sqlite3_column_count(stmt.raw) };
        let mut col_names = Vec::with_capacity(col_count as usize);
        for i in 0..col_count {
            let name_ptr = unsafe { sqlite3_column_name(stmt.raw, i) };
            let name = if name_ptr.is_null() {
                format!("col_{i}")
            } else {
                unsafe { CStr::from_ptr(name_ptr).to_string_lossy().into_owned() }
            };
            col_names.push(name);
        }

        let mut rows = Vec::new();
        loop {
            let rc = unsafe { sqlite3_step(stmt.raw) };
            if rc == SQLITE_DONE {
                break;
            }
            if rc != SQLITE_ROW {
                return Err(CoreError::from_sqlite_err(format!(
                    "SQLite query step error ({rc}): {}",
                    self.last_error()
                )));
            }
            let mut row = Map::with_capacity(col_count as usize);
            for i in 0..col_count {
                let col_type = unsafe { sqlite3_column_type(stmt.raw, i) };
                let val = match col_type {
                    SQLITE_NULL => Value::Null,
                    SQLITE_INTEGER => {
                        let v = unsafe { sqlite3_column_int64(stmt.raw, i) };
                        Value::Number(Number::from(v))
                    }
                    SQLITE_FLOAT => {
                        let v = unsafe { sqlite3_column_double(stmt.raw, i) };
                        Number::from_f64(v).map(Value::Number).unwrap_or(Value::Null)
                    }
                    SQLITE_TEXT | SQLITE_BLOB => {
                        let ptr = unsafe { sqlite3_column_text(stmt.raw, i) };
                        let len = unsafe { sqlite3_column_bytes(stmt.raw, i) };
                        if ptr.is_null() || len <= 0 {
                            Value::String(String::new())
                        } else {
                            let slice = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
                            Value::String(String::from_utf8_lossy(slice).into_owned())
                        }
                    }
                    _ => Value::Null,
                };
                row.insert(col_names[i as usize].clone(), val);
            }
            rows.push(row);
        }
        Ok(rows)
    }

    pub fn query_i64(&self, sql: &str, params: &[SqlParam]) -> Result<Option<i64>, CoreError> {
        let stmt = self.prepare_and_bind(sql, params)?;
        let rc = unsafe { sqlite3_step(stmt.raw) };
        if rc == SQLITE_DONE {
            return Ok(None);
        }
        if rc != SQLITE_ROW {
            return Err(CoreError::from_sqlite_err(format!(
                "SQLite query_i64 error ({rc}): {}",
                self.last_error()
            )));
        }
        if unsafe { sqlite3_column_type(stmt.raw, 0) } == SQLITE_NULL {
            return Ok(None);
        }
        Ok(Some(unsafe { sqlite3_column_int64(stmt.raw, 0) }))
    }

    pub fn query_f64(&self, sql: &str, params: &[SqlParam]) -> Result<Option<f64>, CoreError> {
        let stmt = self.prepare_and_bind(sql, params)?;
        let rc = unsafe { sqlite3_step(stmt.raw) };
        if rc == SQLITE_DONE {
            return Ok(None);
        }
        if rc != SQLITE_ROW {
            return Err(CoreError::from_sqlite_err(format!(
                "SQLite query_f64 error ({rc}): {}",
                self.last_error()
            )));
        }
        if unsafe { sqlite3_column_type(stmt.raw, 0) } == SQLITE_NULL {
            return Ok(None);
        }
        Ok(Some(unsafe { sqlite3_column_double(stmt.raw, 0) }))
    }

    pub fn query_string(&self, sql: &str, params: &[SqlParam]) -> Result<Option<String>, CoreError> {
        let stmt = self.prepare_and_bind(sql, params)?;
        let rc = unsafe { sqlite3_step(stmt.raw) };
        if rc == SQLITE_DONE {
            return Ok(None);
        }
        if rc != SQLITE_ROW {
            return Err(CoreError::from_sqlite_err(format!(
                "SQLite query_string error ({rc}): {}",
                self.last_error()
            )));
        }
        if unsafe { sqlite3_column_type(stmt.raw, 0) } == SQLITE_NULL {
            return Ok(None);
        }
        let ptr = unsafe { sqlite3_column_text(stmt.raw, 0) };
        let len = unsafe { sqlite3_column_bytes(stmt.raw, 0) };
        if ptr.is_null() || len <= 0 {
            return Ok(Some(String::new()));
        }
        let slice = unsafe { std::slice::from_raw_parts(ptr, len as usize) };
        Ok(Some(String::from_utf8_lossy(slice).into_owned()))
    }

    pub fn in_transaction<T, F>(&self, f: F) -> Result<T, CoreError>
    where
        F: FnOnce(&Self) -> Result<T, CoreError>,
    {
        if self.depth.get() > 0 {
            // Already inside a transaction or savepoint: nest as a committing savepoint.
            let name = format!("obb_nested_{}", self.depth.get());
            return self.in_savepoint(&name, true, f);
        }
        self.exec_batch("BEGIN IMMEDIATE TRANSACTION;")?;
        self.depth.set(self.depth.get() + 1);
        let res = f(self);
        self.depth.set(self.depth.get() - 1);
        match res {
            Ok(val) => {
                self.exec_batch("COMMIT;")?;
                Ok(val)
            }
            Err(err) => {
                let _ = self.exec_batch("ROLLBACK;");
                Err(err)
            }
        }
    }

    /// 给 `f` 里的查询加「虚拟机步数预算」：每 1000 条 VM 指令回调一次，累计超过 `max_ticks` 次就中断查询
    /// （递归 CTE 死循环、超大笛卡尔积不会卡死内核）。中断后查询返回 SQLITE_INTERRUPT 错误；Android 垫片不支持时原样执行。
    pub fn with_step_budget<T>(&self, max_ticks: u32, f: impl FnOnce(&Self) -> Result<T, CoreError>) -> Result<T, CoreError> {
        #[cfg(not(all(target_os = "android", not(target_arch = "wasm32"))))]
        {
            unsafe extern "C" fn tick(arg: *mut c_void) -> c_int {
                let left = &*(arg as *const std::cell::Cell<u32>);
                if left.get() == 0 {
                    return 1;
                }
                left.set(left.get() - 1);
                0
            }
            let left = std::cell::Cell::new(max_ticks);
            unsafe { sqlite3_progress_handler(self.raw, 1000, Some(tick), &left as *const _ as *mut c_void) };
            let res = f(self);
            unsafe { sqlite3_progress_handler(self.raw, 0, None, ptr::null_mut()) };
            res
        }
        #[cfg(all(target_os = "android", not(target_arch = "wasm32")))]
        {
            let _ = max_ticks;
            f(self)
        }
    }

    /// Executes `f` inside a named SQLite savepoint.
    /// When `commit == false` (`dry_run`), unconditionally rolls back before returning so zero
    /// rows are persisted even on success, while verifying real SQLite `STRICT` and trigger constraints.
    pub fn in_savepoint<T, F>(&self, name: &str, commit: bool, f: F) -> Result<T, CoreError>
    where
        F: FnOnce(&Self) -> Result<T, CoreError>,
    {
        if !name
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_')
            || name.is_empty()
        {
            return Err(CoreError::invalid_input("invalid savepoint identifier"));
        }
        self.exec_batch(&format!("SAVEPOINT {name};"))?;
        self.depth.set(self.depth.get() + 1);
        let res = f(self);
        self.depth.set(self.depth.get() - 1);
        match (res, commit) {
            (Ok(val), true) => {
                self.exec_batch(&format!("RELEASE SAVEPOINT {name};"))?;
                Ok(val)
            }
            (Ok(val), false) => {
                let _ = self.exec_batch(&format!("ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name};"));
                Ok(val)
            }
            (Err(err), _) => {
                let _ = self.exec_batch(&format!("ROLLBACK TO SAVEPOINT {name}; RELEASE SAVEPOINT {name};"));
                Err(err)
            }
        }
    }

    fn prepare_and_bind(&self, sql: &str, params: &[SqlParam]) -> Result<StmtGuard, CoreError> {
        let c_sql =
            CString::new(sql).map_err(|e| CoreError::invalid_input(format!("sql nul byte: {e}")))?;
        let mut raw_stmt: *mut sqlite3_stmt = ptr::null_mut();
        let rc = unsafe {
            sqlite3_prepare_v2(
                self.raw,
                c_sql.as_ptr(),
                c_sql.as_bytes().len() as c_int,
                &mut raw_stmt,
                ptr::null_mut(),
            )
        };
        if rc != SQLITE_OK || raw_stmt.is_null() {
            return Err(CoreError::from_sqlite_err(format!(
                "SQLite prepare error ({rc}) on `{sql}`: {}",
                self.last_error()
            )));
        }
        let stmt = StmtGuard { raw: raw_stmt };
        for (idx, param) in params.iter().enumerate() {
            let bind_idx = (idx + 1) as c_int;
            let brc = unsafe {
                match param {
                    SqlParam::Null => sqlite3_bind_null(stmt.raw, bind_idx),
                    SqlParam::Int(v) => sqlite3_bind_int64(stmt.raw, bind_idx, *v),
                    SqlParam::Float(v) => sqlite3_bind_double(stmt.raw, bind_idx, *v),
                    SqlParam::Text(s) => sqlite3_bind_text(
                        stmt.raw,
                        bind_idx,
                        s.as_ptr() as *const c_char,
                        s.len() as c_int,
                        sqlite_transient(),
                    ),
                }
            };
            if brc != SQLITE_OK {
                return Err(CoreError::from_sqlite_err(format!(
                    "SQLite bind error ({brc}) at ?{bind_idx}: {}",
                    self.last_error()
                )));
            }
        }
        Ok(stmt)
    }
}

struct StmtGuard {
    raw: *mut sqlite3_stmt,
}

impl Drop for StmtGuard {
    fn drop(&mut self) {
        if !self.raw.is_null() {
            unsafe {
                sqlite3_finalize(self.raw);
            }
        }
    }
}
