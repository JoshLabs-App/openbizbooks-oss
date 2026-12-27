// 用途：给会计师的交接说明纯文本生成（中英双语，英文模式零中文）。

export function gstSummaryLine(s, formatAmt, lang = 'zh') {
  const g = s?.gstHst;
  if (!g) return '';
  const net = g.netPayableCents !== undefined ? formatAmt(g.netPayableCents, { sign: true })
    : g.netPayable !== undefined ? `${s.currency || ''} ${g.netPayable}`
    : g.netTax !== undefined ? `${s.currency || ''} ${Number(g.netTax).toFixed(2)}`
    : null;
  const col = g.collectedCents !== undefined ? formatAmt(g.collectedCents)
    : g.collected !== undefined ? `${g.collected}`
    : g.line103 !== undefined ? `${Number(g.line103).toFixed(2)}`
    : null;
  const itc = g.itcCents !== undefined ? formatAmt(g.itcCents)
    : g.itc !== undefined ? `${g.itc}`
    : g.line106 !== undefined ? `${Number(g.line106).toFixed(2)}`
    : null;
  if (net === null) return '';
  const parts = [];
  if (col !== null) parts.push(lang === 'en' ? `collected ${col}` : `代收 ${col}`);
  if (itc !== null) parts.push(lang === 'en' ? `input tax credits ${itc}` : `进项抵扣 ${itc}`);
  parts.push(lang === 'en' ? `net payable/(refund) ${net}` : `净应缴/退 ${net}`);
  return lang === 'en' ? `GST/HST: ${parts.join(' · ')}` : `GST/HST 口径：${parts.join(' · ')}`;
}

export function buildAccountantNote(summary, formatAmt, lang = 'zh') {
  const s = summary || {};
  if (lang === 'en') {
    const af = s.auditFindings || {};
    const tb = s.trialBalance?.isBalanced ? 'fully balanced (debits = credits)' : 'has entries to review';
    const gst = gstSummaryLine(s, formatAmt, 'en');
    return [
      `[${s.year} bookkeeping handover — ${s.legalName || s.bookName}]`,
      `· Region & currency: ${s.country}-${s.region} (${s.currency}); tax form basis: ${s.taxFormName}`,
      ...(s.periodStart && s.periodEnd ? [`· Reporting period: ${s.periodStart} to ${s.periodEnd}`] : []),
      `· Double-entry trial balance: ${tb} (${s.transactionsCount} posted entries, ${s.receiptsWithDriveCount} with links to original receipts in cloud storage)`,
      `· Revenue before tax this year: ${formatAmt(s.revenueCents)}`,
      `· Operating expenses before tax this year: ${formatAmt(s.expenseCents)}`,
      `· Net income on the books: ${formatAmt(s.netIncomeCents, { sign: true })}`,
      ...(gst ? [`· ${gst}`] : []),
      `· Worth noting: ${af.overdueInvoiceCount || 0} overdue unpaid invoices (${formatAmt(af.overdueReceivableCents || 0)}), ${af.missingReceiptCount || 0} entries of $100 or more still missing receipts, ${af.duplicateExpenseCount || 0} same-day same-amount groups to review.`,
      'Attached: tax summary CSVs, trial balance, journal entries, receipt link list, and the full SQLite ledger file.',
    ].join('\n');
  }
  const af = s.auditFindings || {};
  const tbText = s.trialBalance?.isBalanced ? '已全部借贷配平' : '存在待核对分录';
  const govNotes = Array.isArray(af.ownerGovernanceNotesZh) ? af.ownerGovernanceNotesZh.filter(Boolean) : [];
  const lines = [
    `【${s.year} 年度账目交接说明 — ${s.legalName || s.bookName}】`,
    `· 地区与币种：${s.country}-${s.region}（${s.currency}），税表口径：${s.taxFormName}`,
    ...(s.periodStart && s.periodEnd ? [`· 报表核算期间：${s.periodStart} 至 ${s.periodEnd}`] : []),
    `· 复式试算平衡：${tbText}（共 ${s.transactionsCount} 笔已入账记录，其中 ${s.receiptsWithDriveCount} 笔附网盘原始小票链接）`,
    `· 本年不含税营业收入：${formatAmt(s.revenueCents)}`,
    `· 本年不含税经营支出：${formatAmt(s.expenseCents)}`,
    `· 本年账面净利润：${formatAmt(s.netIncomeCents, { sign: true })}`,
    `· 待留意事项：逾期未收发票 ${af.overdueInvoiceCount || 0} 张（${formatAmt(af.overdueReceivableCents || 0)}）、满 $100 待补小票 ${af.missingReceiptCount || 0} 笔、同日同额待核对 ${af.duplicateExpenseCount || 0} 组。`,
    ...(govNotes.length ? [`· 老板已归档确认说明：${govNotes.join('；')}`] : []),
    '随附税表汇总 CSV、试算平衡表、分录及小票原图链接清单与完整 SQLite 账本文件。',
  ];
  return lines.join('\n');
}

