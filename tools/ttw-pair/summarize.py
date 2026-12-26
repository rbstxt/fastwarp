"""Summarize complete AB/BA blocks only. Positive ratios favor FastWarp."""
import collections, csv, json, statistics as st, sys
from pathlib import Path

def classify(runs):
    if runs and runs[0]['kind']=='noDirect':
        runs=[dict(r,kind='bw' if r['kind']=='noDirect' else r['kind']) for r in runs]
    if len(runs) != 4 or [(r['i'],r['kind']) for r in runs] != [(0,'bw'),(0,'ttw'),(1,'ttw'),(1,'bw')]:
        return 'incomplete'
    if any(r.get('problem') or r.get('error') or r['errors'] for r in runs): return 'error'
    if any(r['frames']!=r['wanted'] or len(r['timings'])!=r['wanted'] or r['frames']<=20 for r in runs): return 'frames'
    if len({(r['frames'],tuple(r['size']),r['gpu'],r['sync']) for r in runs})!=1: return 'setup'
    if any(r['drift'] for r in runs): return 'passes'
    if any(r['states']!=runs[0]['states'] for r in runs):
        return 'unstable' if runs[0]['states']!=runs[3]['states'] or runs[1]['states']!=runs[2]['states'] else 'state'
    if any(len(r.get('pixelDiff',{}))!=2 for r in runs[1::2]): return 'no pixels'
    worst=max(p['max'] for r in runs[1::2] for p in r['pixelDiff'].values())
    return 'exact' if not worst else 'minor' if worst<=4 else 'pixels'

def summary(file):
    groups=collections.defaultdict(list)
    for l in Path(file).read_text().splitlines():
        if l.strip():groups[json.loads(l)['id']].append(json.loads(l))
    rows=[]
    for id,runs in groups.items():
        status=classify(runs)
        row=dict(id=id,status=status)
        rows.append(row)
        if status in ('error','incomplete','frames','setup'): continue
        for key,column,section in [('first',1,slice(0,20)),('issue',0,slice(20,None)),('total',1,slice(20,None)),('all',1,slice(None))]:
            vals=[st.mean(t[column] for t in r['timings'][section]) for r in runs]
            a,b,c,d=vals
            if min(vals)<=0: continue
            row[key]=st.geometric_mean([b/a,c/d])
            if key=='total':
                row.update(fw_ms=(a+d)/2,ttw_ms=(b+c)/2,ab=b/a,ba=c/d)
        row['max_delta']=max((p['max'] for r in runs[1::2] for p in r.get('pixelDiff',{}).values()),default=None)
    if not rows:return
    with open(Path(file).with_suffix('.csv'),'w') as f:
        writer=csv.DictWriter(f,fieldnames=list(dict.fromkeys(k for r in rows for k in r)))
        writer.writeheader();writer.writerows(rows)
    print(collections.Counter(r['status'] for r in rows))
    for pool in [('exact',),('exact','minor'),('exact','minor','pixels')]:
        keep=[r for r in rows if r['status'] in pool and 'total' in r]
        if keep: print(pool,len(keep),{k:round(st.geometric_mean(r[k] for r in keep if k in r),3) for k in ('first','issue','total','all')},'wins',sum(r['total']>1 for r in keep))
    losses=[r for r in rows if r['status'] in ('exact','minor') and max(r.get('ab',1),r.get('ba',1))<1]
    for r in sorted(losses,key=lambda r:r['fw_ms']-r['ttw_ms'], reverse=True)[:8]:
        print(r['id'],*(round(r[k],3) for k in ('fw_ms','ttw_ms','issue','total','ab','ba')))
if __name__=='__main__':summary(sys.argv[1])
