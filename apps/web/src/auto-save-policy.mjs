// 用途：「Bibi 自动保存」边界设置（是否自动存、金额上限、涉及税务分类是否先问你），存在本机；直入账关卡读取它，设置页修改它。
const KEY = 'obb_autosave_policy_v1';
export const AUTOSAVE_HARD_MAX_CENTS = 100_000; // 硬上限：严格小于 $1,000.00，设置里只能调低
export const AUTOSAVE_DEFAULT_MAX_CENTS = 10_000; // 默认严格小于 $100.00（D-308 补充：JOSHUA 定，设置里可调到 $1,000 硬上限）
export const AUTOSAVE_LIMIT_CHOICES = [0, 10_000, 20_000, 50_000, 100_000]; // 0 = 全部先让我确认
// 报税时容易被追问的支出科目（与云端 L2 围栏同一份名单）：餐饮娱乐、差旅、车辆混用、个人
export const TAX_SENSITIVE_ACCOUNTS = new Set(['8523', '9200', '9281', '9945']);

let mem = null; // 无本地存储环境（测试、私密模式）时的内存兜底

export function getAutoSavePolicy() {
  let raw = mem;
  try { const st = globalThis.localStorage?.getItem(KEY); if (st) raw = JSON.parse(st); } catch { /* 读取失败用内存或默认 */ }
  const maxCents = Number.isFinite(raw?.maxCents) && raw.maxCents >= 0 ? Math.min(raw.maxCents, AUTOSAVE_HARD_MAX_CENTS) : AUTOSAVE_DEFAULT_MAX_CENTS;
  return { maxCents, taxGuard: raw?.taxGuard !== false };
}

export function setAutoSavePolicy(patch = {}) {
  const next = { ...getAutoSavePolicy(), ...patch };
  next.maxCents = Math.min(Math.max(0, Math.round(Number(next.maxCents) || 0)), AUTOSAVE_HARD_MAX_CENTS);
  mem = next;
  try { globalThis.localStorage?.setItem(KEY, JSON.stringify(next)); } catch { /* 私密模式只存内存 */ }
  return next;
}

export function resetAutoSavePolicyForTest() { mem = null; try { globalThis.localStorage?.removeItem(KEY); } catch { /* 忽略 */ } }
