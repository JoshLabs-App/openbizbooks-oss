// 用途：本地离线工具合成器（主动提醒规则、押金/待摊/退货/换汇/抽成拆单、比例分摊、居家办公、月供、报价与明细分析）。

import { wb, today, centsToArg, rpc } from "./wb-state.mjs";

function extractAllDollarsCents(s) {
  const cleaned = String(s || '').replace(/\b20\d{2}-\d{2}-\d{2}\b/g, ' ');
  const out = [];
  for (const m of cleaned.matchAll(/(?:\$|¥|￥|CAD|USD)?\s*(\d{1,3}(?:,\d{3})+(?:\.\d{1,2})?|\d+(?:\.\d{1,2})?)/gi)) {
    const clean = m[1].replace(/,/g, '');
    const r = rpc('keypad.evaluate', { expression: clean });
    if (r.valid && r.cents > 0) out.push({ raw: m[0], num: Number(clean), cents: r.cents });
  }
  return out;
}

function extractFirstDollarsCents(s) {
  const all = extractAllDollarsCents(s);
  return all.length ? all[0].cents : null;
}

function synthesizeProbeWheel(s) {
  if (/(不要|别|不再|不用|取消|关闭|关掉|去掉|移除|隐藏|屏蔽|忽略|暂停|延后|推迟|恢复|撤销|归档|小票|收据|receipt|don'?t\s+remind|stop\s+remind|mute|dismiss|snooze)/i.test(s)) {
    return null;
  }
  if (!/(盯着|监控|监测|预警|(?:超|超过|超出|高于|低于|少于|跌破|满)\s*(?:\$|¥|￥)?\s*\d[\d,.]*.*(?:提醒|告诉我|预警|报警|通知)|alert\s+me\s+(?:if|when)|watch\s+(?:monthly|my))/i.test(s)) {
    return null;
  }
  const thresholdCents = extractFirstDollarsCents(s);
  if (!thresholdCents) return null;
  const operator = /(低于|少于|不足|跌破|小于|below|under|less\s+than)/i.test(s) ? 'lt' : 'gt';
  const period = /(每月|本月|月度|当月|这个月|monthly|this\s+month)/i.test(s) ? 'this_month'
    : /(每季|本季|季度|quarter)/i.test(s) ? 'this_quarter'
    : /(每年|今年|年度|year)/i.test(s) ? 'this_year' : 'this_month';

  let slug = 'watch_total_expense';
  let title = '当期总支出预算盯梢';
  let alertTitle = '总支出超出设定预警线';
  let severity = 'warning';
  let metricBinding = { kind: 'expense_sum', period };

  if (/(现金|存款|余额|银行|cash|bank\s*balance)/i.test(s)) {
    slug = 'watch_cash_floor';
    title = '账上现金安全水位盯梢';
    alertTitle = operator === 'lt' ? '账上现金低于安全水位' : '账上现金达到设定水位';
    severity = operator === 'lt' ? 'action_required' : 'info';
    metricBinding = { kind: 'cash_balance', period: 'all' };
  } else if (/(欠款|应收|未收|逾期|receivable|unpaid)/i.test(s)) {
    slug = 'watch_receivable_cap';
    title = '客户未收欠款盯梢';
    alertTitle = '未收欠款超过警戒线';
    severity = 'action_required';
    metricBinding = { kind: 'receivable_open', period: 'all' };
  } else if (/(餐饮|吃喝|请客|饭费|咖啡|meals?|dining)/i.test(s)) {
    slug = 'watch_meals_budget';
    title = '餐饮招待费预算盯梢';
    alertTitle = '餐饮招待支出超预算';
    metricBinding = { kind: 'expense_sum', account: '8523', period };
  } else if (/(油费|加油|车费|养车|车辆|fuel|gas|vehicle)/i.test(s)) {
    slug = 'watch_vehicle_budget';
    title = '车辆与油费预算盯梢';
    alertTitle = '车辆油费超出预警线';
    metricBinding = { kind: 'expense_sum', account: '9281', period };
  } else if (/(办公|耗材|软件|订阅|office|software)/i.test(s)) {
    slug = 'watch_office_budget';
    title = '办公与软件费预算盯梢';
    alertTitle = '办公/软件支出超预算';
    metricBinding = { kind: 'expense_sum', account: '8810', period };
  } else if (/(收入|营业额|进账|revenue|sales)/i.test(s)) {
    slug = 'watch_revenue_target';
    title = '营业收入目标盯梢';
    alertTitle = operator === 'lt' ? '当期收入低于目标线' : '当期收入突破目标线';
    severity = operator === 'lt' ? 'warning' : 'info';
    metricBinding = { kind: 'income_sum', period };
  }

  return {
    mode: 'wheel_probe',
    explanation: '已为你设好主动提醒规则，每次打开账本时都会自动巡检并提醒。',
    wheel: {
      slug,
      title,
      alertTitle,
      severity,
      operator,
      thresholdCents,
      metricBinding,
      triggers: [title, s.slice(0, 24)],
    },
  };
}

export function trySynthesizeLocalWheel(raw, todayStr = today(), priorMode = null) {
  const s = String(raw || '').trim();
  if (!s) return null;
  const yr = todayStr.slice(0, 4);

  // 0. Custom proactive threshold watchdog probe
  const probeSol = synthesizeProbeWheel(s);
  if (probeSol) return probeSol;

  // 1. Ratio split: e.g. "把 1000 材料费按 6:4 分摊" / "1200 按 7:3 拆分"
  const ratioMatch = s.match(/(\d+(?:\.\d+)?)\s*[:：/]\s*(\d+(?:\.\d+)?)/);
  if (ratioMatch && /(分摊|拆分|比例|分到|split|allocate)/i.test(s)) {
    const a = Number(ratioMatch[1]);
    const b = Number(ratioMatch[2]);
    if (a > 0 && b > 0) {
      const bpsA = Math.round((a * 10000) / (a + b));
      const withoutRatio = s.replace(ratioMatch[0], ' ');
      const totalCents = extractFirstDollarsCents(withoutRatio) || 100_000;
      return {
        mode: 'wheel_formula',
        wheel: {
          slug: 'ratio_expense_split',
          title: '按比例精确分摊测算（零尾差）',
          explanation: '系统按分精确计算第一份并自动用余数补齐第二份，确保两份相加分毫不差。',
          triggers: ['按比例分摊', '比例拆分'],
          inputs: [
            { key: 'total_cents', label: '待分摊总额 ($)', kind: 'cents', defaultCents: totalCents },
            { key: 'part_a_bps', label: 'A 份占比 (%)', kind: 'bps', defaultValue: bpsA },
          ],
          rows: [
            { key: 'share_a_cents', label: 'A 份分摊金额', expr: 'pct(total_cents, part_a_bps)', unit: 'cents', tone: 'expense', highlight: true },
            { key: 'share_b_cents', label: 'B 份分摊金额（精确补余）', expr: 'rem(total_cents, share_a_cents)', unit: 'cents', tone: 'expense', highlight: true },
          ],
          journalTemplate: {
            title: '按比例拆分费用入账',
            memo: s,
            colorRole: 'expense_red',
            lines: [
              { account: '8810', debitVar: 'share_a_cents', memo: `${s}（A 份）` },
              { account: '9270', debitVar: 'share_b_cents', memo: `${s}（B 份）` },
              { account: '1000', creditVar: 'total_cents', memo: s },
            ],
          },
        },
      };
    }
  }

  // 2. Prepaid / Multi-Month Amortization: e.g. "1200 年付商业保险按 12 个月摊销" / "预付 2400 房租分 6 个月分摊"
  if (/(摊销|预付.*分\s*\d+|按\s*\d+\s*(?:个月|期).*(?:摊|分摊)|分\s*\d+\s*(?:个月|期).*(?:摊|分摊)|prepaid.*amortiz|amortiz.*(?:insurance|rent|prepaid))/i.test(s)) {
    const mSpan = s.match(/(?:按|分)\s*(\d{1,3})\s*(?:个月|期)|(\d{1,3})\s*(?:months?|mos?)/i);
    const months = Math.max(2, Number(mSpan?.[1] || mSpan?.[2] || 12));
    const stripped = mSpan ? s.replace(mSpan[0], ' ') : s;
    const totalCents = extractFirstDollarsCents(stripped) || 120_000;
    return {
      mode: 'wheel_formula',
      wheel: {
        slug: 'prepaid_expense_amortization',
        title: '跨期预付费用按月摊销测算器',
        explanation: '首期入当月费用，剩余挂预付/待摊资产科目，末期自动吸收整数分尾差，避免单月利润失真。',
        triggers: ['预付摊销', '年付按月摊销'],
        inputs: [
          { key: 'total_cents', label: '预付总金额 ($)', kind: 'cents', defaultCents: totalCents },
          { key: 'months', label: '摊销总月数 (月)', kind: 'months', defaultValue: months },
        ],
        rows: [
          { key: 'monthly_cents', label: '当期应摊费用（第 1 期）', expr: 'total_cents / months', unit: 'cents', tone: 'expense', highlight: true },
          { key: 'deferred_cents', label: '转入后续待摊余额', expr: 'rem(total_cents, monthly_cents)', unit: 'cents', tone: 'neutral', highlight: true },
          { key: 'last_month_cents', label: '末期补尾差金额', expr: 'total_cents - monthly_cents * (months - 1)', unit: 'cents', tone: 'neutral' },
        ],
        journalTemplate: {
          title: '预付费用首期摊销与待摊挂账',
          memo: s,
          colorRole: 'expense_red',
          lines: [
            { account: '9270', debitVar: 'monthly_cents', memo: `${s}（本期摊销）` },
            { account: '1100', debitVar: 'deferred_cents', memo: `${s}（待摊预付余额）` },
            { account: '1000', creditVar: 'total_cents', memo: s },
          ],
        },
      },
    };
  }

  // 3. Security Deposit / Retainer / Holdback / Employee Advance (NEVER misclassify as taxable revenue/expense!)
  if (/(押金|定金|保证金|质保金|留置金|借支|员工借|security\s*deposit|refundable\s*deposit|damage\s*deposit|retainer|holdback|retainage|employee\s*advance)/i.test(s)) {
    const cents = extractFirstDollarsCents(s);
    if (cents) {
      const amtStr = centsToArg(cents);
      const isHoldback = /(质保金|留置金|holdback|retainage)/i.test(s);
      const wantsStateful = isHoldback || /(台账|到期|提醒|半年后|退押|下月.*扣|扣回)/i.test(s);
      if (wantsStateful) {
        const partyMatch = s.match(/(?:收了?|收到|交了?|付给|给)\s*([^\d，,。.!！\s]{1,16})/);
        return {
          mode: 'wheel_stateful_capsule',
          explanation: '这笔款项带有后续「待退 / 待扣 / 待回收」未结状态，不是一次性收支且不计销售税——已自动为你装配追踪台账并生成首张待确认卡片。',
          existingCapsuleId: isHoldback ? 'mod-holdback' : null,
          capsulePrompt: isHoldback ? '工程质保金留置与到期回收台账' : '客户押金收取与到期退押台账',
          docDraft: {
            customerName: partyMatch?.[1] || '往来方',
            itemTitle: s.slice(0, 32),
            amount: amtStr,
            memo: s,
          },
        };
      }
      const isPaidOut = /(交了?|付了?|支付|借支|员工借|给房东|paid|employee\s*advance)/i.test(s) && !/^(?:收|收到)/.test(s);
      const lines = isPaidOut
        ? [{ account: '1100', debit: amtStr, memo: `${s}（应收押金/借支挂账）` }, { account: '1000', credit: amtStr, memo: s }]
        : [{ account: '1000', debit: amtStr, memo: s }, { account: '2100', credit: amtStr, memo: `${s}（应付待退押金 · 零税额）` }];
      return {
        mode: 'wheel_journal',
        wheel: {
          slug: isPaidOut ? 'refundable_deposit_paid' : 'refundable_deposit_received',
          title: isPaidOut ? '支付押金 / 员工借支（资产挂账 · 零计税）' : '收取押金 / 保证金（负债挂账 · 零计税）',
          explanation: '押金与借支不属于营业收入或当期费用，不产生销售税（$0.00），已按往来资产/负债科目平衡挂账。',
          date: todayStr,
          memo: s,
          color_role: 'neutral',
          lines,
        },
      };
    }
  }

  // 4. Outgoing Customer Refund / Chargeback (contra-revenue, NOT income!)
  if (/(退货|退给客户|客户退款|冲销收入|红字冲销|chargeback|contra[-\s]*revenue)/i.test(s)) {
    const cents = extractFirstDollarsCents(s);
    if (cents) {
      const amtStr = centsToArg(cents);
      return {
        mode: 'wheel_journal',
        wheel: {
          slug: 'customer_refund_contra',
          title: '客户退货退款（冲减营业收入）',
          explanation: '退给客户的款项会冲减营业收入并减少银行存款，不会误算成进账收入。',
          date: todayStr,
          memo: s,
          color_role: 'expense_red',
          lines: [
            { account: '4000', debit: amtStr, memo: `${s}（冲减销售收入）` },
            { account: '1000', credit: amtStr, memo: s },
          ],
        },
      };
    }
  }

  // 5. Multi-number Platform Settlement / Fee Split: e.g. "外卖收款 1850 平台抽成 277.50"
  const allNums = extractAllDollarsCents(s);
  if (allNums.length >= 2 && /(抽成|扣点|平台费|手续费|佣金|commission|platform\s*fee)/i.test(s)) {
    const sorted = [...allNums].sort((x, y) => y.cents - x.cents);
    const grossCents = sorted[0].cents;
    const feeCents = sorted[sorted.length - 1].cents;
    if (grossCents > feeCents) {
      return {
        mode: 'wheel_formula',
        wheel: {
          slug: 'platform_settlement_split',
          title: '平台结算实收与抽成拆单器',
          explanation: '还原总额营业收入、平台抽成费用与银行实收净额三方复式分录，避免只按实到账少记收入与成本。',
          triggers: ['平台抽成拆单', '外卖扣点结算'],
          inputs: [
            { key: 'gross_cents', label: '订单总流水 ($)', kind: 'cents', defaultCents: grossCents },
            { key: 'fee_cents', label: '平台抽成 / 手续费 ($)', kind: 'cents', defaultCents: feeCents },
          ],
          rows: [
            { key: 'net_bank_cents', label: '银行实收净额', expr: 'gross_cents - fee_cents', unit: 'cents', tone: 'income', highlight: true },
            { key: 'fee_ratio_bps', label: '实际抽成比例', expr: 'div_bps(fee_cents, pct(gross_cents, 10000))', unit: 'bps', tone: 'expense' },
          ],
          journalTemplate: {
            title: '平台结算总额与抽成入账',
            memo: s,
            colorRole: 'income_green',
            lines: [
              { account: '1000', debitVar: 'net_bank_cents', memo: `${s}（银行实收）` },
              { account: '9270', debitVar: 'fee_cents', memo: `${s}（平台抽成费）` },
              { account: '4000', creditVar: 'gross_cents', memo: `${s}（订单总额）` },
            ],
          },
        },
      };
    }
  }

  // 6. FX Currency Swap: e.g. "加币账户扣 2760 换了 2000 美金"
  if (allNums.length >= 2 && /(换汇|结汇|外币兑换|换了.*(?:美金|美元|加币|人民币|USD|CAD)|currency\s*exchange|fx\s*swap)/i.test(s)) {
    const fromCents = allNums[0].cents;
    const toCents = allNums[1].cents;
    return {
      mode: 'wheel_formula',
      wheel: {
        slug: 'fx_currency_swap',
        title: '跨币种换汇隐含汇率与调拨测算',
        explanation: '自动反算本次实际成交汇率，并按本位币等值记录内部换汇调拨（不虚增收入与税额）。',
        triggers: ['换汇测算', '结汇汇率'],
        inputs: [
          { key: 'from_cents', label: '转出本位币金额 ($)', kind: 'cents', defaultCents: fromCents },
          { key: 'to_cents', label: '换入外币面值 ($)', kind: 'cents', defaultCents: toCents },
        ],
        rows: [
          { key: 'implied_rate_bps', label: '折算成交汇率比 (本币/外币)', expr: 'div_bps(from_cents, to_cents)', unit: 'bps', tone: 'neutral', highlight: true },
          { key: 'spread_diff_cents', label: '本外币面值差额', expr: 'from_cents - to_cents', unit: 'cents', tone: 'neutral' },
        ],
      },
    };
  }

  // 7. Home-office / Business-use % deduction
  if (/(居家办公|家里办公|家庭办公|home\s*office|公用比例|抵税比例|面积占)/i.test(s)) {
    const pctM = s.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%/);
    const bps = pctM ? Math.round(Number(pctM[1]) * 100) : 1800;
    const withoutPct = pctM ? s.replace(pctM[0], ' ') : s;
    const explicitCents = extractFirstDollarsCents(withoutPct);
    const inputs = [{ key: 'home_bps', label: '办公面积 / 公用占比 (%)', kind: 'bps', defaultValue: bps }];
    const bindings = [];
    let baseVar = 'bill_cents';
    if (explicitCents) {
      inputs.unshift({ key: 'bill_cents', label: '账单总额 ($)', kind: 'cents', defaultCents: explicitCents });
    } else {
      bindings.push({ key: 'ytd_office_cents', label: `${yr} 年已记办公/水电网支出`, kind: 'expense_sum', account: '8810', dateFrom: `${yr}-01-01`, dateTo: `${yr}-12-31` });
      inputs.unshift({ key: 'extra_bill_cents', label: '额外未记账单 ($)', kind: 'cents', defaultCents: 0 });
      baseVar = '(ytd_office_cents + extra_bill_cents)';
    }
    return {
      mode: 'wheel_formula',
      wheel: {
        slug: 'home_office_deduction',
        title: '居家办公费用抵税测算器',
        explanation: '实时读取账本支出并按面积比例计算可抵税金额与个人自担金额；改上方数字可实时重算。',
        triggers: ['居家办公抵税', '家里办公能抵多少'],
        inputs,
        bindings,
        rows: [
          { key: 'base_total_cents', label: '参与分摊基数', expr: baseVar, unit: 'cents', tone: 'neutral' },
          { key: 'deductible_cents', label: '可计入生意抵税金额', expr: 'pct(base_total_cents, home_bps)', unit: 'cents', tone: 'tax', highlight: true },
          { key: 'personal_cents', label: '个人生活自担部分', expr: 'rem(base_total_cents, deductible_cents)', unit: 'cents', tone: 'neutral' },
        ],
        ...(explicitCents
          ? {
            journalTemplate: {
              title: '居家办公公用部分入账',
              memo: s,
              colorRole: 'expense_red',
              lines: [
                { account: '8810', debitVar: 'deductible_cents', memo: '居家办公可抵扣份额' },
                { account: '1000', creditVar: 'deductible_cents', memo: s },
              ],
            },
          }
          : {}),
      },
    };
  }

  // 8. Loan / Lease / Mortgage Monthly Payment Calculator
  if (/(月供|车贷|贷款|分期|按揭|loan|lease\s*payment|amortiz)/i.test(s) && /\d/.test(s)) {
    const rateM = s.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%/);
    const monthsM = s.match(/(\d{1,3})\s*(?:个月|期|months?|mos?)/i);
    const yearsM = !monthsM && s.match(/(\d{1,2})\s*(?:年|years?|yrs?)/i);
    const rateBps = rateM ? Math.round(Number(rateM[1]) * 100) : 650;
    const months = monthsM ? Number(monthsM[1]) : yearsM ? Number(yearsM[1]) * 12 : 36;
    const stripped = s
      .replace(rateM ? rateM[0] : '', ' ')
      .replace(monthsM ? monthsM[0] : '', ' ')
      .replace(yearsM ? yearsM[0] : '', ' ');
    const principal = extractFirstDollarsCents(stripped) || 3_000_000;
    return {
      mode: 'wheel_formula',
      wheel: {
        slug: 'loan_monthly_payment',
        title: '贷款 / 融资月供与总利息测算器',
        explanation: '系统按等额本息精确测算每月月供与总利息成本。',
        triggers: ['算月供', '贷款月供计算器'],
        inputs: [
          { key: 'principal_cents', label: '融资本金 ($)', kind: 'cents', defaultCents: principal },
          { key: 'rate_bps', label: '年化利率 (%)', kind: 'bps', defaultValue: rateBps },
          { key: 'months', label: '还款期数 (月)', kind: 'months', defaultValue: months },
        ],
        rows: [
          { key: 'monthly_pmt', label: '每月应还月供', expr: 'pmt(principal_cents, rate_bps, months)', unit: 'cents', tone: 'expense', highlight: true },
          { key: 'total_paid', label: '本息合计总支出', expr: 'monthly_pmt * months', unit: 'cents', tone: 'neutral' },
          { key: 'total_interest', label: '累计利息成本', expr: 'total_paid - principal_cents', unit: 'cents', tone: 'tax' },
        ],
      },
    };
  }

  // 9. Quote / Margin Pricing Calculator
  if (/(报价|定价|毛利率?|加价|markup|margin)/i.test(s) && /(成本|留|赚|报价|\d+%)/i.test(s)) {
    const pctM = s.match(/(\d{1,2}(?:\.\d{1,2})?)\s*%/);
    const marginBps = pctM ? Math.min(9000, Math.round(Number(pctM[1]) * 100)) : 3500;
    const stripped = pctM ? s.replace(pctM[0], ' ') : s;
    const costCents = extractFirstDollarsCents(stripped) || 100_000;
    const taxBps = Math.round((wb.manifest?.book?.defaultSalesTaxRate || 0.13) * 10000);
    return {
      mode: 'wheel_formula',
      wheel: {
        slug: 'margin_quote_calculator',
        title: '目标毛利反推客户报价器',
        explanation: '按「成本 ÷ (1 − 目标毛利率)」精确反推不含税报价与含税实收总额。',
        triggers: ['报价测算', '毛利反推报价'],
        inputs: [
          { key: 'cost_cents', label: '直接成本 ($)', kind: 'cents', defaultCents: costCents },
          { key: 'margin_bps', label: '目标毛利率 (%)', kind: 'bps', defaultValue: marginBps },
          { key: 'tax_bps', label: '销售税率 (%)', kind: 'bps', defaultValue: taxBps },
        ],
        rows: [
          { key: 'quote_net_cents', label: '建议税前报价', expr: 'div_bps(cost_cents, 10000 - margin_bps)', unit: 'cents', tone: 'income', highlight: true },
          { key: 'gross_profit_cents', label: '预计毛利润', expr: 'quote_net_cents - cost_cents', unit: 'cents', tone: 'income' },
          { key: 'sales_tax_cents', label: '另收销售税', expr: 'tax_exc(quote_net_cents, tax_bps)', unit: 'cents', tone: 'tax' },
          { key: 'quote_gross_cents', label: '客户含税实付', expr: 'quote_net_cents + sales_tax_cents', unit: 'cents', tone: 'neutral' },
        ],
      },
    };
  }

  // 10. Owner equity contribution / owner draw / personal-paid business expense
  if (/(股东注资|老板注资|老板投入|自己垫付|个人垫付|老板提款|股东提款|owner\s*draw|owner\s*contribution)/i.test(s)) {
    const cents = extractFirstDollarsCents(s);
    if (cents) {
      const amtStr = centsToArg(cents);
      const isDraw = /(提款|分红|拿走|draw)/i.test(s);
      const isReimb = /(垫付|代付)/i.test(s);
      const lines = isDraw
        ? [{ account: '3000', debit: amtStr, memo: s }, { account: '1000', credit: amtStr, memo: s }]
        : isReimb
          ? [{ account: '8810', debit: amtStr, memo: s }, { account: '3000', credit: amtStr, memo: s }]
          : [{ account: '1000', debit: amtStr, memo: s }, { account: '3000', credit: amtStr, memo: s }];
      return {
        mode: 'wheel_journal',
        wheel: {
          slug: isDraw ? 'owner_draw' : isReimb ? 'owner_out_of_pocket' : 'owner_capital_in',
          title: isDraw ? '老板提款（冲减权益）' : isReimb ? '老板个人垫付公费入账' : '老板投入经营周转金',
          explanation: '已按复式平衡规则生成股东往来分录卡片，点确认后入账。',
          date: todayStr,
          memo: s,
          color_role: isDraw ? 'expense_red' : 'neutral',
          lines,
        },
      };
    }
  }

  // 11. Long-tail SQL analytical wheels
  if (/(周末|星期|周几|weekend|weekday)/i.test(s) || (priorMode === 'query_ledger' && /(细|排行|最大|对比)/.test(s))) {
    return {
      mode: 'wheel_sql',
      wheel: {
        slug: 'weekend_vs_weekday_expenses',
        title: '周末 vs 工作日支出对比分析',
        explanation: '在只读 SQLite 沙盒按发生日期星期几聚合净支出笔数与金额。',
        triggers: ['周末支出占比', '工作日周末花销对比'],
        sql: `SELECT CASE WHEN strftime('%w', t.date) IN ('0','6') THEN '周末（周六/周日）' ELSE '工作日（周一至周五）' END AS 时段,
                     COUNT(DISTINCT t.id) AS 笔数,
                     COALESCE(SUM(tl.debit_cents - tl.credit_cents), 0) AS 金额_cents
              FROM transaction_lines tl
              JOIN transactions t ON t.id = tl.transaction_id
              JOIN accounts a ON a.id = tl.account_id
              WHERE t.book_id = :book_id AND a.book_id = :book_id AND t.status = 'posted' AND a.kind = 'expense'
              GROUP BY 时段 ORDER BY 金额_cents DESC`,
      },
    };
  }

  if (/(最大|最贵|最高|前\s*[35十]|排行|top\s*\d*)/i.test(s) && /(支出|花|开销|单笔|expense)/i.test(s)) {
    return {
      mode: 'wheel_sql',
      wheel: {
        slug: 'top_largest_expenses',
        title: '单笔最大支出 Top 10 排行',
        explanation: '从复式分录直接筛出金额最高的 10 笔已入账支出明细。',
        triggers: ['最大的一笔支出', '支出最高排行'],
        sql: `SELECT t.date AS 日期, a.name AS 分类, COALESCE(NULLIF(t.memo,''), '未填备注') AS 备注,
                     SUM(tl.debit_cents - tl.credit_cents) AS 净支出_cents
              FROM transaction_lines tl
              JOIN transactions t ON t.id = tl.transaction_id
              JOIN accounts a ON a.id = tl.account_id
              WHERE t.book_id = :book_id AND a.book_id = :book_id AND t.status = 'posted' AND a.kind = 'expense'
              GROUP BY t.id, t.date, a.name, t.memo
              ORDER BY 净支出_cents DESC LIMIT 10`,
      },
    };
  }

  if (/(银行对账|导入账单|导入\s*csv|bank\s*csv|漏记了哪)/i.test(s)) {
    return {
      mode: 'need_input',
      inputKind: 'bank_csv',
      prompt: '直接把银行、信用卡或外卖平台的多行流水/CSV 粘贴进下方输入框，系统会自动识别列结构、排查 ±2 天重记并批量生成待确认卡片。',
      options: ['打开手工记账 / 核对账本'],
    };
  }

  return null;
}
