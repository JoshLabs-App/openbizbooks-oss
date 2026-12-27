#!/usr/bin/env python3
# 用途：把截图目录里的 PNG 量化成 128 色调色板并优化，体积约减半，肉眼无差；用法：ui-png-shrink.py <目录...>
import sys, os
from PIL import Image
for d in sys.argv[1:]:
    for root, _, fs in os.walk(d):
        for f in fs:
            if f.endswith('.png'):
                p = os.path.join(root, f)
                Image.open(p).convert('RGB').quantize(128, method=Image.Quantize.MEDIANCUT, dither=Image.Dither.NONE).save(p, optimize=True)
