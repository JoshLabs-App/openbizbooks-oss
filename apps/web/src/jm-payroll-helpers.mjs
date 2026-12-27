// 用途：工资工作台表单初始化、DOM 同步、发薪参数构造与年度 YTD 整分汇总辅助。

import { maskTaxId } from './jm-doc-export.mjs';
import { centsToArg, today } from './wb-state.mjs';

export const PAYSLIP_LOCALE_OPTS = [
  { value: 'zh', label: '中文' },
  { value: 'en', label: 'EN' },
  { value: 'bi', label: '双语' },
];

export const PAYSLIP_TEMPLATE_OPTS = [
  { value: 'ca_stub', label: '加拿大版' },
  { value: 'ca_statement', label: '加拿大表格版' },
  { value: 'standard', label: '标准版' },
];

export const normVacPct = (v) => {
  const n = Number(v || 0);
  return n > 0 && n <= 1 ? Math.round(n * 10000) / 100 : n;
};

export function createEmployeeFormState(existing, bk) {
  if (existing) {
    const p = existing.payload || {};
    return {
      id: existing.id, name: p.name || '', role: p.role || p.jobTitle || '', employeeNumber: p.employeeNumber || '',
      hireDate: p.hireDate || '', phone: p.phone || '', email: p.email || '',
      existingSin: '', sinMasked: p.sinMasked || (p.sinLast3 ? `***-***-${p.sinLast3}` : '') || maskTaxId(p.sin || ''), address: p.address || '',
      region: p.province || p.state || bk.region || 'ON', frequency: p.frequency || 'biweekly', payType: p.payType || 'monthly',
      monthlyRate: centsToArg(p.monthlyRateCents ?? p.grossPayCents ?? 0),
      hourlyRate: p.hourlyRateCents ? centsToArg(p.hourlyRateCents) : (p.hourlyRate ? String(p.hourlyRate) : ''),
      defaultHours: String(p.defaultHours || 80),
      vacEarly: String(normVacPct(p.vacationRateEarly ?? p.vacationPayRateEarly ?? 0.04)),
      vacLate: String(normVacPct(p.vacationRateLate ?? p.vacationPayRateLate ?? 0.06)),
      td1Fed: (p.td1?.federalTotalClaim ?? p.td1?.federal_total_claim ?? p.td1?.federalClaimAmount) ? String(p.td1?.federalTotalClaim ?? p.td1?.federal_total_claim ?? p.td1?.federalClaimAmount) : '',
      td1Prov: (p.td1?.provincialTotalClaim ?? p.td1?.provincial_total_claim ?? p.td1?.provincialClaimAmount) ? String(p.td1?.provincialTotalClaim ?? p.td1?.provincial_total_claim ?? p.td1?.provincialClaimAmount) : '',
      td1Extra: (p.td1?.extraTaxPerPeriod ?? p.td1?.extra_tax_per_period ?? p.td1?.additionalTaxPerPay) ? String(p.td1?.extraTaxPerPeriod ?? p.td1?.extra_tax_per_period ?? p.td1?.additionalTaxPerPay) : '',
      w4Status: ({ married: 'married_joint', head: 'head_of_household' }[p.w4?.filingStatus ?? p.w4?.filing_status] || p.w4?.filingStatus || p.w4?.filing_status || 'single'),
      w4Extra: (p.w4?.extraPerPeriod ?? p.w4?.extra_per_period ?? p.w4?.extraWithholding) ? String(p.w4?.extraPerPeriod ?? p.w4?.extra_per_period ?? p.w4?.extraWithholding) : '',
      localTaxCode: p.localTaxCode || '', active: p.active !== false && existing.status !== 'archived', note: p.note || '',
      paymentMethod: p.paymentMethod || '', bankInstitution: p.bankInstitution || '', bankTransit: p.bankTransit || '', bankAccountLast4: p.bankAccountLast4 || '', ddAuthorizedDate: p.directDepositAuthorizedDate || '',
    };
  }
  return {
    id: '', name: '', role: '', employeeNumber: '', hireDate: today().slice(0, 7), phone: '', email: '',
    existingSin: '', sinMasked: '', address: '', region: bk.region || (bk.country === 'US' ? 'NY' : 'ON'),
    frequency: 'biweekly', payType: 'monthly', monthlyRate: '', hourlyRate: '', defaultHours: '80',
    vacEarly: '4', vacLate: '6', td1Fed: '', td1Prov: '', td1Extra: '', w4Status: 'single', w4Extra: '', localTaxCode: '', active: true, note: '',
    paymentMethod: '', bankInstitution: '', bankTransit: '', bankAccountLast4: '', ddAuthorizedDate: '',
  };
}

export function createRunFormState({ existing = null, freqFilter = '', emps = [], yearFilter = 0, monthFilter = 0 }) {
  const t = today();
  const ym = yearFilter > 0 && monthFilter > 0 ? `${yearFilter}-${String(monthFilter).padStart(2, '0')}` : t.slice(0, 7);
  if (existing) {
    const p = existing.payload || {};
    const byEmp = Object.fromEntries((p.payslips || []).map((s) => [s.employeeId, s]));
    return {
      payRunId: existing.id,
      frequency: p.frequency || '',
      payDate: p.payDate || existing.docDate || t,
      periodStart: p.periodStart || `${ym}-01`,
      periodEnd: p.periodEnd || t,
      memo: p.memo || '',
      items: emps.map((e) => {
        const s = byEmp[e.id], ep = e.payload || {}, ot = s?.oneTimeCents || {};
        const isUsSlip = (s?.country || p.country) === 'US', manualTax = Boolean(s?.manualTaxOverride);
        const cArg = (v) => (v ? centsToArg(v) : '');
        return {
          empId: e.id, name: ep.name || e.docNumber, frequency: ep.frequency || 'biweekly', checked: Boolean(s),
          payMode: s?.payMode || ep.payType || 'monthly',
          grossPay: s ? centsToArg(s.regularGrossCents ?? s.grossCents ?? 0) : centsToArg(ep.grossPayCents ?? 0),
          hours: String(s?.hours ?? ep.defaultHours ?? 80),
          hourlyRate: centsToArg(s?.hourlyRateCents ?? ep.hourlyRateCents ?? 0),
          autoVac: s ? Boolean((ot.vacation ?? s?.vacationPayCents ?? 0) > 0) : (ep.payType === 'hourly'),
          bonusPay: cArg(ot.bonus ?? s?.bonusPayCents), vacationPay: cArg(ot.vacation ?? s?.vacationPayCents),
          overtimePay: cArg(ot.overtime ?? s?.overtimePayCents), commissionPay: cArg(ot.commission ?? s?.commissionPayCents),
          retroPay: cArg(ot.retro ?? s?.retroPayCents), allowancePay: cArg(ot.allowance ?? s?.allowancePayCents),
          otherTaxable: cArg(ot.otherTaxable ?? s?.otherTaxableCents), otherDeduction: cArg(ot.otherDeduction ?? s?.otherDeductionCents),
          manualTax,
          fedTax: manualTax && s?.federalTaxCents != null ? centsToArg(s.federalTaxCents) : '',
          provTax: manualTax && s?.provincialOrStateTaxCents != null ? centsToArg(s.provincialOrStateTaxCents) : '',
          cppOrSsEe: manualTax ? centsToArg(isUsSlip ? (s?.ssEmployeeCents ?? 0) : (s?.cppEmployeeCents ?? 0)) : '',
          eiOrMedEe: manualTax ? centsToArg(isUsSlip ? (s?.medicareEmployeeCents ?? 0) : (s?.eiEmployeeCents ?? 0)) : '',
        };
      }),
    };
  }
  return {
    payRunId: '', frequency: freqFilter || '', payDate: t, periodStart: `${ym}-01`, periodEnd: t, memo: '',
    items: emps.map((e) => {
      const ep = e.payload || {}, empFreq = ep.frequency || 'biweekly';
      return {
        empId: e.id, name: ep.name || e.docNumber, frequency: empFreq, checked: !freqFilter || empFreq === freqFilter,
        payMode: ep.payType || 'monthly', grossPay: centsToArg(ep.monthlyRateCents ?? ep.grossPayCents ?? 0),
        hours: String(ep.defaultHours || 80), hourlyRate: ep.hourlyRateCents ? centsToArg(ep.hourlyRateCents) : (ep.hourlyRate ? String(ep.hourlyRate) : ''),
        autoVac: ep.payType === 'hourly', bonusPay: '', vacationPay: '', overtimePay: '', commissionPay: '',
        retroPay: '', allowancePay: '', otherTaxable: '', otherDeduction: '', manualTax: false,
        fedTax: '', provTax: '', cppOrSsEe: '', eiOrMedEe: '',
      };
    }),
  };
}

export function buildPayRunPayloadArgs(runForm, isUs) {
  const clean = (s) => String(s ?? '').replace(/[$,\s]/g, '').trim();
  const items = runForm.items.filter((x) => x.checked).map((it) => {
    const o = { employee_id: it.empId, pay_mode: it.payMode, auto_vacation: it.autoVac };
    if (it.payMode === 'hourly') {
      if (clean(it.hours)) o.hours = Number(clean(it.hours));
      if (clean(it.hourlyRate)) o.hourly_rate = clean(it.hourlyRate);
    } else if (clean(it.grossPay)) o.gross_pay = clean(it.grossPay);
    for (const [k, argK] of [['bonusPay', 'bonus_pay'], ['vacationPay', 'vacation_pay'], ['overtimePay', 'overtime_pay'], ['commissionPay', 'commission_pay'], ['retroPay', 'retro_pay'], ['allowancePay', 'allowance_pay'], ['otherTaxable', 'other_taxable'], ['otherDeduction', 'other_deduction']]) {
      if (clean(it[k]) && Number(clean(it[k])) > 0) o[argK] = clean(it[k]);
    }
    if (it.manualTax) {
      if (clean(it.fedTax) !== '') o.override_federal_tax = clean(it.fedTax);
      if (clean(it.provTax) !== '') o[isUs ? 'override_state_tax' : 'override_provincial_tax'] = clean(it.provTax);
      if (clean(it.cppOrSsEe) !== '') o[isUs ? 'override_ss_employee' : 'override_cpp_employee'] = clean(it.cppOrSsEe);
      if (clean(it.eiOrMedEe) !== '') o[isUs ? 'override_medicare_employee' : 'override_ei_employee'] = clean(it.eiOrMedEe);
    }
    return o;
  });
  const a = { pay_date: runForm.payDate || today(), period_start: runForm.periodStart || undefined, period_end: runForm.periodEnd || undefined, memo: runForm.memo.trim(), items };
  if (runForm.payRunId) a.pay_run_id = runForm.payRunId;
  return a;
}

export function buildPayrollSlipContext({ targetDoc, allEmps, allRuns }) {
  const employeesById = Object.fromEntries(allEmps.map((e) => [e.id, e]));
  const targetDate = targetDoc?.payload?.payDate || targetDoc?.docDate || today();
  const targetYear = String(targetDate).slice(0, 4);
  const runs = allRuns
    .filter((r) => {
      const rd = String(r.payload?.payDate || r.docDate || '');
      if (!targetYear || !rd.startsWith(`${targetYear}-`)) return false;
      if (r.id === targetDoc?.id) return true;
      return r.status !== 'draft' && rd <= targetDate;
    })
    .sort((a, b) => String(a.payload?.payDate || a.docDate || '').localeCompare(String(b.payload?.payDate || b.docDate || '')));

  const ytdByEmployee = {};
  const initAcc = (empId) => {
    if (ytdByEmployee[empId]) return ytdByEmployee[empId];
    const ep = employeesById[empId]?.payload || {};
    const p = ep.ytd || {};
    const isQc = (ep.province || '') === 'QC';
    const toC = (v) => Math.round(Number(v || 0) * 100);
    const baseGross = toC(p.pensionableEarnings || p.insurableEarnings || 0);
    const baseTax = toC(p.incomeTax || 0);
    const baseCpp = toC(isQc ? (p.qppContributions || p.cppContributions || 0) : (p.cppContributions || 0));
    const baseCpp2 = toC(isQc ? (p.qpp2Contributions || p.cpp2Contributions || 0) : (p.cpp2Contributions || 0));
    const baseEi = toC(p.eiPremiums || 0);
    const baseQpip = toC(p.qpipPremiums || 0);
    const baseTaxes = baseTax + baseCpp + baseCpp2 + baseEi + baseQpip;
    const baseErEi = Math.round(baseEi * 1.4);
    const baseEr = baseCpp + baseErEi + baseQpip;
    ytdByEmployee[empId] = {
      regularGrossCents: baseGross, vacationCents: 0, bonusCents: 0, overtimeCents: 0,
      commissionCents: 0, retroCents: 0, allowanceCents: 0, otherTaxableCents: 0,
      grossCents: baseGross, federalTaxCents: baseTax, provincialOrStateTaxCents: 0,
      localTaxCents: 0, incomeTaxCombinedCents: baseTax,
      cppEmployeeCents: baseCpp, cpp2EmployeeCents: baseCpp2, eiEmployeeCents: baseEi, qpipEmployeeCents: baseQpip,
      ssEmployeeCents: 0, medicareEmployeeCents: 0, addMedicareEmployeeCents: 0,
      otherDeductionCents: 0, taxesTotalCents: baseTaxes, employeeWithheldCents: baseTaxes,
      netPayCents: Math.max(0, baseGross - baseTaxes),
      cppEmployerCents: baseCpp, eiEmployerCents: baseErEi, qpipEmployerCents: baseQpip,
      ssEmployerCents: 0, medicareEmployerCents: 0, totalExpenseCents: baseGross + baseEr,
    };
    return ytdByEmployee[empId];
  };

  for (const run of runs) {
    for (const s of (run.payload?.payslips || [])) {
      if (!s.employeeId) continue;
      const acc = initAcc(s.employeeId);
      const ot = s.oneTimeCents || {};
      const vacC = Number(ot.vacation ?? s.vacationPayCents ?? 0);
      const bonusC = Number(ot.bonus ?? s.bonusPayCents ?? 0);
      const otC = Number(ot.overtime ?? s.overtimePayCents ?? 0);
      const commC = Number(ot.commission ?? s.commissionPayCents ?? 0);
      const retroC = Number(ot.retro ?? s.retroPayCents ?? 0);
      const allowC = Number(ot.allowance ?? s.allowancePayCents ?? 0);
      const otherTaxC = Number(ot.otherTaxable ?? s.otherTaxableCents ?? 0);
      const oneTimeSum = vacC + bonusC + otC + commC + retroC + allowC + otherTaxC;
      const regC = Number(s.regularGrossCents ?? Math.max(0, Number(s.grossCents || 0) - oneTimeSum));
      const curOtherDed = Number(s.otherDeductionCents || 0);
      const curTaxes = Math.max(0, Number(s.employeeWithheldCents || 0) - curOtherDed);
      acc.regularGrossCents += regC;
      acc.vacationCents += vacC; acc.bonusCents += bonusC; acc.overtimeCents += otC;
      acc.commissionCents += commC; acc.retroCents += retroC; acc.allowanceCents += allowC; acc.otherTaxableCents += otherTaxC;
      acc.grossCents += Number(s.grossCents || 0);
      acc.federalTaxCents += Number(s.federalTaxCents || 0);
      acc.provincialOrStateTaxCents += Number(s.provincialOrStateTaxCents || 0);
      acc.localTaxCents += Number(s.localTaxCents || 0);
      acc.incomeTaxCombinedCents += Number(s.incomeTaxCombinedCents || ((s.federalTaxCents || 0) + (s.provincialOrStateTaxCents || 0) + (s.localTaxCents || 0)) || s.incomeTaxCents || 0);
      acc.cppEmployeeCents += Number(s.cppEmployeeCents || 0);
      acc.cpp2EmployeeCents += Number(s.cpp2EmployeeCents || 0);
      acc.eiEmployeeCents += Number(s.eiEmployeeCents || 0);
      acc.qpipEmployeeCents += Number(s.qpipEmployeeCents || 0);
      acc.ssEmployeeCents += Number(s.ssEmployeeCents || 0);
      acc.medicareEmployeeCents += Number(s.medicareEmployeeCents || 0);
      acc.addMedicareEmployeeCents += Number(s.addMedicareEmployeeCents || 0);
      acc.otherDeductionCents += curOtherDed;
      acc.taxesTotalCents += curTaxes;
      acc.employeeWithheldCents += Number(s.employeeWithheldCents || 0);
      acc.netPayCents += Number(s.netPayCents || 0);
      acc.cppEmployerCents += Number(s.cppEmployerCents || 0);
      acc.eiEmployerCents += Number(s.eiEmployerCents || 0);
      acc.qpipEmployerCents += Number(s.qpipEmployerCents || 0);
      acc.ssEmployerCents += Number(s.ssEmployerCents || 0);
      acc.medicareEmployerCents += Number(s.medicareEmployerCents || 0);
      acc.totalExpenseCents += Number(s.totalExpenseCents || (Number(s.grossCents || 0) + Number(s.employerContribCents || 0)));
    }
  }
  return { ytdByEmployee, employeesById };
}

/** Resolves payroll header metadata with fallback from latest invoicing companySnapshot. */
export function resolvePayrollBook(bk = {}, invDocs = []) {
  const snap = [...(Array.isArray(invDocs) ? invDocs : [])]
    .sort((a, b) => String(b?.docDate || '').localeCompare(String(a?.docDate || '')))
    .map((d) => d?.payload?.companySnapshot)
    .find((c) => c && (c.name || c.address || c.phone || c.email || c.taxNumber));
  if (!snap) return bk;
  const prof = bk.profile || {};
  return {
    ...bk,
    legalName: bk.legalName || snap.name || '',
    taxRegistrationNumber: bk.taxRegistrationNumber || snap.taxNumber || '',
    profile: {
      ...prof,
      address: prof.address || snap.address || '',
      phone: prof.phone || snap.phone || '',
      email: prof.email || snap.email || '',
    },
  };
}

/** Renders 1-click company header modal for payroll slips (no hardcoded colors). */
export function renderPayrollCompanyModalHtml(bk = {}, esc = (s) => String(s ?? '')) {
  const prof = bk.profile || {};
  return `
    <div class="mf-head"><div style="font-weight:700;font-size:var(--fs-lg);">工资单公司抬头信息</div><button type="button" class="btn btn-secondary btn-xs" onclick="window.OBB.app.closeModal('obb-pay-company')">关闭</button></div>
    <div class="mf-form">
      <div class="mf-hint">将同步保存到当前账本资料，并直接显示在加拿大版与标准版工资单顶部和页脚。</div>
      <label class="mf-field" style="margin-top:var(--space-2);"><span class="mf-label">公司法定 / 抬头名称</span><input class="mf-input" id="jm-pay-co-legal" value="${esc(bk.legalName || bk.name || '')}" placeholder="例如 10949655 Canada Inc."></label>
      <label class="mf-field"><span class="mf-label">公司地址</span><textarea class="mf-input" id="jm-pay-co-addr" rows="2" placeholder="Room 200, 28 Fulton Way, Richmond Hill, ON L4B1J5">${esc(prof.address || '')}</textarea></label>
      <div class="mf-row">
        <label class="mf-field"><span class="mf-label">公司电话</span><input class="mf-input" id="jm-pay-co-phone" value="${esc(prof.phone || '')}" placeholder="选填"></label>
        <label class="mf-field"><span class="mf-label">公司邮箱</span><input class="mf-input" id="jm-pay-co-email" value="${esc(prof.email || '')}" placeholder="选填"></label>
      </div>
      <label class="mf-field"><span class="mf-label">商业税号 (BN / EIN / GST)</span><input class="mf-input" id="jm-pay-co-bn" value="${esc(bk.taxRegistrationNumber || '')}" placeholder="选填，例如 123456789RP0001"></label>
      <div class="mf-actions" style="margin-top:10px;">
        <button type="button" class="btn btn-secondary btn-sm" onclick="window.OBB.app.closeModal('obb-pay-company')">取消</button>
        <button type="button" class="btn btn-primary btn-sm" onclick="window.OBB.app.jmPaySaveCompany()">保存并更新工资单</button>
      </div>
    </div>`;
}
