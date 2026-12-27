#!/usr/bin/env python3
# 用途：把一个目录里的截图（或多目录同名图）拼成对照长图，减少看图次数。
# 用法：ui-montage.py <输出.png> <目录或文件...>   —— 多个目录时按同名图并排（改前|改后）；单目录时按文件名顺序平铺。
import sys, os
from PIL import Image, ImageDraw
out, srcs = sys.argv[1], sys.argv[2:]
GAP = 12
def label(img, text):
    d = ImageDraw.Draw(img); d.rectangle([0, 0, img.width, 16], fill=(0, 0, 0)); d.text((4, 2), text, fill=(255, 255, 255))
    return img
if len(srcs) == 1 and os.path.isdir(srcs[0]):
    fs = sorted(f for f in os.listdir(srcs[0]) if f.endswith('.png'))
    ims = [label(Image.open(os.path.join(srcs[0], f)).convert('RGB'), f[:-4]) for f in fs]
    per = 4
    rows = [ims[i:i + per] for i in range(0, len(ims), per)]
else:
    dirs = [s for s in srcs if os.path.isdir(s)]
    names = sorted(set.intersection(*[set(f for f in os.listdir(d) if f.endswith('.png')) for d in dirs]))
    rows = [[label(Image.open(os.path.join(d, n)).convert('RGB'), os.path.basename(d.rstrip('/')) + ':' + n[:-4]) for d in dirs] for n in names]
    # 每行一个页面的前后对比；每 3 个页面成一张
    per = 3
    rows = [sum(rows[i:i + per], []) for i in range(0, len(rows), per)]
W = max(sum(i.width for i in r) + GAP * (len(r) - 1) for r in rows)
H = sum(max(i.height for i in r) for r in rows) + GAP * (len(rows) - 1)
canvas = Image.new('RGB', (W, H), (128, 128, 128)); y = 0
for r in rows:
    x = 0
    for i in r:
        canvas.paste(i, (x, y)); x += i.width + GAP
    y += max(i.height for i in r) + GAP
canvas.save(out); print(out, canvas.size)
