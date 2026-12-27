import json,re
exec(open('/tmp/o19/work/verify_us.py').read().split("bad=0")[0])
pack=json.load(open('/Users/joshua/orca/workspaces/OpenBizBooks/cookiecutter/modules/taxpacks/ca-us-2026/taxpack.json'))['payroll']
def r2(x): return round(x+1e-9,2)
def fed(tabs,adjm,w,P,status,box,dep=0,other=0,ded=0):
    adj=0 if box else adjm['married_joint' if status=='married_joint' else 'other']
    a=max(w*P+other-ded-adj,0)
    tab=tabs['checkbox' if box else 'standard'][status]
    ten=r2(pm(tab,a))
    return r2(max(ten-dep,0)/P)
T27={'tabs':us,'adj':{'married_joint':12900,'other':8600},'ss':192300}
T26={'tabs':{'standard':pack['pub15tStandard'],'checkbox':pack['pub15tCheckbox']},'adj':pack['pub15tWageAdjustment'],'ss':176100}
FREQ={'weekly':52,'biweekly':26,'semimonthly':24,'monthly':12}
cases=[]
def case(name,date,freq,gross,status,box,T,ytd=None,dep=0,other=0,ded=0,table=None,note=None):
    P=FREQ[freq]
    f=fed(T['tabs'],T['adj'],gross,P,status,box,dep,other,ded)
    ytdv={'cppContributions':0,'cpp2Contributions':0,'qppContributions':0,'qpp2Contributions':0,'eiPremiums':0,'qpipPremiums':0,'pensionableEarnings':0,'insurableEarnings':0,'nonPeriodicGross':0,'incomeTax':0}
    ytdv.update(ytd or {})
    y=ytdv['pensionableEarnings']
    sst=min(gross,max(T['ss']-y,0)); ss=r2(sst*0.062); med=r2(gross*0.0145)
    am=r2(max(y+gross-200000,0)*0.009-max(y-200000,0)*0.009)
    w4={'filingStatus':status,'multipleJobs':box}
    if dep: w4['dependentsCredit']=dep
    if other: w4['otherIncome']=other
    if ded: w4['deductions']=ded
    req={'country':'US','state':'TX','frequency':freq,'payDate':date,'grossPay':gross,'periodsInYear':P,'remainingPeriods':P,'ytd':ytdv,'w4':w4}
    exp={'federalTax':f,'stateTax':0,'ssEmployee':ss,'medicareEmployee':med,'additionalMedicareEmployee':am,'incomeTax':f,'netPay':r2(gross-ss-med-am-f)}
    c={'name':name,'input':{'req':req},'expected':exp}
    if table is not None: c['officialWageBracketTable']=table
    if note: c['note']=note
    cases.append(c)
# 1) 官方工资档表对照：每个发薪频率若干行 × 三种申报身份 × 勾 / 不勾 Step 2（W-4 其余为 0）
sel={'WEEKLY':[(1000,'weekly'),(1500,'weekly'),(400,'weekly')],'BIWEEKLY':[(2500,'biweekly'),(4000,'biweekly')],'SEMIMONTHLY':[(3000,'semimonthly')],'MONTHLY':[(6000,'monthly'),(9000,'monthly')]}
def table_val(per,wage,status,box):
    for r in tables[per]:
        if r[0]<=wage<r[1]:
            idx={('married_joint',False):2,('married_joint',True):3,('head_of_household',False):4,('head_of_household',True):5,('single',False):6,('single',True):7}[(status,box)]
            return r[idx],r[0],r[1]
    return None
n=0
for per,lst in sel.items():
    for wage,freq in lst:
        for status in ('single','married_joint','head_of_household'):
            for box in (False,True):
                tv=table_val(per,wage,status,box)
                if not tv: continue
                # 取档中点工资，使工资档值 = 百分比法在档中点的值
                mid=(tv[1]+tv[2])/2
                if mid!=int(mid): mid=mid
                case(f'US-{freq}-{int(mid)}-{status}-{"chk" if box else "std"}-2027-03-12','2027-03-12',freq,mid,status,box,T27,table={'doc':'Pub 15-T (2027) section 2 Wage Bracket Method','period':per,'row':[tv[1],tv[2]],'tentativeAmount':tv[0]})
                n+=1
# 2) 带 W-4 第 3 / 4 步的百分比法
case('US-weekly-1200-single-credits-2027-04-09','2027-04-09','weekly',1200,'single',False,T27,dep=2000,other=5000,ded=3000)
case('US-biweekly-3500-mfj-credits-2027-04-09','2027-04-09','biweekly',3500,'married_joint',False,T27,dep=4000)
case('US-monthly-30000-single-2027-06-30','2027-06-30','monthly',30000,'single',False,T27)
case('US-monthly-80000-mfj-top-bracket-2027-06-30','2027-06-30','monthly',80000,'married_joint',False,T27)
# 3) 跨年边界：同一张工资单，2026-12-31（2026 税表）与 2027-01-01（2027 税表）
case('US-weekly-1000-single-2026-12-31','2026-12-31','weekly',1000,'single',False,T26,note='2026 税表（沿用既有数据，不是 2027 官方样例）')
case('US-weekly-1000-single-2027-01-01','2027-01-01','weekly',1000,'single',False,T27)
# 4) FICA：Pub 15 (2027) 社保基数 192,300；官方例子 Julian Gold（前任雇主已付 2,000，本公司 188,000 + 2,000 后只剩 2,300）
case('US-fica-ss-cap-2027-pub15-example','2027-12-17','biweekly',5000,'single',False,T27,ytd={'pensionableEarnings':190000},note='Pub 15 (2027) 例子：社保基数 192,300，已累计 190,000，本期只有 2,300 缴社保')
case('US-fica-ss-cap-reached','2027-12-17','biweekly',5000,'single',False,T27,ytd={'pensionableEarnings':192300})
case('US-additional-medicare-200k','2027-12-17','biweekly',5000,'single',False,T27,ytd={'pensionableEarnings':199000},note='Pub 15 (2027)：超过 200,000 的工资加扣 0.9% 额外医保')
print(len(cases))
doc={'_about':'2027 美国联邦工资预扣与 FICA 黄金样例。联邦预扣期望值 = 按 IRS Pub 15-T (2027) 第 1 节 Worksheet 1A 与 2027 百分比法年表（STANDARD / Step 2 Checkbox）独立计算（Python，非引擎）；带 officialWageBracketTable 的样例还对照同一出版物第 2 节官方工资档表的整数美元值（引擎值与之相差不超过 1 美元，因为官方档表按档中点取整到美元）。FICA 按 Pub 15 (2027)：社保 6.2% / 基数 192,300，医保 1.45%，额外医保 0.9% 起点 200,000。州设为 TX（无州所得税），所以 incomeTax = 联邦预扣。',
 'source':{'publisher':'Internal Revenue Service','withholding':'https://www.irs.gov/publications/p15t','withholdingTitle':'Publication 15-T (2027), Federal Income Tax Withholding Methods','withholdingPageUpdated':'2026-12-11','fica':'https://www.irs.gov/publications/p15','ficaTitle':'Publication 15 (2027), (Circular E), Employer\'s Tax Guide','ficaPageUpdated':'2026-12-17','retrieved':'2026-12-23'},
 'cases':cases}
json.dump(doc,open('/tmp/o19/work/payroll-2027-us.json','w'),indent=1,ensure_ascii=False)
