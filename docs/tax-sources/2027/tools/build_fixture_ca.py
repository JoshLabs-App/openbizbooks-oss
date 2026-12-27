import json
C=json.load(open('cases.json')); R=json.load(open('pdoc_all.json'))
cases=[]
for c in C['cases']:
    res=R[c['id']]['res']; claim=R[c['id']]['claim']
    p=C['FREQ'][c['freq']][1]
    ytd={'cppContributions':0,'cpp2Contributions':0,'qppContributions':0,'qpp2Contributions':0,'eiPremiums':0,'qpipPremiums':0,'pensionableEarnings':0,'insurableEarnings':0,'nonPeriodicGross':0,'incomeTax':0}
    ytd.update(c['ytd'])
    req={'country':'CA','province':c['prov'],'frequency':c['freq'],'payDate':c['date'],'grossPay':c['gross'],'periodsInYear':p,'remainingPeriods':c.get('remaining',p),'ytd':ytd}
    if c.get('bonus'): req['oneTime']={'bonusPay':c['bonus']}
    if c['prov']!='QC': req['td1']={'federalTotalClaim':claim['fed'],'provincialTotalClaim':claim['prov']}
    if c['prov']=='QC':
        exp={'cpp':res['cppOrQppDeductions'],'eiEmployee':res['employmentInsuranceDeductions']}
    else:
        exp={'federalTax':res['federalTaxDeduction'],'provincialTax':res['provincialTaxDeduction'],'incomeTax':res['totalTaxDeductions'],'cpp':res['cppOrQppDeductions'],'cpp2':res.get('secondCppOrQppDeductions') or 0,'eiEmployee':res['employmentInsuranceDeductions'],'netPay':res['netAmount']}
    tol={'NS-biweekly-2600-2027-03-12','ON-biweekly-2400-2027-03-12','YT-biweekly-3000-2027-03-12','ON-sm3000-2027-07-15','ON-wk2000-cppcap','ON-wk2000-cpp2','ON-wk2000-cpp2-partial'}
    extra={'roundingToleranceCents':1} if c['id'] in tol else {}
    cases.append({**extra,'name':c['id'],'source':'PDOC','pdocClaimAmounts':claim,'input':{'req':req},'expected':exp})
doc={'_about':'2027 加拿大工资扣缴黄金样例：期望值全部来自 CRA 官方在线计算器 PDOC（Payroll Deductions Online Calculator，2027 年 1 月 1 日版，画面版本 2026-12-03），逐分对照；2026-12-31 一条用 PDOC 的 2026 税表。QC 只对 QPP / EI（PDOC 不算魁省省税与 QPIP）。',
 'source':{'publisher':'Canada Revenue Agency','tool':'Payroll Deductions Online Calculator (PDOC)','url':'https://www.canada.ca/en/revenue-agency/services/e-services/digital-services-businesses/payroll-deductions-online-calculator.html','app':'https://apps.cra-arc.gc.ca/ebci/rhpd/','screenVersion':'2026-12-03','retrieved':'2026-12-23','claimAmounts':'PDOC 自动带出的基本个人免税额（联邦 / 省），与 T4127 Table 8.2 一致；引擎不传 TD1 时用同一组默认值'},
 'roundingNote':'带 roundingToleranceCents:1 的样例，引擎与 PDOC 在个别字段上相差 1 分：PDOC 把联邦、省两部分各自四舍五入后相加，引擎是先合计再四舍五入、按比例拆分。2026 税表同一引擎对 PDOC 同样有这类 1 分差（22 条里 7 条），所以是引擎既有的取整口径，不是 2027 数据的问题；其余字段与 PDOC 逐分一致。',
 'cases':cases}
json.dump(doc,open('/tmp/o19/work/payroll-ca-2027-pdoc.json','w'),indent=1,ensure_ascii=False)
print(len(cases))
