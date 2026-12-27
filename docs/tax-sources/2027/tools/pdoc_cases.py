import json
FREQ={'weekly':('WEEKLY_52PP',52),'biweekly':('BI_WEEKLY',26),'semimonthly':('SEMI_MONTHLY',24),'monthly':('MONTHLY_12PP',12)}
JUR={'AB':'ALBERTA','BC':'BRITISH_COLUMBIA','MB':'MANITOBA','NB':'NEW_BRUNSWICK','NL':'NEWFOUNDLAND_AND_LABRADOR','NT':'NORTHWEST_TERRITORIES','NS':'NOVA_SCOTIA','NU':'NUNAVUT','ON':'ONTARIO','PE':'PRINCE_EDWARD_ISLAND','QC':'QUEBEC','SK':'SASKATCHEWAN','YT':'YUKON'}
cases=[]
def add(id,prov,freq,gross,date,ytd=None,pm=12):
    cases.append(dict(id=id,prov=prov,freq=freq,gross=gross,date=date,ytd=ytd or {}))
# 跨年边界（2026 版 / 2027 版）
add('ON-wk600-2026-12-31','ON','weekly',600,'2026-12-31')
add('ON-wk600-2027-01-01','ON','weekly',600,'2027-01-01')
# 每省一个中等收入
for p,f,g in [('AB','biweekly',2800),('BC','biweekly',2300),('MB','weekly',1200),('NB','semimonthly',3100),('NL','monthly',5200),('NS','biweekly',2600),('NT','weekly',1500),('NU','monthly',6000),('ON','biweekly',2400),('PE','semimonthly',2900),('SK','weekly',1100),('YT','biweekly',3000)]:
    add(f'{p}-{f}-{g}-2027-03-12',p,f,g,'2027-03-12')
# 低收入（BC 减免区、ON 减免区）与高收入（ON 附加税、联邦高档）
add('BC-wk500-2027-02-05','BC','weekly',500,'2027-02-05')
add('BC-wk700-2027-02-05','BC','weekly',700,'2027-02-05')
add('ON-wk250-2027-02-05','ON','weekly',250,'2027-02-05')
add('ON-bw5000-2027-05-14','ON','biweekly',5000,'2027-05-14')
add('ON-mo15000-2027-08-31','ON','monthly',15000,'2027-08-31')
add('AB-mo30000-2027-09-30','AB','monthly',30000,'2027-09-30')
add('MB-mo20000-2027-10-29','MB','monthly',20000,'2027-10-29')
add('BC-wk3000-2027-11-12','BC','weekly',3000,'2027-11-12')
# 年内下半年日期（2027 没有 7 月版，继续用 1 月版）
add('ON-sm3000-2027-07-15','ON','semimonthly',3000,'2027-07-15')
add('SK-wk1100-2027-12-31','SK','weekly',1100,'2027-12-31')
# CPP/EI 封顶与 CPP2（需要年累计）
add('ON-wk2000-cppcap','ON','weekly',2000,'2027-11-05',{'pensionableEarnings':74000,'cppContributions':4053.75,'insurableEarnings':70000,'eiPremiums':1148.0,'nonPeriodicGross':0})
add('ON-wk2000-cpp2','ON','weekly',2000,'2027-11-19',{'pensionableEarnings':76000,'cppContributions':4209.00,'insurableEarnings':70800,'eiPremiums':1161.12,'nonPeriodicGross':0})
add('ON-wk2000-cpp2-partial','ON','weekly',2000,'2027-11-19',{'pensionableEarnings':76000,'cppContributions':4209.00,'cpp2Contributions':100.0,'insurableEarnings':60000,'eiPremiums':984.0,'nonPeriodicGross':0})
# 魁省：只对 QPP / EI / QPIP 部分（魁省省税 PDOC 不算）
add('QC-wk1000-2027-04-09','QC','weekly',1000,'2027-04-09')
add('QC-mo5000-2027-06-30','QC','monthly',5000,'2027-06-30')
json.dump(dict(cases=cases,FREQ=FREQ,JUR=JUR),open('/tmp/o19/work/cases.json','w'))
print(len(cases))
