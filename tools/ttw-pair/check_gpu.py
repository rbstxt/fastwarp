"""Check the renderer names in a paired.jsonl stream. Does not affect the timing summary."""
import json, sys, collections
path = sys.argv[1]
require_metal = len(sys.argv) > 2 and sys.argv[2] == '1'
seen = collections.Counter()
for line in open(path):
    if not line.strip():
        continue
    row = json.loads(line)
    if row.get('gpu'):
        seen[(row.get('kind'), row['gpu'])] += 1
for (kind, gpu), count in sorted(seen.items()):
    print(f'{kind}: {count} runs on {gpu}')
if not seen:
    raise SystemExit('no WebGL renderer was reported')
if require_metal:
    for kind in ('bw', 'ttw'):
        values = [gpu for (k, gpu) in seen if k == kind]
        if not values or not all('ANGLE Metal Renderer' in gpu and 'SwiftShader' not in gpu for gpu in values):
            raise SystemExit(f'{kind} did not consistently use ANGLE Metal: {values}')
    print('Metal GPU check passed for both engines')
