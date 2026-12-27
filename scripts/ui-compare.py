#!/usr/bin/env python3
# 用途：改前 / 改后对比图：上排改前、下排改后，每张图并排 4 个页面。
# 用法：ui-compare.py <改前目录> <改后目录> <输出前缀> [页面名...]   输出 <前缀>-1.png、-2.png …
import sys, os
from PIL import Image, ImageDraw
b, a, prefix, names = sys.argv[1], sys.argv[2], sys.argv[3], sys.argv[4:]
if not names:
    names = sorted(f[:-4] for f in os.listdir(a) if f.endswith('.png') and os.path.exists(os.path.join(b, f)))
GAP, PER = 10, 4
def lab(im, t):
    d = ImageDraw.Draw(im); d.rectangle([0, 0, im.width, 15], fill=(0, 0, 0)); d.text((4, 2), t, fill=(255, 255, 255)); return im
for k in range(0, len(names), PER):
    grp = names[k:k + PER]
    top = [lab(Image.open(os.path.join(b, n + '.png')).convert('RGB'), '改前 ' + n) for n in grp]
    bot = [lab(Image.open(os.path.join(a, n + '.png')).convert('RGB'), '改后 ' + n) for n in grp]
    w, h = top[0].size
    c = Image.new('RGB', ((w + GAP) * len(grp) - GAP, h * 2 + GAP), (128, 128, 128))
    for i, (t, u) in enumerate(zip(top, bot)):
        c.paste(t, (i * (w + GAP), 0)); c.paste(u, (i * (w + GAP), h + GAP))
    out = f'{prefix}-{k // PER + 1}.png'; c.convert('RGB').quantize(128, dither=Image.Dither.NONE).save(out, optimize=True); print(out)
