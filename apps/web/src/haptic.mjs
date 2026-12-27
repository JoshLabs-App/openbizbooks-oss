// 用途：触感反馈统一入口（原生 obbHaptic 桥优先，其次 Android 振动，iOS 网页静默）；只在选中/切换/成功/失败时用。
// 只在「选中 / 切换 / 成功 / 失败」这几类时刻用，不要滥用。
const KINDS = { select: 8, tap: 12, success: [10, 40, 10], warn: [20, 60, 20] };
export function haptic(kind = 'tap') {
  try {
    const bridge = globalThis.webkit?.messageHandlers?.obbHaptic;
    if (bridge) { bridge.postMessage(kind); return; }
    if (typeof navigator !== 'undefined' && navigator.vibrate) navigator.vibrate(KINDS[kind] ?? 10);
  } catch { /* 无触感能力时静默 */ }
}
