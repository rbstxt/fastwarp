import sys,math,collections
def rd(f):
    return {c[0].split()[-1]:(float(c[4]),c[5].strip()) for c in ([x.strip() for x in l.split('|')] for l in open(f)) if len(c)==6 and c[2].isdigit()}
a,b=rd(sys.argv[1]),rd(sys.argv[2]);g=collections.defaultdict(list)
for k in a:
    if k not in b: print('なし',k);continue
    r=b[k][0]/a[k][0];g[k.split('_')[0]].append(r)
    if r<.93 or r>1.07 or a[k][1]!=b[k][1]: print(f'{k:18}{r:6.2f}', '' if a[k][1]==b[k][1] else f'答えが違う {a[k][1]} {b[k][1]}')
print({k:round(math.exp(sum(map(math.log,v))/len(v)),3) for k,v in g.items()})
