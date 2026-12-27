(async () => {
  const m = await import('/src/wb-state.mjs');
  const d = (n) => { const x = new Date(); x.setDate(x.getDate() - n); return x.toISOString().slice(0, 10); };
  const rows = [['Costco', '86.40', 1], ['Shell 加油站', '62.10', 3], ['Home Depot', '214.35', 4], ['Staples', '38.99', 6], ['Tim Hortons', '12.45', 0], ['Rogers 手机费', '95.00', 9]];
  for (const [merchant, amount, ago] of rows) m.ownerDo('propose_expense', { merchant, amount, date: d(ago) });
  for (const [c, a, ago] of [['张先生 水管维修', '1200.00', 2], ['李太太 浴室翻新', '3400.00', 8]]) {
    try { m.ownerDo('propose_income_or_payment', { treat_as_new_income: true, customer: c, memo: '收款 · ' + c, amount: a, date: d(ago) }); } catch (e) { return 'income err ' + e.message; }
  }
  return 'seeded ' + (m.tool('query_ledger', { scope: 'transactions', group_by: 'month' }).totals?.count ?? '?');
})()
