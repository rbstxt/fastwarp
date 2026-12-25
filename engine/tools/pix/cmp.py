import json,glob,os,sys
import numpy as np
# cmp.py A B [TW] : 画面の差。max 最大の差, n2 差が2を超える画素, n16 16を超える画素
A,B=sys.argv[1:3];T=sys.argv[3] if len(sys.argv)>3 else None
im=lambda d,i,f:np.fromfile(f'{d}/{i}-{f}.rgba',np.uint8).reshape(-1,4)[:,:3].astype(int)
def d(x,y):
    if x.shape!=y.shape: return (999,0,0)
    e=np.abs(x-y).max(1); return int(e.max()),int((e>2).sum()),int((e>16).sum())
same=0;n=0;bad=[]
for g in sorted(glob.glob(A+'/*.json')):
    i=os.path.basename(g)[:-5]
    if not os.path.exists(f'{B}/{i}.json'): continue
    a,b=json.load(open(g)),json.load(open(f'{B}/{i}.json')); n+=1
    if a.get('fail') or b.get('fail'): print('失敗',i,a.get('fail'),b.get('fail')); continue
    if b['errors'] and b['errors']!=a['errors']: print('エラー',i,b['errors'][:2])
    st=[k for k in a['states'] if k in b['states'] and a['states'][k]!=b['states'][k]]
    if st: print('状態が違う',i,st[:3])
    r=[(f,d(im(A,i,f),im(B,i,f))) for f in a['shots'] if f in b['shots']]
    w=max(r,key=lambda x:(x[1][1],x[1][0]),default=None)
    if w is None: print('比べられない',i); continue
    if w[1][0]==0: same+=1; continue
    l=f'{i} f{w[0]} 差{w[1]} 差のあるフレーム{sum(x[1][0]>0 for x in r)}/{len(r)}'
    if T and os.path.exists(f'{T}/{i}-{w[0]}.rgba'): t=im(T,i,w[0]); l+=f' 本家と 前{d(im(A,i,w[0]),t)} 後{d(im(B,i,w[0]),t)}'
    bad.append((w[1][1],l,i))
print(n,'作品 全フレーム完全一致',same)
for _,l,i in sorted(bad,reverse=True): print(l)
open('/tmp/pixbad','w').write(' '.join(i for *_,i in bad))
