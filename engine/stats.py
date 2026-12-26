import collections,json,re,sys
c=collections.Counter()
for n in json.load(open('cpu.json'))['nodes']:
 f=n['callFrame']
 if f['url'].startswith('wasm:'):
  m=re.fullmatch(r'proc(\d+)|script (\d+)',f['functionName'])
  c[f['functionName'].replace(' ','') if m else 'other']+=n['hitCount']
print(sys.argv[1],sum(c.values()),c.most_common(6))
d={}
loops={}
k=None
for l in sys.stdin:
 if 'func[' in l and l.rstrip().endswith(':'):
  m=re.search(r'<(proc\d+|script \d+)>:',l)
  k=m[1].replace(' ','') if m else None
  if k:d[k]=collections.Counter();loops[k]=[];stack=[]
 elif k and '|' in l:
  op=l.split('|',1)[1].strip().split()
  if not op:continue
  x=op[0]
  d[k][x]+=1
  if x in ('if','loop','block'):stack.append((x,len(loops[k])))
  if x=='loop':loops[k].append([])
  for kind,j in reversed(stack):
   if kind=="loop":loops[k][j].append(x);break
  if x=='end' and stack:stack.pop()
for k,v in [(k,v) for k,v in c.most_common() if k in d][:3]:
 print(sys.argv[1],k,v,d[k].most_common())
 for loop in loops[k][:24]:print("LOOP",sys.argv[1],k,*loop[:1200])
