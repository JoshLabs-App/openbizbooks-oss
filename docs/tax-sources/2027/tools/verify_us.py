import re,json
lines=open('/tmp/o19/p15t.txt').read().split('\n')
us=json.load(open('/tmp/o19/work/us_pub15t_2027.json'))
def pm(table,x):
    for r in table:
        if x>=r['atLeast'] and (r['butLessThan'] is None or x<r['butLessThan']):
            return r['base']+(x-r['excessOver'])*r['rate']
def money(s): return float(s.strip().replace('$','').replace(',',''))
PER={'WEEKLY':52,'BIWEEKLY':26,'SEMIMONTHLY':24,'MONTHLY':12,'DAILY':260}
tables={}
for k,l in enumerate(lines):
    m=re.match(r'\s*(WEEKLY|BIWEEKLY|SEMIMONTHLY|MONTHLY|DAILY) Payroll Period',l.strip())
    if m and 'If the Adjusted' in lines[k+2] and k>600 and k<2800:
        rows=[]; j=k+3
        while j<len(lines):
            t=lines[j].strip()
            parts=[p.strip() for p in t.split('|')]
            if len(parts)>=9 and parts[0].startswith('$') and parts[1].startswith('$'):
                rows.append([money(p) for p in parts[:8]])
            elif rows and not t.startswith('$') and 'Payroll Period' in t: break
            elif rows and len(rows)>5 and t=='' : pass
            j+=1
            if j-k>400: break
            if rows and (re.match(r'\s*(WEEKLY|BIWEEKLY|SEMIMONTHLY|MONTHLY|DAILY) Payroll',lines[j]) ): break
        tables[m.group(1)]=rows
print({k:len(v) for k,v in tables.items()})
bad=0;tot=0;maxd=0
for per,rows in tables.items():
    P=PER[per]
    for r in rows:
        lo,hi,mfj,mfjc,hoh,hohc,sg,sgc=r
        mid=(lo+hi)/2
        for key,val,status,box in (('std',mfj,'married_joint',False),('chk',mfjc,'married_joint',True),('std',hoh,'head_of_household',False),('chk',hohc,'head_of_household',True),('std',sg,'single',False),('chk',sgc,'single',True)):
            adj=0 if box else (12900 if status=='married_joint' else 8600)
            ann=max(P*mid-adj,0)
            tab=us['checkbox' if box else 'standard'][status]
            v=pm(tab,ann)/P
            tot+=1
            d=abs(round(v)-val)
            maxd=max(maxd,d)
            if d>1: bad+=1
print('rows compared',tot,'diff>1:',bad,'max diff',maxd)
