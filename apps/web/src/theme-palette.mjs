// 用途：全站唯一语义色彩总表（暖白 + 墨绿 JoshMoney 真源、浅/深双主题、严肃财务收入绿/支出红/税额蓝/锁单琥珀与图表色，自动同步生成 tokens.css）。

/**
 * OpenBizBooks 全站唯一系统配色真源（Single Source of Truth）
 *
 * 规则：
 * 1. 所有业务界面、组件 CSS 与 SVG/Canvas 图表严禁私自硬编码 #hex / rgb() / hsl()。
 * 2. 调整浅色或深色系统语义色只需修改本文件，运行 `npm run sync:theme` 自动同步至 `apps/web/src/tokens.css`。
 * 3. 严肃记账核心语义色（收入绿、支出红、税额蓝、已锁单琥珀）在浅/深双主题均保持 >= 4.5:1 对比度。
 * 4. 中性 chrome 与品牌主色对齐原版 JoshMoney `Views/Theme.swift`（暖白 #FFFFFF 画布 + 墨绿 #0E7660 主色（2026-12-20 起品牌色 A 微调为偏深偏青 #0A5E6E，与收入绿拉开） + 暖灰边框）。
 */

/** 浅色主题（:root）语义色彩总表 → 自动同步至 apps/web/src/tokens.css :root 块 */
export const LIGHT_THEME_TOKENS = Object.freeze({
  // 1. Surface & Canvas (JoshMoney Warm White)
  '--bg-canvas': '#FFFFFF',
  '--bg-surface': '#FFFFFF',
  '--bg-surface-elevated': '#FFFFFF',
  '--bg-subtle': '#F6F5F3',
  '--bg-sunken': '#F1ECE4',
  '--bg-page': '#F6F5F3', // 页面底色（卡片之下一层）：浅色是暖灰，深色是最深的一层，卡片永远比页面亮

  // 2. Muse Companion & Composer Surfaces (warm)
  '--muse-bubble': '#F1ECE4',
  '--muse-composer': '#F1ECE4',
  '--muse-search': '#F6F5F3',
  '--muse-drawer-pill': '#F1ECE4',
  '--muse-blue': '#0064E0',
  '--muse-tab-inactive': '#A59F96',

  // 3. Typography Ink (warm)
  '--text-primary': '#1C1917',
  '--text-secondary': '#47423C',
  '--text-tertiary': '#7A746D',
  '--text-on-dark': '#FFFFFF',
  '--text-on-brand': '#FFFFFF',

  // 4. Borders & Dividers (warm)
  '--border-subtle': '#F1ECE4',
  '--border-default': '#E6E0D6',
  '--border-strong': '#D1D1D6',

  // 5. Brand & AI Spectrum Accent (JoshMoney 墨绿)
  '--brand-teal': '#0A5E6E',
  '--brand-teal-light': '#E2F0F2',
  '--brand-teal-border': '#E6E0D6',
  '--brand-teal-hover': '#074753',
  '--brand-teal-glow': 'rgba(10, 94, 110, 0.14)',
  '--ai-spectrum-vivid': '#0A5E6E',
  '--ai-spectrum-cta': '#0A5E6E',
  '--ai-spectrum-cta-hover': '#074753',
  '--ai-spectrum-text': 'linear-gradient(90deg, #0A5E6E 0%, #074753 100%)',
  '--ai-spectrum-shadow': '0 2px 8px rgba(10, 94, 110, 0.14)',
  '--ai-card-surface': '#F6F5F3',

  // 6. Constitutional Financial Semantics (Income Green / Expense Red / Tax Blue / Locked Amber) — 逐字不变
  '--income-text': '#047857',
  '--income-bg': '#ECFDF5',
  '--income-border': '#A7F3D0',
  '--income-solid': '#059669',

  '--expense-text': '#B91C1C',
  '--expense-bg': '#FEF2F2',
  '--expense-border': '#FECACA',
  '--expense-solid': '#DC2626',

  '--tax-text': '#0056CC',
  '--tax-bg': '#EFF6FF',
  '--tax-border': '#BFDBFE',
  '--tax-solid': '#0064E0',

  '--locked-text': '#92400E',
  '--locked-bg': '#FEF3C7',
  '--locked-border': '#FDE68A',
  '--locked-solid': '#D97706',

  // 7. Shadows, Focus Ring, Scrim & Print Paper
  '--shadow-sm': '0 1px 4px rgba(28, 25, 23, 0.05)',
  '--shadow-md': '0 4px 14px rgba(28, 25, 23, 0.07)',
  '--shadow-lg': '0 12px 32px rgba(28, 25, 23, 0.10)',
  '--shadow-popover': '0 18px 44px rgba(28, 25, 23, 0.16)',
  '--shadow-up': '0 -4px 16px rgba(28, 25, 23, 0.06)',
  '--shadow-drawer': '12px 0 36px rgba(0, 0, 0, 0.10)',
  '--focus-ring': '0 0 0 2px rgba(14, 118, 96, 0.36)',
  '--overlay-scrim': 'rgba(28, 25, 23, 0.32)',
  '--text-on-cta': '#FFFFFF',
  '--cta-badge-bg': 'rgba(255, 255, 255, 0.24)',
  '--paper-white': '#FFFFFF',

  // 8. Companion Chrome & Document Badges
  '--muse-bottom-scrim': 'linear-gradient(180deg, rgba(246, 245, 243, 0) 0%, #F6F5F3 26%, #F6F5F3 100%)',
  '--muse-send-bg': '#E2F0F2',
  '--muse-send-fg': '#0A5E6E',
  '--muse-hover-tint': 'rgba(28, 25, 23, 0.06)',
  '--muse-inner-border': 'rgba(28, 25, 23, 0.05)',
  '--muse-track-green': '#0A8B5F',
  '--muse-track-green-bg': 'rgba(10, 139, 95, 0.16)',
  '--muse-pdf-bg': '#FA1E4E',
  '--muse-doc-bg': '#F6F5F3',
  '--muse-doc-border': '#E6E0D6',
  '--muse-activity-bg': '#7D819D',

  // 9. CVD-Safe Chart Tokens
  '--chart-income': '#047857',
  '--chart-expense': '#B91C1C',
  '--chart-line': '#0D9488',
  '--chart-neutral': '#64748B',
  '--chart-grid': '#E6E0D6',

  // 10. JoshMoney Home & Module Semantic Aliases (暖色卡片填充 + 品牌语义别名)
  '--surface-green': '#EFFCF5',
  '--surface-yellow': '#FCF7EB',
  '--surface-gray': '#F6F5F3',
  '--primary': '#0A5E6E',
  '--primary-dark': '#074753',
  '--primary-light': '#E2F0F2',
  '--warning': '#C97A16',
  '--success': '#0A8B5F',
  '--tab-inactive': '#A59F96',
  '--panel-border': '#D1D1D6',
  '--module-border': '#E5E0D8',
  '--module-divider': '#ECE7DF',
  '--module-accent': '#35A06E',
  '--module-accent-soft': '#EEF6F1',
  '--module-shadow': '0 4px 12px rgba(216, 210, 200, 0.28)',
  '--dot-inactive': '#D9D3CB',
  '--dot-active': '#2F8F6B',
});

/** 深色主题（[data-theme="dark"]）语义色彩总表 → 自动同步至 apps/web/src/tokens.css 深色块 */
export const DARK_THEME_TOKENS = Object.freeze({
  '--bg-canvas': '#171412',
  '--bg-surface': '#1F1B18',
  '--bg-surface-elevated': '#26211D',
  '--bg-subtle': '#2A241F',
  '--bg-sunken': '#171412',
  '--bg-page': '#171412',

  '--muse-bubble': '#2A241F',
  '--muse-composer': '#26211D',
  '--muse-search': '#26211D',
  '--muse-drawer-pill': '#2E2822',
  '--muse-blue': '#4D9CFF',
  '--muse-tab-inactive': '#8A837A',

  '--text-primary': '#F5F1EC',
  '--text-secondary': '#B4ACA2',
  '--text-tertiary': '#948B82',
  '--text-on-dark': '#F5F1EC',
  '--text-on-brand': '#0E0F11',

  '--border-subtle': '#2A241F',
  '--border-default': '#322B25',
  '--border-strong': '#463D35',

  '--brand-teal': '#4FC3D1',
  '--brand-teal-light': 'rgba(79, 195, 209, 0.14)',
  '--brand-teal-border': 'rgba(79, 195, 209, 0.32)',
  '--brand-teal-hover': '#7AD6E0',
  '--brand-teal-glow': 'rgba(79, 195, 209, 0.18)',

  '--ai-spectrum-vivid': '#4FC3D1',
  '--ai-spectrum-cta': '#4FC3D1',
  '--ai-spectrum-cta-hover': '#7AD6E0',
  '--ai-spectrum-text': 'linear-gradient(90deg, #4FC3D1 0%, #8FE0E8 100%)',
  '--ai-spectrum-shadow': '0 2px 10px rgba(0, 0, 0, 0.45)',
  '--ai-card-surface': '#26211D',

  '--income-text': '#34D399',
  '--income-bg': 'rgba(16, 185, 129, 0.14)',
  '--income-border': 'rgba(52, 211, 153, 0.32)',
  '--income-solid': '#10B981',

  '--expense-text': '#F87171',
  '--expense-bg': 'rgba(239, 68, 68, 0.14)',
  '--expense-border': 'rgba(248, 113, 113, 0.32)',
  '--expense-solid': '#EF4444',

  '--tax-text': '#60A5FA',
  '--tax-bg': 'rgba(59, 130, 246, 0.14)',
  '--tax-border': 'rgba(96, 165, 250, 0.32)',
  '--tax-solid': '#3B82F6',

  '--locked-text': '#FBBF24',
  '--locked-bg': 'rgba(245, 158, 11, 0.14)',
  '--locked-border': 'rgba(251, 191, 36, 0.32)',
  '--locked-solid': '#F59E0B',

  '--shadow-sm': '0 1px 3px rgba(0, 0, 0, 0.35)',
  '--shadow-md': '0 4px 16px rgba(0, 0, 0, 0.45)',
  '--shadow-lg': '0 14px 36px rgba(0, 0, 0, 0.55)',
  '--shadow-popover': '0 18px 48px rgba(0, 0, 0, 0.65)',
  '--shadow-up': '0 -4px 18px rgba(0, 0, 0, 0.38)',
  '--shadow-drawer': '12px 0 36px rgba(0, 0, 0, 0.55)',

  '--focus-ring': '0 0 0 2px rgba(63, 191, 148, 0.45)',
  '--overlay-scrim': 'rgba(5, 8, 15, 0.68)',
  '--text-on-cta': '#0E0F11',
  '--muse-bottom-scrim': 'linear-gradient(180deg, rgba(23, 20, 18, 0) 0%, #171412 26%, #171412 100%)',
  '--muse-send-bg': '#1E3A2E',
  '--muse-send-fg': '#CFF5E5',
  '--muse-hover-tint': 'rgba(245, 241, 236, 0.08)',
  '--muse-inner-border': '#322B25',
  '--muse-doc-bg': '#26211D',
  '--muse-doc-border': '#463D35',
  '--chart-income': '#10A37F',
  '--chart-expense': '#DC2626',
  '--chart-line': '#2DD4BF',
  '--chart-neutral': '#94A3B8',
  '--chart-grid': '#233047',

  // 10. JoshMoney Home & Module Semantic Aliases (深色)
  '--surface-green': 'rgba(16, 185, 129, 0.12)',
  '--surface-yellow': 'rgba(201, 122, 22, 0.12)',
  '--surface-gray': '#26211D',
  '--primary': '#4FC3D1',
  '--primary-dark': '#7AD6E0',
  '--primary-light': 'rgba(79, 195, 209, 0.14)',
  '--warning': '#E0A24A',
  '--success': '#34D399',
  '--tab-inactive': '#8A837A',
  '--panel-border': '#322B25',
  '--module-border': '#3A332C',
  '--module-divider': '#2E2822',
  '--module-accent': '#4FC3D1',
  '--module-accent-soft': 'rgba(79, 195, 209, 0.14)',
  '--module-shadow': '0 4px 14px rgba(0, 0, 0, 0.36)',
  '--dot-inactive': '#463D35',
  '--dot-active': '#4FC3D1',
});
