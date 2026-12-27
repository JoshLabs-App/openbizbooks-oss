import re,json
lines=open('/tmp/o19/p15t.txt').read().split('\n')
# locate the 2027 percentage table block
start=[i for i,l in enumerate(lines) if l.strip().startswith('2027 Percentage Method Tables for Automated')][0]
end=[i for i,l in enumerate(lines) if i>start and l.strip().startswith('2. Wage Bracket Method Tables')][0]
blk=lines[start:end]
def money(s):
    s=s.strip().replace('$','').replace(',','')
    return None if s=='' else float(s)
def pct(s): return float(s.strip().replace('%',''))/100
status=None; out={'standard':{},'checkbox':{}}
names={'Married Filing Jointly':'married_joint','Single or Married Filing Separately':'single','Head of Household':'head_of_household'}
for l in blk:
    ls=l.strip()
    first=ls.split('|')[0].strip()
    if first in names and ls.count('|')>=2 and ls.split('|')[1].strip()==first:
        status=names[first]; out['standard'][status]=[]; out['checkbox'][status]=[]; continue
    parts=[p.strip() for p in ls.split('|')]
    if status and len(parts)>=10 and parts[0].startswith('$'):
        a=parts[:5]; b=parts[5:10]
        for key,(c) in (('standard',a),('checkbox',b)):
            out[key][status].append({'atLeast':money(c[0]),'butLessThan':money(c[1]),'base':money(c[2]),'rate':pct(c[3]),'excessOver':money(c[4])})
# validations
for key in out:
    for st,rows in out[key].items():
        assert len(rows)==8,(key,st,len(rows))
        for i,r in enumerate(rows):
            assert r['atLeast']==r['excessOver']
            if i>0:
                p=rows[i-1]
                assert abs(p['butLessThan']-r['atLeast'])<1e-9
                exp=p['base']+(r['atLeast']-p['excessOver'])*p['rate']
                assert abs(exp-r['base'])<0.5,(key,st,i,exp,r['base'])
        assert rows[-1]['butLessThan'] is None
json.dump(out,open('/tmp/o19/work/us_pub15t_2027.json','w'),indent=1)
for st in out['standard']: print(st,[ (r['atLeast'],r['base'],r['rate']) for r in out['standard'][st]][:3])
print('ok')
