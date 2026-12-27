//! 用途：C ABI（iOS/Android 原生壳）与 WASM（网页/Worker）跨语言内存与 RPC 导出桥。
//! Foreign Function Interfaces:
//! 1. C-ABI (`obb_core_invoke` / `obb_core_free_string`) for iOS / macOS
//! 2. Raw JNI (`Java_com_openbizbooks_app_core_ObbCore_nativeInvoke`) for Android
//! 3. Linear-Memory WASM ABI (`obb_wasm_alloc` / `obb_wasm_dealloc` / `obb_wasm_invoke` / `obb_wasm_set_clock_ms`)
//!    for Web/PWA (`apps/web`) and Cloudflare Worker Remote MCP (`workers/obb-cloud`).

use crate::ai_proposals::CallerOrigin;
use crate::oplog_sync::set_wasm_clock_ms;
use crate::rpc::invoke_json;
use std::ffi::{c_char, CStr, CString};

/// 宿主绑定身份（P0-6）：`identity_json` 是 CallerOrigin JSON
/// （`{"type":"in_app_owner","actor_id":"..."}` 或
/// `{"type":"external_mcp","client_id":"..."}`）。绑定为外部后是天花板，
/// 参数自报 owner 不能升级；只能收紧不能放松。返回 0 成功、1 解析失败。
fn bind_host_identity(identity_json: &str) -> i32 {
    match serde_json::from_str::<CallerOrigin>(identity_json) {
        Ok(caller) => {
            crate::rpc_gate::set_host_identity(caller);
            0
        }
        Err(_) => 1,
    }
}

/// # Safety
/// `identity_json_ptr` must be NULL or a valid NUL-terminated UTF-8 pointer.
#[no_mangle]
pub unsafe extern "C" fn obb_core_set_host_identity(identity_json_ptr: *const c_char) -> i32 {
    if identity_json_ptr.is_null() {
        return 1;
    }
    match CStr::from_ptr(identity_json_ptr).to_str() {
        Ok(s) => bind_host_identity(s),
        Err(_) => 1,
    }
}

/// # Safety
/// `db_path_ptr` may be NULL (for stateless calls) or a valid NUL-terminated UTF-8 pointer.
/// `request_json_ptr` must be NULL or a valid NUL-terminated UTF-8 pointer.
#[no_mangle]
pub unsafe extern "C" fn obb_core_invoke(
    db_path_ptr: *const c_char,
    request_json_ptr: *const c_char,
) -> *mut c_char {
    let db_path = if db_path_ptr.is_null() {
        None
    } else {
        CStr::from_ptr(db_path_ptr).to_str().ok()
    };

    let req_json = if request_json_ptr.is_null() {
        "{}"
    } else {
        CStr::from_ptr(request_json_ptr).to_str().unwrap_or("{}")
    };

    let response = invoke_json(db_path, req_json);
    CString::new(response)
        .unwrap_or_else(|_| CString::new("{\"ok\":false,\"error\":\"nul byte in response\"}").unwrap())
        .into_raw()
}

/// # Safety
/// `ptr` must have been returned by `obb_core_invoke` and not previously freed.
#[no_mangle]
pub unsafe extern "C" fn obb_core_free_string(ptr: *mut c_char) {
    if !ptr.is_null() {
        drop(CString::from_raw(ptr));
    }
}

// ---------------------------------------------------------------------------
// Linear-Memory WASM ABI (zero `wasm-bindgen` runtime tax)
// ---------------------------------------------------------------------------

#[no_mangle]
pub extern "C" fn obb_wasm_alloc(len: usize) -> *mut u8 {
    if len == 0 {
        return std::ptr::null_mut();
    }
    let mut buf = vec![0u8; len];
    let ptr = buf.as_mut_ptr();
    std::mem::forget(buf);
    ptr
}

/// # Safety
/// `ptr` and `len` must match an allocation returned by `obb_wasm_alloc` or `obb_wasm_invoke`.
#[no_mangle]
pub unsafe extern "C" fn obb_wasm_dealloc(ptr: *mut u8, len: usize) {
    if !ptr.is_null() && len > 0 {
        drop(Vec::from_raw_parts(ptr, len, len));
    }
}

/// Exports the database `db_ptr..+db_len` (path) as SQLite bytes; length in `*out_len_ptr`
/// (0 on error). Release with `obb_wasm_dealloc`.
///
/// # Safety
/// Pointers must be valid for the given lengths.
#[no_mangle]
pub unsafe extern "C" fn obb_wasm_export_db(db_ptr: *const u8, db_len: usize, out_len_ptr: *mut usize) -> *mut u8 {
    let path = std::str::from_utf8(std::slice::from_raw_parts(db_ptr, db_len)).unwrap_or("");
    let mut bytes = crate::rpc::export_db(path).unwrap_or_default();
    bytes.shrink_to_fit();
    let len = bytes.len();
    let ptr = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    if !out_len_ptr.is_null() {
        *out_len_ptr = len;
    }
    ptr
}

/// Imports SQLite bytes into the database at path `db_ptr..+db_len`. Returns 0 on success.
///
/// # Safety
/// Pointers must be valid for the given lengths.
#[no_mangle]
pub unsafe extern "C" fn obb_wasm_import_db(db_ptr: *const u8, db_len: usize, data_ptr: *const u8, data_len: usize) -> i32 {
    let path = std::str::from_utf8(std::slice::from_raw_parts(db_ptr, db_len)).unwrap_or("");
    let data = std::slice::from_raw_parts(data_ptr, data_len);
    match crate::rpc::import_db(path, data) {
        Ok(()) => 0,
        Err(_) => 1,
    }
}

#[no_mangle]
pub extern "C" fn obb_wasm_set_clock_ms(ms: u64) {
    set_wasm_clock_ms(ms);
}

/// WASM 宿主绑定身份（P0-6），语义见 `obb_core_set_host_identity`。
///
/// # Safety
/// Pointers must be valid for the given lengths.
#[no_mangle]
pub unsafe extern "C" fn obb_wasm_set_host_identity(ptr: *const u8, len: usize) -> i32 {
    if ptr.is_null() || len == 0 {
        return 1;
    }
    let slice = std::slice::from_raw_parts(ptr, len);
    match std::str::from_utf8(slice) {
        Ok(s) => bind_host_identity(s),
        Err(_) => 1,
    }
}

/// Invokes the core from a WASM host without CString NUL-terminator overhead.
/// Writes the returned byte length into `*out_len_ptr` and returns a pointer
/// that the host must later release via `obb_wasm_dealloc(ptr, out_len)`.
///
/// # Safety
/// `db_ptr`..`db_ptr+db_len`, `req_ptr`..`req_ptr+req_len`, and `out_len_ptr` must be valid when non-null.
#[no_mangle]
pub unsafe extern "C" fn obb_wasm_invoke(
    db_ptr: *const u8,
    db_len: usize,
    req_ptr: *const u8,
    req_len: usize,
    out_len_ptr: *mut usize,
) -> *mut u8 {
    let db_path = if db_ptr.is_null() || db_len == 0 {
        None
    } else {
        let slice = std::slice::from_raw_parts(db_ptr, db_len);
        std::str::from_utf8(slice).ok()
    };

    let req_json = if req_ptr.is_null() || req_len == 0 {
        "{}"
    } else {
        let slice = std::slice::from_raw_parts(req_ptr, req_len);
        std::str::from_utf8(slice).unwrap_or("{}")
    };

    let mut bytes = invoke_json(db_path, req_json).into_bytes();
    bytes.shrink_to_fit();
    let out_len = bytes.len();
    let ptr = bytes.as_mut_ptr();
    std::mem::forget(bytes);
    if !out_len_ptr.is_null() {
        *out_len_ptr = out_len;
    }
    ptr
}

// ---------------------------------------------------------------------------
// Minimal Raw JNI Entrypoint for Android (`com.openbizbooks.app.core.ObbCore`)
// ---------------------------------------------------------------------------

#[cfg(any(target_os = "android", target_os = "macos", target_os = "linux"))]
mod android_jni {
    use super::*;
    use std::ffi::c_void;

    #[repr(C)]
    pub struct JNINativeInterface {
        _reserved: [*const c_void; 167],
        pub new_string_utf:
            unsafe extern "C" fn(*mut *const JNINativeInterface, *const c_char) -> *mut c_void,
        _reserved2: *const c_void,
        pub get_string_utf_chars:
            unsafe extern "C" fn(*mut *const JNINativeInterface, *mut c_void, *mut u8) -> *const c_char,
        pub release_string_utf_chars:
            unsafe extern "C" fn(*mut *const JNINativeInterface, *mut c_void, *const c_char),
    }

    pub type JNIEnv = *mut *const JNINativeInterface;

    unsafe fn jstring_to_rust(env: JNIEnv, jstr: *mut c_void) -> Option<String> {
        if jstr.is_null() {
            return None;
        }
        let fns = *env;
        let ptr = ((*fns).get_string_utf_chars)(env, jstr, std::ptr::null_mut());
        if ptr.is_null() {
            return None;
        }
        let owned = CStr::from_ptr(ptr).to_string_lossy().into_owned();
        ((*fns).release_string_utf_chars)(env, jstr, ptr);
        Some(owned)
    }

    /// # Safety
    /// Called by JVM JNI runtime following standard JNI ABI.
    #[no_mangle]
    pub unsafe extern "C" fn Java_com_openbizbooks_app_core_ObbCore_nativeInvoke(
        env: JNIEnv,
        _class: *mut c_void,
        j_db_path: *mut c_void,
        j_request_json: *mut c_void,
    ) -> *mut c_void {
        let db_path = jstring_to_rust(env, j_db_path);
        let req_json = jstring_to_rust(env, j_request_json).unwrap_or_else(|| "{}".to_string());
        let resp = invoke_json(db_path.as_deref(), &req_json);
        let c_resp =
            CString::new(resp).unwrap_or_else(|_| CString::new("{\"ok\":false}").unwrap());
        let fns = *env;
        ((*fns).new_string_utf)(env, c_resp.as_ptr())
    }
}
