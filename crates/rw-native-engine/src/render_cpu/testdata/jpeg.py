"""Makes jpeg.bin for the test in ../jpeg.rs: small made-up pictures in every kind of JPEG that Pillow writes, each with
the Adler-32 of what libjpeg-turbo (in Pillow) decodes. Usage: python3 jpeg.py"""
import io, os, random, struct, zlib
from PIL import Image, ImageDraw, ImageFilter
random.seed(5)
out, n = b'', 0
def picture(w, h, grey):
    p = Image.new('RGB', (w, h))
    d = ImageDraw.Draw(p)
    for _ in range(12):
        x, y = random.randrange(-w, w), random.randrange(-h, h)
        d.ellipse([x, y, x + random.randrange(2, 2 * w + 3), y + random.randrange(2, 2 * h + 3)], fill=tuple(random.randrange(256) for _ in range(3)))
    noise = Image.effect_noise((w, h), 60).convert('RGB')
    p = Image.blend(p, noise, random.choice([0, .1, .4])).filter(ImageFilter.GaussianBlur(random.choice([0, .7])))
    return p.convert('L') if grey else p
sizes = [(1, 1), (2, 3), (5, 4), (8, 8), (16, 16), (17, 9), (33, 47), (40, 24), (63, 64)]
for i in range(72):
    w, h = sizes[i % len(sizes)]
    how = dict(quality=random.choice([10, 50, 75, 90, 95, 100]), progressive=i % 2 == 1, optimize=i % 5 == 0)
    grey = i % 9 == 4
    if not grey: how['subsampling'] = random.choice(['4:4:4', '4:2:2', '4:2:0', '4:2:0'])
    if i % 7 == 3: how['restart_marker_blocks'] = random.choice([1, 2, 5])
    if i % 11 == 6 and not grey: how.update(keep_rgb=True, subsampling='4:4:4')
    b = io.BytesIO(); picture(w, h, grey).save(b, 'JPEG', **how); b = b.getvalue()
    # Pillow reads with libjpeg's defaults: the exact IDCT and the smooth enlargement, like browsers.
    p = Image.open(io.BytesIO(b)); assert p.size == (w, h)
    out += struct.pack('<I', len(b)) + b + struct.pack('<III', w, h, zlib.adler32(p.convert('RGB').tobytes())); n += 1
open(os.path.join(os.path.dirname(os.path.abspath(__file__)), 'jpeg.bin'), 'wb').write(out + struct.pack('<I', 0))
print(n, 'pictures', len(out), 'bytes')
