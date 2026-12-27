//! 用途：wasm32-unknown-unknown 下为内置 SQLite 提供的时钟与随机数宿主钩子。
//! The five OS hooks `sqlite-wasm-rs` needs on `wasm32-unknown-unknown`, implemented in Rust
//! so the kernel module has **zero** host imports. Time comes from the host-set clock
//! (`obb_wasm_set_clock_ms`); randomness is a SplitMix64 stream seeded from that clock and a
//! counter. SQLite only uses randomness for temp names / rowid fallbacks, never for money.

use crate::oplog_sync::current_epoch_ms;
use crate::tools::common::civil_from_days;
use std::sync::atomic::{AtomicU64, Ordering};

static RNG_STATE: AtomicU64 = AtomicU64::new(0x9E37_79B9_7F4A_7C15);

fn next_u64() -> u64 {
    let seed = current_epoch_ms().wrapping_mul(0x2545_F491_4F6C_DD1D);
    let mut z = RNG_STATE
        .fetch_add(0x9E37_79B9_7F4A_7C15, Ordering::Relaxed)
        .wrapping_add(seed);
    z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
    z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
    z ^ (z >> 31)
}

unsafe fn fill(buf: *mut u8, len: usize) {
    let mut i = 0;
    while i < len {
        let bytes = next_u64().to_le_bytes();
        for b in bytes {
            if i >= len {
                break;
            }
            *buf.add(i) = b;
            i += 1;
        }
    }
}

#[no_mangle]
pub extern "C" fn rust_sqlite_wasm_host_sleep(_seconds: u64, _nanoseconds: u32) {}

#[no_mangle]
pub unsafe extern "C" fn rust_sqlite_wasm_host_random(buf: *mut u8, len: usize) -> usize {
    if !buf.is_null() {
        fill(buf, len);
    }
    len
}

#[no_mangle]
pub unsafe extern "C" fn rust_sqlite_wasm_host_epoch_timestamp_in_ms(out: *mut i64) -> i32 {
    if !out.is_null() {
        *out = current_epoch_ms() as i64;
    }
    0
}

#[no_mangle]
pub unsafe extern "C" fn rust_sqlite_wasm_host_fill_entropy(buf: *mut u8, len: usize) -> i32 {
    if !buf.is_null() {
        fill(buf, len);
    }
    0
}

#[repr(C)]
pub struct LocalTime {
    year: i32,
    month: i32,
    day: i32,
    hour: i32,
    minute: i32,
    second: i32,
    weekday: i32,
    yearday: i32,
    is_dst: i32,
    utc_offset_seconds: i32,
}

/// UTC only (the kernel stores ISO-8601 UTC timestamps; local presentation is the UI's job).
#[no_mangle]
pub unsafe extern "C" fn rust_sqlite_wasm_host_localtime(unix_seconds: i64, out: *mut LocalTime) -> i32 {
    if out.is_null() {
        return 2;
    }
    let days = unix_seconds.div_euclid(86_400);
    let rem = unix_seconds.rem_euclid(86_400);
    let (y, m, d) = civil_from_days(days);
    let (y0, _, _) = civil_from_days(days);
    let jan1 = crate::tools::common::days_from_civil(y0, 1, 1);
    *out = LocalTime {
        year: y as i32,
        month: m as i32 - 1,
        day: d as i32,
        hour: (rem / 3600) as i32,
        minute: ((rem % 3600) / 60) as i32,
        second: (rem % 60) as i32,
        weekday: ((days + 4).rem_euclid(7)) as i32,
        yearday: (days - jan1) as i32,
        is_dst: 0,
        utc_offset_seconds: 0,
    };
    0
}
