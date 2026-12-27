import json,hashlib
P='/Users/joshua/orca/workspaces/OpenBizBooks/cookiecutter/modules/taxpacks/ca-us-2026/'
d=json.load(open(P+'taxpack.json'))
ca=json.load(open('/tmp/o19/work/ca_2027_jan.json'))
us=json.load(open('/tmp/o19/work/us_pub15t_2027.json'))
T4127='https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4127-payroll-deductions-formulas/t4127-jan.html'
ca['source']={
 'publisher':'Canada Revenue Agency','document':'T4127 Payroll Deductions Formulas, 124th Edition, effective January 1, 2027 (T4127-JAN)',
 'landing':T4127,
 'html':'https://www.canada.ca/en/revenue-agency/services/forms-publications/payroll/t4127-payroll-deductions-formulas/t4127-jan/t4127-jan-payroll-deductions-formulas-computer-programs.html',
 'pdf':'https://www.canada.ca/content/dam/cra-arc/formspubs/pub/t4127-jan/t4127-01-27e.pdf',
 'pageDetails':'2026-12-02','retrieved':'2026-12-23',
 'tables':{'federal and provincial brackets (A, R/V, K/KP)':'Table 8.1 (rtsncmtrshldcnstnt-01-27e.csv)',
  'basic amounts, CEA, LCP, S2, Ontario surtax thresholds, QC abatement':'Table 8.2 (thrrtsmnts-01-27e.csv)',
  'CPP / QPP':'Tables 8.3-8.6 (cpp-qpp-*-01-27e.csv)','EI':'Table 8.7 (ei-01-27e.csv)','QPIP':'Table 8.8 (qpip-01-27e.csv)',
  'BPAF / BPAMB / BPAYT formulas':'Chapter 2, "Basic Personal Amount" formulas','Alberta K5P $4,993.92':'Chapter 4 Step 4, Alberta',
  'BC S $690, $25,570, $44,952, 3.56%':'Chapter 4 Step 5, British Columbia','Ontario V1 / S2 $306':'Chapter 4 Step 5, Ontario',
  'CPP basic exemption per period':'Chapter 6, Table 6.1'},
 'notes':'No July 2027 edition exists yet; 2027-jan applies to all 2027 pay dates until CRA publishes one. Quebec provincial income tax is not in T4127 (Revenu Quebec), so it stays on the 2026 table (see regionalTableYears).'}
d['payroll']['caEditions']['2027-jan']=ca
PUB15T='https://www.irs.gov/publications/p15t'
PUB15='https://www.irs.gov/publications/p15'
d['payroll']['usEditions']={'2027':{
 'source':{'publisher':'Internal Revenue Service',
   'withholding':'Publication 15-T (2027), Federal Income Tax Withholding Methods, section 1, "2027 Percentage Method Tables for Automated Payroll Systems and Withholding on Periodic Payments of Pensions and Annuities" (Annual Percentage Method; STANDARD and Form W-4 Step 2 Checkbox schedules); Worksheet 1A lines 1g: $12,900 married filing jointly / $8,600 otherwise',
   'withholdingUrl':PUB15T,'withholdingPageUpdated':'2026-12-11',
   'fica':'Publication 15 (2027) Circular E, What\'s New and section 5: social security wage base limit $192,300; social security 6.2%; Medicare 1.45%; Additional Medicare Tax 0.9% on wages over $200,000',
   'ficaUrl':PUB15,'ficaPageUpdated':'2026-12-17','retrieved':'2026-12-23'},
 'usFica':{'edition':'2027','ssEmployeeRate':0.062,'ssEmployerRate':0.062,'ssWageBase':192300,'medicareEmployeeRate':0.0145,'medicareEmployerRate':0.0145,'addMedicareRate':0.009,'addMedicareThreshold':200000},
 'pub15tStandard':us['standard'],'pub15tCheckbox':us['checkbox'],
 'pub15tWageAdjustment':{'married_joint':12900,'other':8600}}}
d['payroll']['regionalTableYears']={'usState':2026,'qcProvincial':2026}
d['version']='2026.3.0'
s=json.dumps(d,indent=2,ensure_ascii=False)+'\n'
open(P+'taxpack.json','w').write(s)
mt=open(P+'manifest.json').read()
sha=hashlib.sha256(s.encode()).hexdigest()
import re
mt=mt.replace('"version": "2026.2.0"','"version": "2026.3.0"',1)
mt=re.sub(r'"contentSha256": "[0-9a-f]{64}"','"contentSha256": "%s"'%sha,mt,1)
open(P+'manifest.json','w').write(mt)
print(sha)
