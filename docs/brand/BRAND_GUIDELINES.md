# OpenBizBooks 品牌标志使用规范（Balanced Ledger Seal · 圆衡账印）

> **定稿标志**：Balanced Ledger Seal（圆衡账印），于 2026-12-06 正式启用，全仓替代旧版 `concept-01-open-b` 与 `muse-icon-*` 官网/桌面图标资产。

## 一、 设计理念

- **开放双括号 `[ ]`**：代表 **Open**（开放协议、Remote MCP、账本透明可控，票据直存用户自有 Google Drive / iCloud Drive）。
- **错落借贷双杠 `=`**：代表 **Double-Entry Balance**（`crates/obb-core` 100% 确定性复式总账，`sum(debit) === sum(credit)`）。

## 二、 品牌色彩与 `tokens.css` 令牌映射

| 语义角色 | Light 色值 | Dark 色值 | 对应 `apps/web/src/tokens.css` 变量 |
| :--- | :--- | :--- | :--- |
| **品牌森林松绿（主识别/双杠/图标底）** | `#0E7660` (`rgb(14, 118, 96)`) | `#3FBF94` (`rgb(63, 191, 148)`) | `--brand-teal` |
| **深森林松绿（悬停态）** | `#08513F` (`rgb(8, 81, 63)`) | `#5CD0A9` (`rgb(92, 208, 169)`) | `--brand-teal-hover` |
| **暖墨黑（浅底外括号/字标）** | `#1C1917` (`rgb(28, 25, 23)`) | `#F5F1EC` (`rgb(245, 241, 236)`) | `--text-primary` |
| **纯白反白（绿底图标前景）** | `#FFFFFF` (`rgb(255, 255, 255)`) | `#FFFFFF` | `--text-on-brand` |

## 三、 官方交付母版清单（`docs/brand/`）

- **标准双色图形**：`obb-symbol-color.svg`（浅色底）/ `obb-symbol-dark.svg`（深色底）
- **单色与反白图形**：`obb-symbol-black.svg`、`obb-symbol-white.svg`、`obb-symbol-mono-0e7660.svg`
- **应用徽章与 Favicon**：`obb-app-icon.svg`、`obb-favicon.svg`（内置 `obb-symbol-small.svg` 小尺寸加宽缝隙专版）、`apps/web/favicon.ico`
- **纯路径转曲 Lockup（零 `<text>`）**：
  - 水平版：`obb-lockup-horizontal-light.svg`、`obb-lockup-horizontal-dark.svg`、`obb-lockup-horizontal-black.svg`、`obb-lockup-horizontal-white.svg`
  - 堆叠版：`obb-lockup-stacked-light.svg`、`obb-lockup-stacked-dark.svg`
- **多端光栅**：iOS `icon-1024.png`（纯 RGB 零 Alpha）、Android `ic_launcher_fg_obb.png`（`432×432` 对齐 `66dp` 安全圆）+ 5 档 `mipmap-*/ic_launcher.png`、PWA `obb-icon-192.png` / `obb-icon-512.png` / `obb-maskable-512.png` / `obb-apple-touch-icon.png` / `obb-og-1024.png`

## 四、 留白、最小尺寸与禁用规范

- **安全留白（Clear Space）**：标志四周至少保留 `0.25 × 图形宽度`（约等于外括号单臂厚度）的空白区域，禁止其他文字或边框侵入。
- **最小尺寸**：
  - `obb-symbol-*` 纯图形最小可用于 `16 × 16 px`（网页标签页推荐优先使用 `obb-favicon.svg`）；
  - 水平 Lockup 最小宽度 `120 px`（网页或卡片内不得低于此宽度）。
- **字标转曲说明**：正式交付 Lockup 中的 `openbizbooks` 字标已基于 `Helvetica Neue Regular / Bold` 转为纯几何 `<path>`（无 `<text>` 依赖）；如需修改字标，应重新转曲后再发布。
- **禁止行为**：禁止拉伸变形、倾斜旋转、添加外发光/渐变/投影、将 `#0E7660` 替换为野生蓝紫色，或在未授权浅绿/浅灰低对比背景上直接放置深色字标。

> **商标检索免责声明**：本套件几何图形为原创绘制，仅作为数字产品与品牌界面使用；如计划进行跨国商业商标注册，建议在正式提交前委托专业商标检索机构复核目标辖区图形商标库。
