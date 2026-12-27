import csv,io,json
D='/tmp/o19/ca/'
def rd(n):
    return list(csv.reader(io.StringIO(open(D+n,encoding='latin1').read())))
def num(s):
    s=s.strip().replace(',','').replace('*','')
    return float(s)
def clean(x): return int(x) if float(x)==int(x) else x
# Table 8.1
rows=rd('rtsncmtrshldcnstnt.csv')[2:]
tables={}; cur=None
for r in rows:
    if not r or not any(r): continue
    name=r[0] or cur; cur=name
    kind=r[1]; vals=[c for c in r[2:]]
    tables.setdefault(name,{})[kind]=vals
def vals(name,k):
    return [num(v) for v in tables[name][k] if v.strip()!='']
out_fed=None; prov={}
for name,t in tables.items():
    A=t.get('A'); Rk='R' if 'R' in t else 'V'; Kk='K' if 'K' in t else 'KP'
    a=[ (None if v.strip()=='' else num(v)) for v in A]
    a=[v for v in a]
    # thresholds: drop first entry (0 or blank), keep the rest that are non-empty
    th=[v for v in a[1:] if v is not None]
    rt=vals(name,Rk); ks=vals(name,Kk)
    assert len(rt)==len(th)+1==len(ks),(name,len(rt),len(th),len(ks))
    # K continuity check: K_i = K_{i-1} + (R_i - R_{i-1}) * A_i
    for i,t_ in enumerate(th):
        exp=ks[i]+(rt[i+1]-rt[i])*t_
        assert abs(exp-ks[i+1])<1.01,(name,i,exp,ks[i+1])
    tab={'thresholds':[clean(x) for x in th],'rates':[clean(x) for x in rt],'constants':[clean(x) for x in ks]}
    if name=='Federal': out_fed=tab
    else: prov[name]=tab
print(sorted(prov))
# other rates
oth=rd('thrrtsmnts.csv')
basic={}
for r in oth[2:]:
    if r[0] in ('AB','BC','MB','NB','NL','NS','NT','NU','ON','PE','QC','SK','YT','Federal'): basic[r[0]]=r[1:]
print(basic['ON'],basic['BC'])
ttl=rd('cpp-qpp-ttl.csv'); br=rd('cpp-qpp-br.csv'); add=rd('cpp-qpp-addntl.csv'); sc=rd('cpp-qpp-scnd-addntl.csv'); ei=rd('ei.csv'); qp=rd('qpip.csv')
cpp=ttl[3]; qpp=ttl[4]; cppb=br[2]; qppb=br[3]; c2=sc[2]; eic=ei[2]; eiq=ei[3]; q=qp[2]
assert cpp[0].startswith('CPP') and qpp[0].startswith('QPP') and eic[0].startswith('Canada') and eiq[0]=='QC'
ed={
 'id':'2027-jan',
 'federalLowestRate':out_fed['rates'][0],
 'federal':out_fed,
 'provincial':{k:v for k,v in prov.items()},
 'cea':clean(num(basic['Federal'][4])),
 'ympe':clean(num(cpp[1])),'yampe':clean(num(c2[2])),'cppBasicExemption':clean(num(cpp[2])),
 'cppTotalRate':num(cpp[4]),'cppBaseRate':num(cppb[2]),'cpp2Rate':num(c2[4]),
 'cppMaxTotal':num(cpp[5]),'cppMaxBase':num(cppb[3]),'cppMax2':clean(num(c2[5])),
 'qppTotalRate':num(qpp[4]),'qppBaseRate':num(qppb[2]),'qppMaxTotal':num(qpp[5]),'qppMaxBase':num(qppb[3]),
 'eiMaxInsurable':clean(num(eic[1])),'eiEmployeeRate':num(eic[2]),'eiEmployerRate':num(eic[3]),'eiMaxEmployee':num(eic[4]),'eiMaxEmployer':num(eic[5]),
 'eiQcEmployeeRate':num(eiq[2]),'eiQcEmployerRate':num(eiq[3]),'eiQcMaxEmployee':num(eiq[4]),'eiQcMaxEmployer':num(eiq[5]),
 'qpipMaxInsurable':clean(num(q[1])),'qpipEmployeeRate':num(q[2]),'qpipEmployerRate':num(q[3]),'qpipMaxEmployee':num(q[4]),'qpipMaxEmployer':num(q[5]),
 'qcFederalAbatement':num(basic['QC'][8]),
}
# QC and federal-only keys handled; remove QC from provincial (T4127 has no QC table)
assert 'QC' not in ed['provincial']
# provincial meta
def b(n): return clean(num(basic[n][0]))
meta={
 'AB':{'defaultTcp':b('AB'),'k5pThreshold':4993.92,'k5pRate':0.25},
 'BC':{'defaultTcp':b('BC'),'taxReductionBase':clean(num(basic['BC'][5])),'taxReductionIncomeCutoff':25570,'taxReductionPhaseOutEnd':44952},
 'MB':{'defaultTcp':15780,'lcpMax':clean(num(basic['MB'][3])),'lcpRate':num(basic['MB'][2])},
 'NB':{'defaultTcp':b('NB'),'lcpMax':clean(num(basic['NB'][3])),'lcpRate':num(basic['NB'][2])},
 'NL':{'defaultTcp':b('NL')},
 'NS':{'defaultTcp':b('NS'),'lcpMax':clean(num(basic['NS'][3])),'lcpRate':num(basic['NS'][2])},
 'NT':{'defaultTcp':b('NT')},'NU':{'defaultTcp':b('NU')},
 'ON':{'defaultTcp':b('ON'),'taxReductionBase':clean(num(basic['ON'][5])),'surtaxLower':5940,'surtaxUpper':7603},
 'PE':{'defaultTcp':b('PE')},
 'SK':{'defaultTcp':b('SK'),'lcpMax':clean(num(basic['SK'][3])),'lcpRate':num(basic['SK'][2])},
 'YT':{'defaultTcp':16879,'usesProvincialCea':True},
}
ed['provincialMeta']=meta
ed['bpaf']={'max':16879,'min':15214,'lowerNi':186157,'upperNi':265203,'slopeNumerator':1665,'slopeDenominator':79046}
ed['bpamb']={'max':15780,'lowerNi':200000,'upperNi':400000}
ed['defaultFederalTc']=16879
json.dump(ed,open('/tmp/o19/work/ca_2027_jan.json','w'),indent=1)
print(json.dumps({k:v for k,v in ed.items() if k not in('provincial','federal')})[:1800])
print(json.dumps(ed['federal']), json.dumps(ed['provincial']['ON']))
