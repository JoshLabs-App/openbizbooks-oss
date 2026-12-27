// 用途：网页工作台总启动入口（加载 WASM 内核与五合一胶囊，连接 AI 同事、复式底账、发票/工资/报税五底栏、同步顶栏与原生宿主桥）。

import { ObbKernel } from '../kernel/obb-kernel.mjs';
import { haptic } from './haptic.mjs';
import { openAssist, wireAssistButton } from './assist-sheet.mjs';
import { prefsActions, initFontScale } from './settings-prefs.mjs';
import { initI18n } from './i18n.mjs';
import { installGestures } from './gestures.mjs';
import {
  refreshPersonaInsights, acceptInferredIndustry, dismissInferredIndustry, setVerbosityPref,
  openGoalModal, onGoalKindChange, saveGoalFromModal, deleteGoal,
} from './adaptive-ui.mjs';
import {
  renderColleague, approveProposal, approveAllProposals, rejectAllProposals, approveRoutineProposals, rejectRoutineProposals, toggleRoutineBatchExpand, quickApproveCategory, copyCollectionDraft, settleOverdueInvoice, approveOtherBookProposal, rejectOtherBookProposal, approveOtherBookProposals, rejectOtherBookProposals,
  rejectProposal, dismissCustomProbe, openEditPopover, closeEditPopover, saveEditPopover, onEditPopoverKindChange,
  meetNext, meetToggle, meetTradeInput, meetPickTrade, meetLater, startMeet, meetFirstEntry, meetConnectAi, askChip, undoLearn, openManualFromText,
  submitCommand, handleProbeAction, showAnswer, pinAnswer, clearAnswers, clearChatHistory, loadOlderChatHistory, toggleOlderChatHistory, hydrateAnswersBook, answerArgs, toggleAllActions,
  toggleCmdPalette, closeCmdPalette, handleCommandInputChange, handleCommandKeydown, runCmdPaletteItem,
  saveAnswerCommand, removeSavedCommand,
  triggerNativeSTT, startCloudWhisperSTT, toggleSttLang, dismissSTT, confirmSTTAndSend, toggleHandsFreeCall, updateSttText,
} from './ai-chat.mjs';
import {
  syncDynamicBottomNav, renderBreatheDock, toggleBreatheSheet, closeBreatheSheet,
  breatheHoldStart, breatheHoldEnd, breatheHoldCancel, breatheClickFallback,
  breatheQuickVoice, breatheQuickReceipt, breatheQuickAsk,
} from './breathe-dock.mjs';
import {
  openAgentMailboxModal, copyAgentMailbox, rotateAgentMailbox,
  refreshCloudMorningBrief, toggleAgentTrustRule, submitSampleBillEmail,
} from './agent-inbox-ui.mjs';
import { getChatTimeline, saveComposerDraft, restoreComposerDraft, scrollLatestChatTurn } from './chat-history.mjs';
import { speakBriefing, speakAnswer, stopSpeaking } from './voice.mjs';
import {
  updateWheelInput, applyWheelJournal, solidifyWheel, promoteWheelToChip, deleteSavedWheel,
  runSavedWheelBySlug, openRefineBar, submitRefine, clearWheels,
  recoverRejectedProposal, dismissRejectedRecovery, stageDirtyTableBatch,
} from './ai-wheels.mjs';
import { openCpaHandoverModal, changeCpaYear, copyCpaNote, replyCpaNote, downloadCpaFile } from './cpa-handover.mjs';
import { openDeliveriesModal, runDeliveryNow, cancelDelivery } from './delivery-outbox.mjs';
import { openInvoiceSendConfirm, confirmInvoiceSend, openInvoiceSenderSettings, saveInvoiceSenderSettings, openInvoiceDeliveries, revokeInvoiceShare } from './invoice-send.mjs';
import {
  openDirectAmendModal, onDirectAmendKindChange, saveDirectAmendModal, voidDirectEntry, reeditVoidedEntry,
  previewDirectReceipt, dismissDirectCards,
} from './direct-entry.mjs';
import {
  mergeDuplicates, dismissDuplicates, undoDuplicateAction, openDuplicateModal, toggleDuplicateKeep, confirmDuplicateModal,
  toggleInlineDuplicate, expandInlineDuplicate, confirmInlineDuplicate,
} from './duplicate-merge.mjs';
import {
  openManifestDrawer, closeManifestDrawer, openSettings, navSettings, onSettingsCountryChange,
  toggleSettingsTheme, openNewContactForm, saveBookProfile,
  editContact, filterContacts, saveContact, exportLedger, importLedger,
} from './book-settings.mjs';
import {
  installMobileUi, openSelectPickerById, filterSelectPicker, closeSelectPicker, pickSelectOption,
} from './mobile-ui.mjs';
import { openCapsuleDocModal, closeCapsuleModal, previewCapsuleDoc, submitCapsuleDoc } from './capsule-views.mjs';
import { installTooltip } from './charts.mjs';
import { CloudSync } from './cloud-sync.mjs';
import { reloadAfterBackup } from './hot-update-backup.mjs';
import {
  renderLedger, loadPins, isPinsLoadedForBook, drawCharts, unpinChart,
  drill, setDashPeriod, selectItem, editStandaloneTx, flipStandaloneTxKind, docAction, triggerLockTest,
  voidStandaloneTx, reverseStandaloneTx, restoreStandaloneTx,
  setKeypadType, setKeypadTax, setKeypadRate, pressKey, commitKeypad, jmLogActions,
} from './ledger-view.mjs';
import { jmLogCategoriesActions } from './jm-log-categories.mjs';
import { openAccountBalancesModal, jmLogOverviewActions } from './jm-log-overview.mjs';
import { createManualForms } from './manual-forms.mjs';
import { jmContactDetailActions } from './jm-contact-detail.mjs';
import { jmDocExportActions, setDocExportUi } from './jm-doc-export.mjs';
import { jmMapActions } from './jm-map-ui.mjs';
import { renderInvoicesTabRoot, openInvoicesWorkspace, openInvoicingModal, jmInvoiceActions } from './jm-invoices-ui.mjs';
import { openContractsWorkspace, jmContractActions } from './jm-contracts-ui.mjs';
import { renderPayrollTabRoot, openPayrollModal, jmPayrollActions } from './jm-payroll-ui.mjs';
import { renderTaxTab, jmTaxActions } from './jm-tax-ui.mjs';
import { renderHome, jmHomeActions } from './jm-home.mjs';
import {
  renderMuseShell, syncComposerPillState, toggleMusePlusTray, closeMusePlusTray,
  openMuseDrawer, closeMuseDrawer, museDrawerNav, museDrawerAsk, museDrawerSearch,
  openMuseProfile, closeMuseProfile, setMuseProfileTab, toggleThemeFromMuse, setCompanionSkin,
  setLibrarySegment, filterLedgerBySearch,
  pulseBibiWorking, startBibiAsync, finishBibiAsync, pulseBibiWaving, stopBibiWorking,
} from './muse-shell.mjs';
import { rangeLabel } from './quick-parse.mjs';
import {
  dismissProbe, setProbeThreshold, snoozeProbe, restoreProbePolicy, undoProbePolicy,
  toggleArchivedProbes, openArchivedProbes, reopenRejectedProposal, forgetMerchantRule, dismissHealedUpgrade,
} from './probe-control.mjs';
import {
  drive, clearActiveReceipt, loadReceipt, uploadReceipt, connectDriveForReceipt,
  previewReceiptByDriveId, discardReceipt, captureReceipt, processWebReceiptFiles,
  handleNativeGoogleToken, handleNativeGoogleTokenError, handleNativeOcr,
} from './receipt-capture.mjs';
import { flushReceiptQueue } from './receipt-queue.mjs';
import {
  renderHeader, scheduleSync, syncNow, startBackgroundSync,
  requestLegacyLocalDb, bringLegacyLocalBooks,
  openBookSwitcher, switchBook, newBook, cancelNewBook, openSetup, createBook, autoCreateDefaultBook, offerCloudBooks,
  openCloudLoginFromSetup, openCloudLogin, refreshCloudSection,
  cloudRequestCode, cloudSignOut, openDeleteAccountConfirm, confirmDeleteAccount, setCloudUrl,
  openJoshMoneyImport, previewJoshMoney, confirmJoshMoneyImport,
} from './sync-bar.mjs';
import { openMcpConnections, revokeMcpConnectionUi, makeStaticMcpToken, toggleWebPushUi, setConnectionWebhookUi, requeueDeadProposalUi, clearDeadProposalUi, setNotifyPrefUi, requestNotifyPermissionUi, copyMcpUrlUi } from './mcp-connections.mjs';
import { addTrustRule, saveTrustRuleLimits, toggleTrustRuleEnabled, deleteTrustRule, undoTrustBatch, toggleDirectPostUi } from './trust-policy-ui.mjs';
import { viewMcpFileUi, retryMcpFileUi, deleteMcpFileUi, saveMcpFileRetentionUi, cleanupMcpFilesUi } from './file-inbox.mjs';
import { openBankImport, proposeBankImport, markBankReconciled } from './bank-import.mjs';
import { openMigrationImport, stageMigration, exportJournal } from './migration-import.mjs';
import { openBackupRestore, confirmCloudRestore, doCloudRestore, confirmLocalRestore, doLocalRestore, openDeleteBookConfirm, doDeleteBook } from './backup-restore.mjs';
import { handleConfirmDeepLink, startProposalPoll } from './proposal-notify.mjs';
import { renderToolbox, installCapsule, ensureCapsuleInstalled, ensureToolCapsuleReady, toggleCapsule, handleTaxPackChange, activateTaxPack } from './toolbox-view.mjs';
import {
  openRecurringModal, switchRecurringTab, setRecurringListFilter, scheduleRecurringPreview, submitRecurring, upgradeLegacyRecurring, payBill, issueModuleDoc,
} from './toolbox-modals.mjs';
import {
  syncJoshMoneyModules,
  openAssetsModal, switchAssetsTab, scheduleAssetPreview, submitFixedAsset,
  openClientsMapModal, setClientsMapFilter, filterClientsMap, geocodeMissingClientPins, mileageForClient,
} from './toolbox-invoicing-assets.mjs';
import {
  synthesizeCapsuleFromInput, installSynthesizedCapsule, applyEvolutionSuggestion,
  undoLastAdaptation, removeAdaptiveChip, deleteLearnedRule, generateEvolutionRfc,
} from './self-evolve-ui.mjs';
import {
  wb, NATIVE, $, esc, today, uid, fmt, toast, explain, modal, closeModal,
  idbGet, localBackups, rpc, tool, acctName, ownerDo, act, switchTab, goBackMainTab, registerOnTabSwitch, applyTheme, autoGrow, watchCommandBar,
} from './wb-state.mjs';

let lastDraftBook = null;

registerOnTabSwitch((tab) => {
  if (!wb.manifest) return;
  syncDynamicBottomNav();
  renderBreatheDock();
  if (tab === 'home') renderColleague();
  else if (tab === 'overview') renderHome();
  else if (tab === 'ledger') renderLedger();
  else if (tab === 'invoices') renderInvoicesTabRoot();
  else if (tab === 'payroll') renderPayrollTabRoot();
  else if (tab === 'tax') renderTaxTab();
  else if (tab === 'toolbox') renderToolbox();
});

const tzChecked = new Set();
/** 账本还没有时区时，把这台设备的时区记进去，让外部 AI 说"今天"用账本所在地的日期（每个账本每次启动只查一次）。 */
function ensureBookTimezone() {
  const id = wb.book;
  if (!id || tzChecked.has(id)) return;
  tzChecked.add(id);
  try {
    if (rpc('book.get', { bookId: id })?.profile?.timezone) return;
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) rpc('book.update', { bookId: id, changes: { profile: { timezone: tz } } });
  } catch { /* 时区只是辅助，写不进去不影响记账 */ }
}

export function renderAll() {
  ensureBookTimezone();
  if (!isPinsLoadedForBook()) loadPins().then(() => renderLedger());
  wb.manifest = tool('get_system_manifest', { as_of: today() });
  refreshPersonaInsights();
  renderHeader();
  renderColleague();
  renderHome();
  renderLedger();
  renderToolbox();
  const curTab = document.body?.dataset?.activeTab || 'home';
  if (curTab === 'invoices') renderInvoicesTabRoot();
  else if (curTab === 'payroll') renderPayrollTabRoot();
  else if (curTab === 'tax') renderTaxTab();
  if (lastDraftBook !== wb.book) {
    const switched = lastDraftBook !== null;
    lastDraftBook = wb.book;
    restoreComposerDraft(wb.book, { force: switched });
  }
  renderMuseShell();
  syncDynamicBottomNav();
  renderBreatheDock();
}

setDocExportUi({ modal, closeModal, toast });
wb.onRenderAll = renderAll;
wb.onRenderHeader = renderHeader;
wb.onScheduleSync = scheduleSync;
wb.onDrawCharts = drawCharts;
wb.onClearReceipt = () => clearActiveReceipt();
wb.onShowAnswer = (p, src, q) => showAnswer(p, src, q);
wb.onBibiWorking = (stages) => pulseBibiWorking(stages);
wb.onBibiAsyncStart = (label) => startBibiAsync(label);
wb.onBibiAsyncEnd = () => finishBibiAsync();
wb.onBibiCelebrate = (label) => pulseBibiWaving(label);

wb.manual = createManualForms({
  $, esc, fmt, tool, uid, today, modal, closeModal, explain, ownerDo, act, rangeLabel,
  rpc, book: () => wb.book, acctName, captureReceipt,
  contacts: (role) => { try { return (rpc('contact.list', { bookId: wb.book, role }).contacts || []).map((c) => c.name); } catch { return []; } },
  showAnswer: (p, src) => showAnswer(p, src),
  installCapsule: (id) => installCapsule(id),
  ensureCapsule: (id) => ensureCapsuleInstalled(id),
  hasTool: (n) => wb.manifest.tools.some((t) => t.name === n),
  openInvoices: openInvoicesWorkspace,
  openContracts: openContractsWorkspace,
  openPayroll: openPayrollModal,
});

let manualSwCheck = false;
let blurIdleTimer = null;

export function isIdleForSilentReload() {
  if (typeof document === 'undefined') return false;
  if (document.querySelector('.modal-overlay.active, .obb-modal-backdrop')) return false;
  if ($('edit-popover-overlay')?.classList.contains('active')) return false;
  if ($('wb-manifest-drawer')?.classList.contains('open')) return false;
  if ($('muse-drawer-overlay')?.classList.contains('open')) return false;
  if ($('muse-profile-overlay')?.classList.contains('open')) return false;
  const ci = $('wb-command-input');
  if (ci && (ci.value.trim() || document.activeElement === ci)) return false;
  const ls = $('wb-ledger-search');
  if (ls && (ls.value.trim() || document.activeElement === ls)) return false;
  const ae = document.activeElement;
  if (ae && /^(INPUT|TEXTAREA|SELECT)$/.test(String(ae.tagName || ''))) return false;
  if (wb.receipt || $('wb-stt-strip')?.classList.contains('active')) return false;
  return true;
}

function silentReloadPreservingView() {
  if (!isIdleForSilentReload() || typeof location === 'undefined') return false;
  try {
    const curTab = document.querySelector('.mobile-nav-item.active, .tab-nav-btn.active')?.dataset?.tab
      || document.body?.dataset?.activeTab;
    if (curTab) sessionStorage.setItem('obb_silent_tab', curTab);
    const scrollPos = typeof scrollY === 'number' ? scrollY : 0;
    sessionStorage.setItem('obb_silent_scroll', String(Math.max(0, Math.round(scrollPos))));
  } catch { /* private mode */ }
  wb.pendingReload = false;
  reloadWithBackup();
  return true;
}

/** H5：热更生效（刷新加载新内核）之前先备份一份：本机必做，已登录再传云端；备份失败或超过 4 秒也照样刷新。 */
function reloadWithBackup() {
  return reloadAfterBackup({
    exportDb: () => wb.k.exportDb(), backups: localBackups, cloud: wb.cloud, pack: wb.packId || '',
    reload: () => location.reload(),
  });
}

function scheduleBlurSilentReload() {
  clearTimeout(blurIdleTimer);
  if (!wb.pendingReload || typeof document === 'undefined') return;
  if (document.hidden || isIdleForSilentReload()) {
    silentReloadPreservingView();
    return;
  }
  if (typeof document.hasFocus === 'function' && !document.hasFocus()) {
    blurIdleTimer = setTimeout(() => {
      if (wb.pendingReload && !document.hasFocus()) silentReloadPreservingView();
    }, 5_000);
    blurIdleTimer?.unref?.();
  }
}

export function tryFlushPendingHotReload() {
  if (!wb.pendingReload) return false;
  if (isIdleForSilentReload()) return silentReloadPreservingView();
  scheduleBlurSilentReload();
  return false;
}

async function pollPackManifestSilently() {
  try {
    const res = await fetch(`./pack-manifest.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!res?.ok) return;
    const remote = await res.json();
    if (remote?.bundleId && wb.packId && remote.bundleId !== wb.packId) {
      wb.pendingReload = true;
      tryFlushPendingHotReload();
    }
  } catch { /* offline */ }
}

function setupHotUpdateLifecycle() {
  if (typeof document !== 'undefined') {
    document.addEventListener('visibilitychange', () => {
      if (document.hidden && wb.pendingReload) {
        silentReloadPreservingView();
      } else if (!document.hidden) {
        if (wb.pendingReload && tryFlushPendingHotReload()) return;
        wb.swReg?.update().catch(() => {});
        pollPackManifestSilently();
      }
    });
  }
  if (typeof addEventListener === 'function') {
    addEventListener('blur', () => scheduleBlurSilentReload());
    addEventListener('focus', () => {
      clearTimeout(blurIdleTimer);
      if (wb.pendingReload) tryFlushPendingHotReload();
    });
  }
  if (NATIVE || typeof navigator === 'undefined' || !('serviceWorker' in navigator) || typeof location === 'undefined') return;
  if (location.protocol !== 'https:' && location.hostname !== 'localhost' && location.hostname !== '127.0.0.1') return;
  const hadController = !!navigator.serviceWorker.controller;
  navigator.serviceWorker.register('./sw.js').then((reg) => {
    wb.swReg = reg;
  }).catch(() => {});
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    if (manualSwCheck) {
      manualSwCheck = false;
      toast('已更新到最新版本，正在刷新…', 'ok');
      setTimeout(() => reloadWithBackup(), 250);
    } else if (hadController) {
      wb.pendingReload = true;
      tryFlushPendingHotReload();
    }
  });
  const timer = setInterval(() => {
    wb.swReg?.update().catch(() => {});
    pollPackManifestSilently();
  }, 30 * 60 * 1000);
  timer?.unref?.();
}

export async function checkAppUpdate() {
  if (NATIVE) {
    NATIVE.post({ type: 'checkUpdate' });
    return;
  }
  try {
    manualSwCheck = true;
    await wb.swReg?.update().catch(() => {});
    const res = await fetch(`./pack-manifest.json?t=${Date.now()}`, { cache: 'no-store' });
    if (res.ok) {
      const remote = await res.json();
      if (remote?.bundleId && wb.packId && remote.bundleId !== wb.packId) {
        toast('已更新到最新版本，正在刷新…', 'ok');
        setTimeout(() => reloadWithBackup(), 300);
        return;
      }
    }
    manualSwCheck = false;
    toast('已经是最新版本。', 'ok');
  } catch {
    manualSwCheck = false;
    toast('检查更新失败，请确认联网后再试。', 'error');
  }
}

function wireStaticHandlers() {
  initI18n();
  initFontScale();
  wb.unifiedForm = typeof location !== 'undefined' && /^(https?|capacitor|app):$/.test(location.protocol || '') && Boolean(document.getElementById?.('nav-tab-assist')); // 「改一下」与手填共用同一张向导表单
  installGestures();
  wireAssistButton();
  const boundTabs = new Set();
  document.querySelectorAll('[data-tab]').forEach((b) => {
    boundTabs.add(b);
    b.addEventListener('click', () => { haptic('select'); switchTab(b.dataset.tab); });
  });
  for (const t of ['home', 'overview', 'ledger', 'invoices', 'payroll', 'tax']) {
    const el = $(`nav-tab-${t}`);
    if (el && !boundTabs.has(el)) el.addEventListener('click', () => switchTab(t));
  }
  $('btn-wb-theme')?.addEventListener('click', () => applyTheme(wb.theme === 'dark' ? 'light' : 'dark'));
  const ci = $('wb-command-input');
  $('btn-wb-offline')?.addEventListener('click', () => openCloudLogin());
  ci?.addEventListener('keydown', (e) => {
    if (handleCommandKeydown(e)) return;
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); submitCommand(); }
  });
  ci?.addEventListener('input', () => {
    autoGrow(ci);
    saveComposerDraft(ci.value, wb.book);
    handleCommandInputChange(ci.value);
    syncComposerPillState();
  });
  ci?.addEventListener('focus', () => { document.body.classList.add('typing'); closeMusePlusTray(); });
  ci?.addEventListener('blur', () => setTimeout(() => {
    if (document.activeElement !== ci) {
      document.body.classList.remove('typing');
      if (wb.pendingReload) tryFlushPendingHotReload();
    }
  }, 150));
  ci?.addEventListener('paste', (e) => {
    const items = Array.from(e.clipboardData?.items || []);
    const imgs = items.filter((it) => it.kind === 'file' && /^image\//i.test(it.type || '')).map((it) => it.getAsFile()).filter(Boolean);
    if (!imgs.length) return;
    e.preventDefault();
    processWebReceiptFiles(imgs);
  });
  const dropZone = $('pane-home');
  dropZone?.addEventListener('dragover', (e) => {
    if ([...(e.dataTransfer?.types || [])].includes('Files')) e.preventDefault();
  });
  dropZone?.addEventListener('drop', (e) => {
    const files = Array.from(e.dataTransfer?.files || []).filter((f) => /^image\/|application\/pdf/i.test(f.type || ''));
    if (!files.length) return;
    e.preventDefault();
    processWebReceiptFiles(files);
  });
  watchCommandBar();
  addEventListener('online', () => {
    if (!wb.manifest) return;
    syncNow();
    if (drive.connected) flushReceiptQueue({ drive, silent: true }).catch(() => {});
    renderHeader();
  });
  addEventListener('offline', () => wb.manifest && renderHeader());
}

export async function boot() {
  installTooltip();
  installMobileUi();
  if (document.body?.dataset && !document.body.dataset.activeTab) document.body.dataset.activeTab = 'home';
  if (NATIVE) document.body.classList.add('obb-native', `obb-${NATIVE.platform}`);
  applyTheme(wb.theme);
  wireStaticHandlers();
  setupHotUpdateLifecycle();
  try {
    const [wasm, caps, packMeta] = await Promise.all([
      fetch('./kernel/obb_core.wasm').then((r) => r.arrayBuffer()),
      fetch('./kernel/capsules.json').then((r) => r.json()),
      fetch('./pack-manifest.json').then((r) => (r?.ok ? r.json() : null)).catch(() => null),
    ]);
    if (packMeta?.bundleId && !wb.pendingReload) wb.packId = packMeta.bundleId;
    wb.wasmBytes = wasm;
    // P0-6：老板本机宿主绑定 owner 身份（直写 RPC 仅限本机宿主）。
    wb.k = await ObbKernel.load(wasm, { dbPath: 'obb.sqlite', identity: { type: 'in_app_owner', actor_id: 'owner-web' } });
    wb.emptyDbBytes = wb.k.exportDb();
    wb.capsules = caps;
    wb.cloud = new CloudSync({ kernel: wb.k, bookId: wb.book, capsules: wb.capsules });
    wb.ensureToolCapsuleReady = ensureToolCapsuleReady;
    const saved = await idbGet('ledger');
    if (saved) {
      wb.k.importDb(saved instanceof Uint8Array ? saved : new Uint8Array(saved));
    }
    const hasBook = (() => { try { tool('get_system_manifest'); return true; } catch { return false; } })();
    if (!hasBook) {
      autoCreateDefaultBook();
    }
    seedLocalDemoIfRequested();
    await Promise.all([loadPins(), loadReceipt(), hydrateAnswersBook(wb.book)]);
    renderAll();
    // Signal native PackStore 5s anti-brick watchdog that WASM + ledger + first UI booted cleanly.
    NATIVE?.post({ type: 'bootHealthy', bundleId: wb.packId || '' });
    requestLegacyLocalDb(NATIVE);
    pulseBibiWaving('在线', 1650);
    try {
      const urlTab = typeof location !== 'undefined' ? new URLSearchParams(location.search || '').get('tab') : null;
      const savedTab = urlTab || sessionStorage.getItem('obb_silent_tab');
      if (savedTab) {
        sessionStorage.removeItem('obb_silent_tab');
        switchTab(savedTab);
      }
      const savedScroll = Number(sessionStorage.getItem('obb_silent_scroll') || 0);
      if (savedScroll > 0) {
        sessionStorage.removeItem('obb_silent_scroll');
        if (typeof scrollTo === 'function') scrollTo(0, savedScroll);
      } else if (getChatTimeline(wb.book).length > 0) {
        scrollLatestChatTurn({ behavior: 'auto', onlyFresh: false });
      }
    } catch { /* private mode */ }
    if (wb.pendingReload) tryFlushPendingHotReload();
    // P0-4：批准/拒绝立即回报云端；深链直达确认卡；前台轮询有新卡立即同步提醒。
    wb.onProposalResolved = (item) => { wb.cloud?.reportResolution(item).catch(() => {}); };
    await syncNow();
    await handleConfirmDeepLink({ switchBook, syncNow });
    startProposalPoll({ syncNow });
    if (String(wb.book).startsWith('jm-')) Promise.resolve().then(() => syncJoshMoneyModules(true));
    startBackgroundSync();
  } catch (e) {
    document.querySelector('.workbench-main').innerHTML = `<div style="padding:var(--space-10);text-align:center;color:var(--expense-text);">内核加载失败：${esc(e.message)}<br><small>请用 <code>npm run web:serve</code> 打开（需要先构建 kernel 资产）。</small></div>`;
  }
}

function seedLocalDemoIfRequested() {
  if (typeof location === 'undefined') return;
  const host = String(location.hostname || '').toLowerCase();
  if (host !== 'localhost' && host !== '127.0.0.1') return;
  if (!/(?:^|[?&])demo=1(?:&|$)/.test(String(location.search || ''))) return;
  const tryDo = (name, args) => { try { return ownerDo(name, args); } catch { return null; } };
  for (const cap of ['mod-invoicing', 'mod-payroll', 'mod-recurring']) { try { ensureCapsuleInstalled(cap); } catch { /* ignore */ } }
  tryDo('propose_income_or_payment', { idempotency_key: 'demo-inc-1', customer_or_source: 'Maple Ridge Kitchens', description: '橱柜定制首付款', amount: '12430.00', date: '2026-11-05', tax_code: 'HST_ON_13', payment_account: '1000', revenue_account: '4000' });
  tryDo('propose_income_or_payment', { idempotency_key: 'demo-inc-2', customer_or_source: 'North York Design Inc', description: '商业空间深化设计费', amount: '6780.00', date: '2026-11-18', tax_code: 'HST_ON_13', payment_account: '1000', revenue_account: '4000' });
  tryDo('propose_income_or_payment', { idempotency_key: 'demo-inc-3', customer_or_source: 'Markham Home Studio', description: '10月安装尾款', amount: '9040.00', date: '2026-10-22', tax_code: 'HST_ON_13', payment_account: '1000', revenue_account: '4000' });
  tryDo('propose_expense', { idempotency_key: 'demo-exp-1', merchant: 'Home Depot Canada', description: '板材与五金配件', amount: '2486.00', date: '2026-11-08', expense_account: '8320', tax_code: 'HST_ON_13', payment_account: '1000' });
  tryDo('propose_expense', { idempotency_key: 'demo-exp-2', merchant: 'Richelieu Hardware', description: '阻尼铰链与导轨', amount: '1356.00', date: '2026-11-14', expense_account: '8320', tax_code: 'HST_ON_13', payment_account: '1000' });
  tryDo('propose_expense', { idempotency_key: 'demo-exp-3', merchant: 'Shell Gas Station', description: '送货货车加油', amount: '142.50', date: '2026-11-19', expense_account: '9281', tax_code: 'HST_ON_13', payment_account: '1000' });
  tryDo('propose_expense', { idempotency_key: 'demo-exp-4', merchant: 'Figma & Cloudflare', description: '设计软件与云服务月费', amount: '169.50', date: '2026-11-21', expense_account: '8811', tax_code: 'HST_ON_13', payment_account: '1000' });
  tryDo('propose_expense', { idempotency_key: 'demo-exp-5', merchant: 'Tim Hortons', description: '工地客户洽谈咖啡', amount: '48.60', date: '2026-11-24', expense_account: '8523', tax_code: 'HST_ON_13', payment_account: '1000' });
  tryDo('propose_expense', { idempotency_key: 'demo-exp-6', merchant: 'Bell Fiber Business', description: '工作室宽带与电话', amount: '124.30', date: '2026-10-25', expense_account: '9220', tax_code: 'HST_ON_13', payment_account: '1000' });
  tryDo('propose_recurring_or_bill', { idempotency_key: 'demo-bill-1', doc_type: 'bill', vendor: 'Toronto Hydro', amount: '215.00', date: '2026-11-20', due_date: '2026-11-30', expense_account: '9220' });
  const inv1 = tryDo('propose_invoice', { idempotency_key: 'demo-inv-1', customer: 'Oakville Custom Homes', date: '2026-10-15', due_date: '2026-11-14', lines: [{ description: '厨房岛台定制与安装', quantity: 1, unit_price: '4800.00', tax_rate: 0.13 }] });
  if (inv1?.proposal?.resolvedEntityId) tryDo('propose_document_transition', { idempotency_key: 'demo-inv-1-issue', doc_id: inv1.proposal.resolvedEntityId, action: 'issue' });
  const inv2 = tryDo('propose_invoice', { idempotency_key: 'demo-inv-2', customer: 'Vaughan Modern Living', date: '2026-11-22', due_date: '2026-12-22', lines: [{ description: '主卧步入式衣帽间', quantity: 1, unit_price: '3600.00', tax_rate: 0.13 }] });
  if (inv2?.proposal?.resolvedEntityId) tryDo('propose_document_transition', { idempotency_key: 'demo-inv-2-issue', doc_id: inv2.proposal.resolvedEntityId, action: 'issue' });
  tryDo('propose_invoice', { idempotency_key: 'demo-inv-3', customer: 'Richmond Hill Dental', date: '2026-11-27', due_date: '2026-12-27', lines: [{ description: '前台接待柜定制', quantity: 1, unit_price: '5200.00', tax_rate: 0.13 }] });
  tryDo('propose_employee', { idempotency_key: 'demo-emp-1', name: 'Kevin Chen', pay_type: 'hourly', rate: '32.00', frequency: 'biweekly', province: 'ON', vacation_rate_early: 4, vacation_rate_late: 6 });
  tryDo('propose_employee', { idempotency_key: 'demo-emp-2', name: 'Sarah Lin', pay_type: 'salary', rate: '2400.00', frequency: 'biweekly', province: 'ON', vacation_rate_early: 4, vacation_rate_late: 6 });
}

function closeModalAndFlush(id) {
  closeModal(id);
  setTimeout(() => { if (wb.pendingReload) tryFlushPendingHotReload(); }, 80);
}

function closeEditPopoverAndFlush() {
  closeEditPopover();
  setTimeout(() => { if (wb.pendingReload) tryFlushPendingHotReload(); }, 80);
}

window.OBB = window.OBB || {};
window.OBB.drive = drive;
window.OBB.native = {
  deliver(msg) {
    if (msg.type === 'googleToken') { handleNativeGoogleToken(msg); return; }
    if (msg.type === 'legacyDb') { bringLegacyLocalBooks(msg); return; }
    if (msg.type === 'googleTokenError') { handleNativeGoogleTokenError(msg); return; }
    if (msg.type === 'stt') { updateSttText(msg.text, { final: Boolean(msg.final), source: 'native' }); return; }
    if (msg.type === 'sttError') {
      if (msg.code === 6 || msg.code === 7) { dismissSTT(); toast(esc(msg.message), 'info'); return; } // 没说话 / 没听清：不必转云端录音
      if (wb.cloud?.signedIn && navigator.onLine && typeof MediaRecorder !== 'undefined') {
        startCloudWhisperSTT();
        return;
      }
      dismissSTT();
      toast(esc(msg.message), 'error');
      return;
    }
    if (msg.type === 'ocr') { handleNativeOcr(msg); return; }
    if (msg.type === 'update') {
      wb.updateState = msg;
      if (msg.channel === 'pack' && msg.status === 'applied') {
        if (msg.manual) {
          toast('已更新到最新版本，正在刷新…', 'ok');
          setTimeout(() => {
            if (!silentReloadPreservingView() && typeof location !== 'undefined') reloadWithBackup();
          }, 200);
        } else {
          wb.pendingReload = true;
          tryFlushPendingHotReload();
        }
        return;
      }
      if (msg.manual && msg.channel === 'pack') {
        if (msg.status === 'latest') toast('已经是最新版本。', 'ok');
        else if (msg.status === 'error') toast('检查更新失败，请确认联网后再试。', 'error');
      }
      return;
    }
    if (msg.type === 'packRollback') {
      wb.updateState = msg;
      return;
    }
    if (msg.type === 'appLock') {
      wb.appLockState = msg;
      const t = $('applock-toggle');
      if (t) { t.checked = !!msg.enabled; t.disabled = !msg.available; }
    }
  },
};

window.OBB.app = {
  openBookSwitcher, openCloudLogin, switchBook, newBook, cancelNewBook, openCloudLoginFromSetup, openSetup, offerCloudBooks,
  navSettings, onSettingsCountryChange, toggleSettingsTheme, openNewContactForm,
  openSelectPickerById, filterSelectPicker, closeSelectPicker, pickSelectOption, goBackMainTab,
  saveBookProfile, editContact, filterContacts, saveContact,
  createBook, importLedger, exportLedger, openSettings, closeModal: closeModalAndFlush,
  openCpaHandoverModal, changeCpaYear, copyCpaNote, replyCpaNote, downloadCpaFile, openDeliveriesModal, runDeliveryNow, cancelDelivery, openInvoiceSendConfirm, confirmInvoiceSend, openInvoiceSenderSettings, saveInvoiceSenderSettings, openInvoiceDeliveries, revokeInvoiceShare,
  openDirectAmendModal, onDirectAmendKindChange, saveDirectAmendModal, voidDirectEntry, reeditVoidedEntry, previewDirectReceipt, dismissDirectCards,
  approveProposal, approveAllProposals, rejectAllProposals, approveRoutineProposals, rejectRoutineProposals, toggleRoutineBatchExpand, quickApproveCategory, copyCollectionDraft, settleOverdueInvoice, approveOtherBookProposal, rejectOtherBookProposal, approveOtherBookProposals, rejectOtherBookProposals,
  openOtherBookProposal: async (bookId) => { await switchBook(bookId); switchTab('colleague'); },
  toggleBreatheSheet, closeBreatheSheet, breatheHoldStart, breatheHoldEnd, breatheHoldCancel, breatheClickFallback, breatheQuickVoice, breatheQuickReceipt, breatheQuickAsk,
  openAgentMailboxModal, copyAgentMailbox, rotateAgentMailbox, refreshCloudMorningBrief, toggleAgentTrustRule, submitSampleBillEmail,
  rejectProposal, dismissCustomProbe, openEditPopover, closeEditPopover: closeEditPopoverAndFlush, saveEditPopover, onEditPopoverKindChange,
  meetNext, meetToggle, meetTradeInput, meetPickTrade, meetLater, startMeet, meetFirstEntry, meetConnectAi, askChip, undoLearn,
  acceptInferredIndustry, dismissInferredIndustry, setVerbosityPref,
  openGoalModal, onGoalKindChange, saveGoalFromModal, deleteGoal,
  switchTab,
  switchTabLedger: () => switchTab('ledger'),
  switchTabColleague: () => switchTab('home'),
  openColleague: () => switchTab('home'),
  closeColleague: () => switchTab('home'),
  homeSetPeriod: jmHomeActions.setPeriod,
  homeToggleMask: jmHomeActions.toggleMask,
  homeShiftMonth: jmHomeActions.shiftMonth,
  homeSelectDay: jmHomeActions.selectDay,
  homeClearDay: jmHomeActions.clearDay,
  openAssist, openManualFromText,
  setUiLangPref: prefsActions.setUiLangPref, setFontScale: prefsActions.setFontScale, setAutoSaveLimit: prefsActions.setAutoSaveLimit, setAutoSaveTaxGuard: prefsActions.setAutoSaveTaxGuard, setDocPref: prefsActions.setDocPref,
  switchTabInvoices: () => switchTab('invoices'),
  switchTabPayroll: () => switchTab('payroll'),
  switchTabTax: () => switchTab('tax'),
  toggleMusePlusTray, closeMusePlusTray,
  openMuseDrawer, closeMuseDrawer, museDrawerNav, museDrawerAsk, museDrawerSearch,
  openMuseProfile, closeMuseProfile, setMuseProfileTab, toggleThemeFromMuse, setCompanionSkin,
  setLibrarySegment, filterLedgerBySearch, stopBibiWorking: () => { stopBibiWorking(); stopSpeaking(); },
  speakBriefing, speakAnswer, stopSpeaking,
  mergeDuplicates, dismissDuplicates, undoDuplicateAction, openDuplicateModal, toggleDuplicateKeep, confirmDuplicateModal,
  dismissProbe, setProbeThreshold, snoozeProbe, restoreProbePolicy, undoProbePolicy, toggleArchivedProbes, openArchivedProbes,
  reopenRejectedProposal, forgetMerchantRule, dismissHealedUpgrade,
  toggleInlineDuplicate, expandInlineDuplicate, confirmInlineDuplicate,
  submitCommand, handleProbeAction, selectItem, editStandaloneTx, flipStandaloneTxKind, docAction, triggerLockTest,
  voidStandaloneTx, reverseStandaloneTx, restoreStandaloneTx,
  pinAnswer, unpinChart, clearAnswers, clearChatHistory, loadOlderChatHistory, toggleOlderChatHistory,
  updateWheelInput, applyWheelJournal, solidifyWheel, promoteWheelToChip, deleteSavedWheel, runSavedWheelBySlug, openRefineBar, submitRefine, clearWheels,
  recoverRejectedProposal, dismissRejectedRecovery, stageDirtyTableBatch,
  toggleCmdPalette, closeCmdPalette, runCmdPaletteItem, saveAnswerCommand, removeSavedCommand,
  _answerArgs: answerArgs,
  focusCommand: () => { switchTab('home'); $('wb-command-input').focus(); },
  drill, setDashPeriod, toggleAllActions,
  jmLogSwitchSubTab: jmLogActions.jmLogSwitchSubTab,
  jmLogSetYear: jmLogActions.jmLogSetYear,
  jmLogSetMonth: jmLogActions.jmLogSetMonth,
  jmLogToggleType: jmLogActions.jmLogToggleType,
  jmLogToggleVoided: jmLogActions.jmLogToggleVoided,
  jmLogToggleSumCollapse: jmLogActions.jmLogToggleSumCollapse,
  jmLogToggleSearch: jmLogActions.jmLogToggleSearch,
  jmLogClearSearch: jmLogActions.jmLogClearSearch,
  jmLogOnSearchInput: jmLogActions.jmLogOnSearchInput,
  jmLogJumpEntries: jmLogActions.jmLogJumpEntries,
  openAccountBalancesModal,
  jmOvSetAll: jmLogOverviewActions.jmOvSetAll,
  jmOvSetYear: jmLogOverviewActions.jmOvSetYear,
  jmOvSetMonth: jmLogOverviewActions.jmOvSetMonth,
  jmOvSetChartMode: jmLogOverviewActions.jmOvSetChartMode,
  jmOvToggleMask: jmLogOverviewActions.jmOvToggleMask,
  jmCatSetYear: jmLogCategoriesActions.jmCatSetYear,
  jmCatSetMonth: jmLogCategoriesActions.jmCatSetMonth,
  jmCatDrill: jmLogCategoriesActions.jmCatDrill,
  renderTaxTab: jmTaxActions.renderTaxTab,
  jmTaxSetYear: jmTaxActions.jmTaxSetYear,
  jmTaxSetRecRange: jmTaxActions.jmTaxSetRecRange,
  jmTaxToggleNonOp: jmTaxActions.jmTaxToggleNonOp,
  jmTaxPreviewFile: jmTaxActions.jmTaxPreviewFile,
  jmTaxDownloadFile: jmTaxActions.jmTaxDownloadFile,
  jmTaxOpenDriveReceipt: jmTaxActions.jmTaxOpenDriveReceipt,
  installCapsule, toggleCapsule, archiveCapsule: (id) => toggleCapsule(id, false),
  syncJoshMoneyModules: () => syncJoshMoneyModules(false),
  openAssetsModal, switchAssetsTab, scheduleAssetPreview, submitFixedAsset,
  openRecurringModal, switchRecurringTab, setRecurringListFilter, scheduleRecurringPreview, submitRecurring, upgradeLegacyRecurring, payBill, issueModuleDoc,
  jmDocPreviewPrint: jmDocExportActions.jmDocPreviewPrint,
  jmDocPreviewSave: jmDocExportActions.jmDocPreviewSave,
  jmDocPreviewZoom: jmDocExportActions.jmDocPreviewZoom,
  jmDocPreviewSetLocale: jmDocExportActions.jmDocPreviewSetLocale,
  jmDocPreviewSetTemplate: jmDocExportActions.jmDocPreviewSetTemplate,
  jmCopyExternalLink: jmDocExportActions.jmCopyExternalLink,
  jmCdOpen: jmContactDetailActions.jmCdOpen,
  jmCdNew: jmContactDetailActions.jmCdNew,
  jmCdToggleEdit: jmContactDetailActions.jmCdToggleEdit,
  jmCdSave: jmContactDetailActions.jmCdSave,
  jmCdNavigate: jmContactDetailActions.jmCdNavigate,
  jmCdMileage: jmContactDetailActions.jmCdMileage,
  jmCdNewInvoice: jmContactDetailActions.jmCdNewInvoice,
  jmCdOpenInvoice: jmContactDetailActions.jmCdOpenInvoice,
  openInvoicesWorkspace, openInvoicingModal,
  jmInvSwitchTab: jmInvoiceActions.jmInvSwitchTab, jmInvSetYear: jmInvoiceActions.jmInvSetYear, jmInvSetMonth: jmInvoiceActions.jmInvSetMonth,
  jmInvSetStatus: jmInvoiceActions.jmInvSetStatus, jmInvSetLocale: jmInvoiceActions.jmInvSetLocale, jmInvTogglePick: jmInvoiceActions.jmInvTogglePick, jmInvClearPick: jmInvoiceActions.jmInvClearPick,
  jmInvOpenMap: jmInvoiceActions.jmInvOpenMap, jmInvOpenRoute: jmInvoiceActions.jmInvOpenRoute, jmInvExportBatch: jmInvoiceActions.jmInvExportBatch,
  jmInvFabClick: jmInvoiceActions.jmInvFabClick,
  jmInvOpenCreate: jmInvoiceActions.jmInvOpenCreate, jmInvOpenCreateFor: jmInvoiceActions.jmInvOpenCreateFor,
  jmInvBackList: jmInvoiceActions.jmInvBackList, jmInvOpenDetail: jmInvoiceActions.jmInvOpenDetail, jmInvEditDraft: jmInvoiceActions.jmInvEditDraft,
  jmInvFillClient: jmInvoiceActions.jmInvFillClient, jmInvSetDueDays: jmInvoiceActions.jmInvSetDueDays, jmInvSetIncTax: jmInvoiceActions.jmInvSetIncTax,
  jmInvAddLine: jmInvoiceActions.jmInvAddLine, jmInvRemoveLine: jmInvoiceActions.jmInvRemoveLine, jmInvPickService: jmInvoiceActions.jmInvPickService,
  jmInvLiveInput: jmInvoiceActions.jmInvLiveInput, jmInvSubmit: jmInvoiceActions.jmInvSubmit, jmInvTransition: jmInvoiceActions.jmInvTransition,
  jmInvDeleteDraft: jmInvoiceActions.jmInvDeleteDraft, jmInvPrint: jmInvoiceActions.jmInvPrint, jmInvRecordPayment: jmInvoiceActions.jmInvRecordPayment,
  jmInvAddCost: jmInvoiceActions.jmInvAddCost,
  jmSvcOpenNew: jmInvoiceActions.jmSvcOpenNew, jmSvcSave: jmInvoiceActions.jmSvcSave, jmSvcEdit: jmInvoiceActions.jmSvcEdit,
  jmSvcEditCancel: jmInvoiceActions.jmSvcEditCancel, jmSvcDelete: jmInvoiceActions.jmSvcDelete, jmSvcStartInvoice: jmInvoiceActions.jmSvcStartInvoice,
  jmCliFilter: jmInvoiceActions.jmCliFilter, jmCliSetSort: jmInvoiceActions.jmCliSetSort, jmCliSearch: jmInvoiceActions.jmCliSearch,
  jmCliEdit: jmInvoiceActions.jmCliEdit, jmCliSave: jmInvoiceActions.jmCliSave,
  jmUpgradeLegacyBP: jmInvoiceActions.jmUpgradeLegacyBP,
  openContractsWorkspace,
  jmCtrSwitchTab: jmContractActions.jmCtrSwitchTab, jmCtrOpenCreate: jmContractActions.jmCtrOpenCreate, jmCtrBackList: jmContractActions.jmCtrBackList,
  jmCtrOpenDetail: jmContractActions.jmCtrOpenDetail, jmCtrEdit: jmContractActions.jmCtrEdit, jmCtrSetIncTax: jmContractActions.jmCtrSetIncTax,
  jmCtrAddLine: jmContractActions.jmCtrAddLine, jmCtrRemoveLine: jmContractActions.jmCtrRemoveLine, jmCtrUseClause: jmContractActions.jmCtrUseClause,
  jmCtrLiveInput: jmContractActions.jmCtrLiveInput, jmCtrSubmit: jmContractActions.jmCtrSubmit, jmCtrTransition: jmContractActions.jmCtrTransition,
  jmCtrConvert: jmContractActions.jmCtrConvert, jmCtrPrint: jmContractActions.jmCtrPrint, jmCtrAddCost: jmContractActions.jmCtrAddCost,
  jmSubSetYear: jmContractActions.jmSubSetYear, jmSubAddExpense: jmContractActions.jmSubAddExpense, jmSubPrint: jmContractActions.jmSubPrint,
  openPayrollModal,
  jmPaySwitchTab: jmPayrollActions.jmPaySwitchTab, jmPaySetYear: jmPayrollActions.jmPaySetYear, jmPaySetMonth: jmPayrollActions.jmPaySetMonth,
  jmPaySetLocale: jmPayrollActions.jmPaySetLocale, jmPaySetTemplate: jmPayrollActions.jmPaySetTemplate,
  jmPayFabClick: jmPayrollActions.jmPayFabClick, jmPayOpenFreqRun: jmPayrollActions.jmPayOpenFreqRun,
  jmPayOpenRunNew: jmPayrollActions.jmPayOpenRunNew,
  jmPayBackList: jmPayrollActions.jmPayBackList, jmPayOpenRunDetail: jmPayrollActions.jmPayOpenRunDetail, jmPayEditRun: jmPayrollActions.jmPayEditRun,
  jmPayToggleSlip: jmPayrollActions.jmPayToggleSlip, jmPayToggleManualTax: jmPayrollActions.jmPayToggleManualTax, jmPayLiveInput: jmPayrollActions.jmPayLiveInput, jmPaySubmitRun: jmPayrollActions.jmPaySubmitRun,
  jmPayTransition: jmPayrollActions.jmPayTransition, jmPayPrintSlips: jmPayrollActions.jmPayPrintSlips,
  jmPayQuickSlip: jmPayrollActions.jmPayQuickSlip, jmPayQuickYearEnd: jmPayrollActions.jmPayQuickYearEnd,
  jmPayOpenEmpNew: jmPayrollActions.jmPayOpenEmpNew, jmPayEditEmp: jmPayrollActions.jmPayEditEmp, jmPayCloseEmpForm: jmPayrollActions.jmPayCloseEmpForm,
  jmPaySwitchEmpType: jmPayrollActions.jmPaySwitchEmpType, jmPaySaveEmp: jmPayrollActions.jmPaySaveEmp, jmPayPrintYearEnd: jmPayrollActions.jmPayPrintYearEnd, jmPayExportCsv: jmPayrollActions.jmPayExportCsv, jmPayExportNetPay: jmPayrollActions.jmPayExportNetPay,
  jmPayOpenCompany: jmPayrollActions.jmPayOpenCompany, jmPaySaveCompany: jmPayrollActions.jmPaySaveCompany,
  openClientsMapModal, setClientsMapFilter, filterClientsMap, geocodeMissingClientPins, mileageForClient,
  jmMapSetRole: jmMapActions.jmMapSetRole, jmMapClearScope: jmMapActions.jmMapClearScope,
  jmMapZoom: jmMapActions.jmMapZoom, jmMapFit: jmMapActions.jmMapFit,
  jmMapSelectPin: jmMapActions.jmMapSelectPin, jmMapOpenNav: jmMapActions.jmMapOpenNav, jmMapEditContact: jmMapActions.jmMapEditContact,
  openCapsuleDocModal, closeCapsuleModal, previewCapsuleDoc, submitCapsuleDoc,
  synthesizeCapsuleFromInput, installSynthesizedCapsule, applyEvolutionSuggestion,
  undoLastAdaptation, removeAdaptiveChip, deleteLearnedRule, generateEvolutionRfc,
  handleTaxPackChange, activateTaxPack: () => activateTaxPack(openSettings),
  setKeypadType, setKeypadTax, setKeypadRate, pressKey, commitKeypad,
  setAppLock: (on) => NATIVE?.post({ type: 'setAppLock', on }),
  checkAppUpdate,
  openJoshMoneyImport, previewJoshMoney, confirmJoshMoneyImport,
  triggerNativeSTT, startCloudWhisperSTT, toggleSttLang, dismissSTT, confirmSTTAndSend, toggleHandsFreeCall,
  captureReceipt, uploadReceipt, connectDriveForReceipt, previewReceiptByDriveId, discardReceipt,
  openManifestDrawer, closeManifestDrawer,
  resetToDemoSeed: () => openSettings(),
  syncNow: (opts = { manual: true }) => syncNow(opts).then(refreshCloudSection),
  cloudRequestCode, openBankImport, proposeBankImport, markBankReconciled, openMigrationImport, stageMigration, exportJournal, openMcpConnections, revokeMcpConnectionUi, makeStaticMcpToken, toggleWebPushUi, setConnectionWebhookUi, requeueDeadProposalUi, clearDeadProposalUi, setNotifyPrefUi, requestNotifyPermissionUi, copyMcpUrlUi, addTrustRule, saveTrustRuleLimits, toggleTrustRuleEnabled, deleteTrustRule, undoTrustBatch, toggleDirectPostUi, viewMcpFileUi, retryMcpFileUi, deleteMcpFileUi, saveMcpFileRetentionUi, cleanupMcpFilesUi, cloudSignOut, openDeleteAccountConfirm, confirmDeleteAccount, setCloudUrl,
  openBackupRestore, confirmCloudRestore, doCloudRestore, confirmLocalRestore, doLocalRestore, openDeleteBookConfirm, doDeleteBook,
  _debug: () => ({ manifest: wb.manifest, k: wb.k, cloud: wb.cloud }),
};

boot();
