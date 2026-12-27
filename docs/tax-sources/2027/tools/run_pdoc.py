import json,subprocess,sys
P='8efefcaf-2c38-4468-8228-a73849457331'
C=json.load(open('/tmp/o19/work/cases.json'))
tpl=open('/tmp/o19/work/pdoc_template.json').read()
cases=C['cases']
lo,hi=int(sys.argv[1]),int(sys.argv[2])
sel=cases[lo:hi]
js='''(async()=>{const tpl=%s;const C=%s;const F=%s;const J=%s;
const tok=()=>{const c=document.cookie.split('; ').find(c=>c.startsWith('XSRF-TOKEN='));return c?c.split('=')[1]:''};
const last=window.__cap.filter(c=>c.u.endsWith('/SALARY/calculate')).slice(-1)[0];
const hdr=()=>({'Content-Type':'application/json','rccr-client-id':last.h['rccr-client-id'],'X-XSRF-TOKEN':tok()});
const post=async(p,b)=>{const r=await fetch('/ebci/rhpd/rest/api/ext/priv/calculator/SALARY/'+p,{method:'POST',headers:hdr(),body:JSON.stringify(b)});let t=await r.text();t=t.replace(/^\\)\\]\\}',?\\s*/,'');try{return {st:r.status,j:JSON.parse(t)}}catch(e){return {st:r.status,raw:t.slice(0,200)}}};
const out={};
for(const c of C){const b=JSON.parse(tpl);b.jurisdiction=J[c.prov];b.payPeriodFrequency=F[c.freq][0];b.datePaid=c.date+'T05:00:00.000Z';b.incomeAmount=c.gross;
b.td1ClaimAmountFed=null;b.td1ClaimAmountProv=null;
const cl=await post('calculateClaimAmounts',b);
if(cl.j){b.td1ClaimAmountFed=cl.j.federalBasicPersonalAmount;b.td1ClaimAmountProv=cl.j.provincialTerritoryBasicPersonalAmount}
const y=c.ytd||{};
if(y.pensionableEarnings!=null){b.pensionableEarningsYearToDate=y.pensionableEarnings;b.cppOrQppContributionsDeductedYearToDate=y.cppContributions;b.secondAdditionalCppOrQppContributionsDeductedYearToDate=y.cpp2Contributions||0}
if(y.insurableEarnings!=null){b.insurableEarningsYearToDate=y.insurableEarnings;b.employmentInsuranceDeductedYearToDate=y.eiPremiums}
const r=await post('calculate',b);
out[c.id]={claim:cl.j?{fed:cl.j.federalBasicPersonalAmount,prov:cl.j.provincialTerritoryBasicPersonalAmount}:cl,res:r.j||r};}
return JSON.stringify(out)})()''' % (json.dumps(tpl), json.dumps(sel), json.dumps(C['FREQ']), json.dumps(C['JUR']))
open('/tmp/o19/work/_run.js','w').write(js)
r=subprocess.run(['orca','eval','--page',P,'--expression',js,'--json'],capture_output=True,text=True)
d=json.loads(r.stdout)
res=json.loads(d['result']['result'])
fn='/tmp/o19/work/pdoc_out_%d_%d.json'%(lo,hi)
json.dump(res,open(fn,'w'),indent=1)
for k,v in res.items():
    x=v['res']; print(k, v['claim'], x.get('federalTaxDeduction'), x.get('provincialTaxDeduction'), x.get('cppOrQppDeductions'), x.get('employmentInsuranceDeductions'), x.get('netAmount')) if 'netAmount' in x else print(k,'ERR',json.dumps(x)[:200])
