#!/bin/bash
# hot.sh BIN PROJECT [LINES] [MIN%]: the machine code around the busiest places of the busiest project function
P=${PERF:-perf}; T=$(mktemp -d); rm -f /tmp/perf-*.map /tmp/perf-*.project.* /tmp/perf-*.rt.*
FASTWARP_LAZY=off FASTWARP_PERF_MAP=1 $P record -q -o $T/d -F 4000 "$1" --engine ${ENG:-engine/dist} run "$2" --exit-when-idle --unpaced --list answers >/dev/null 2>&1
$P script -i $T/d -F pid,ip,sym 2>/dev/null > $T/ips
python3 - $T/ips "${3:-60}" "${4:-0.4}" <<'P'
import bisect,collections,sys,glob,subprocess,re
L=[l.split(None,2) for l in open(sys.argv[1])]; pid=collections.Counter(l[0] for l in L).most_common(1)[0][0]
m=sorted((int(a,16),int(b,16),c.strip()) for a,b,c in (l.split(None,2) for l in open(f'/tmp/perf-{pid}.map')))
S=[x[0] for x in m]; c=collections.Counter(); ips=collections.Counter(int(l[1],16) for l in L)
for ip,n in ips.items():
    i=bisect.bisect(S,ip)-1
    if i>=0 and ip<m[i][0]+m[i][1]: c[i]+=n
t=sum(ips.values()); i,n=[x for x in c.most_common() if m[x[0]][2].startswith('project')][0]; st,sz,name=m[i]
f=[g for g in glob.glob(f'/tmp/perf-{pid}.project.*')][0]; base=int(f.rsplit('.',1)[1],16)
d=subprocess.run(['objdump','-D','-b','binary','-m','i386:x86-64','-M','intel','--no-show-raw-insn',f'--adjust-vma={base}',f'--start-address={st}',f'--stop-address={st+sz}',f],capture_output=True,text=True).stdout.split('\n')
print(name,sz,'bytes',round(100*n/t,1),'% of',t)
R=[]
for l in d:
    k=re.match(r'\s*([0-9a-f]+):\s+(.*)',l)
    if k: a=int(k[1],16); R.append((a,ips.get(a,0),k[2]))
hot=[j for j,r in enumerate(R) if r[1]/t*100>=float(sys.argv[3])]
keep=set()
for j in hot: keep|=set(range(j-4,j+5))
last=None; out=0
for j in sorted(keep):
    if 0<=j<len(R):
        if last is not None and j!=last+1: print('   ...')
        a,k,x=R[j]; print(f'{k/t*100:5.1f} {a-st:6x} {re.sub(r"\s+"," ",x)}'); last=j; out+=1
        if out>int(sys.argv[2]): break
P
rm -rf $T

