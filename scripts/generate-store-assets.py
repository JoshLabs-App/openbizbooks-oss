#!/opt/homebrew/opt/python@3.14/bin/python3.14
"""
生成 OpenBizBooks 3.0 双端商店截图、512px Play 图标与 1024x500 Feature Graphic。
"""
import functools
import http.server
import os
import socketserver
import threading
import time
from pathlib import Path
from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parent.parent
WEB_DIR = ROOT / "apps" / "web"
APP_ICON_SRC = ROOT / "apps" / "ios" / "OpenBizBooks" / "Assets.xcassets" / "AppIcon.appiconset" / "icon-1024.png"
META = ROOT / "store" / "metadata"
TMP_RAW = Path("/tmp/obb-store-raw")

FONT_EN_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Arial Bold.ttf",
    "/Library/Fonts/NotoSans-VariableFont_wdth,wght.ttf",
]
FONT_EN_REG_CANDIDATES = [
    "/System/Library/Fonts/Supplemental/Arial.ttf",
    "/Library/Fonts/NotoSans-VariableFont_wdth,wght.ttf",
]
FONT_ZH_CANDIDATES = [
    "/System/Library/Fonts/Hiragino Sans GB.ttc",
    "/Library/Fonts/NotoSansSC-VariableFont_wght.ttf",
    "/Library/Fonts/Arial Unicode.ttf",
]


def load_font(candidates, size):
    for p in candidates:
        if os.path.exists(p):
            try:
                return ImageFont.truetype(p, size)
            except Exception:
                continue
    return ImageFont.load_default()


SLIDES = [
    {
        "key": "home",
        "tab": "home",
        "en_title": "AI Finance Teammate",
        "en_sub": "Talk or snap receipts. You confirm every entry.",
        "zh_title": "AI 财务同事",
        "zh_sub": "随口记账、拍小票，每笔确认后精准入账",
    },
    {
        "key": "overview",
        "tab": "overview",
        "en_title": "Clear Business Overview",
        "en_sub": "Profit, cash flow, receivables & tax at a glance",
        "zh_title": "生意总览一目了然",
        "zh_sub": "利润、现金流、逾期应收与报税门槛实时呈现",
    },
    {
        "key": "ledger",
        "tab": "ledger",
        "en_title": "Double-Entry Precision",
        "en_sub": "On-device accounting engine with instant search",
        "zh_title": "严谨复式明细账",
        "zh_sub": "本地确定性引擎按分拆税，搜索分类一步直达",
    },
    {
        "key": "invoices",
        "tab": "invoices",
        "en_title": "Invoices & Clients",
        "en_sub": "Create trilingual invoices & track overdue bills",
        "zh_title": "专业发票与客户",
        "zh_sub": "项目开票、三语导出与客户往来清清楚楚",
    },
    {
        "key": "tax",
        "tab": "tax",
        "en_title": "Tax & Payroll Ready",
        "en_sub": "CRA T2125, GST/HST methods, Schedule C & T4/W-2",
        "zh_title": "报税与工资单就绪",
        "zh_sub": "支持 GST/HST 对比、T2125/Schedule C 与 T4",
    },
]


class QuietHandler(http.server.SimpleHTTPRequestHandler):
    extensions_map = {
        **http.server.SimpleHTTPRequestHandler.extensions_map,
        ".mjs": "application/javascript; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".wasm": "application/wasm",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".webp": "image/webp",
    }

    def log_message(self, format, *args):
        pass


def start_server():
    handler = functools.partial(QuietHandler, directory=str(WEB_DIR))
    httpd = socketserver.TCPServer(("127.0.0.1", 0), handler)
    port = httpd.server_address[1]
    t = threading.Thread(target=httpd.serve_forever, daemon=True)
    t.start()
    return httpd, port


def capture_raw_screens(port):
    TMP_RAW.mkdir(parents=True, exist_ok=True)
    base_url = f"http://127.0.0.1:{port}/app.html?demo=1&tab=home"

    with sync_playwright() as p:
        browser = p.chromium.launch(headless=True)
        try:
            # 1. Phone raw screenshots (390x844 @ 2x)
            ctx_phone = browser.new_context(viewport={"width": 390, "height": 844}, device_scale_factor=2, locale="zh-CN")
            page = ctx_phone.new_page()
            page.goto(base_url, wait_until="networkidle")
            page.wait_for_function("() => !!window.OBB?.app?._debug?.()?.manifest", timeout=30000)
            # Trigger a clean sample prompt on Home so chat view looks rich
            page.evaluate("""() => {
              const inp = document.getElementById('wb-command-input');
              if (inp) {
                inp.value = 'Home Depot 买了 113 元材料含税';
                document.getElementById('btn-wb-send')?.click();
              }
            }""")
            page.wait_for_timeout(1200)
            # Dismiss any toast so screenshots are super clean
            page.evaluate("() => { const t = document.getElementById('obb-toast'); if (t) t.style.display='none'; }")

            for s in SLIDES:
                page.evaluate(f"() => window.OBB.app.switchTab('{s['tab']}')")
                page.wait_for_timeout(450)
                page.evaluate("() => { window.scrollTo(0, 0); const t = document.getElementById('obb-toast'); if (t) t.style.display='none'; }")
                page.screenshot(path=str(TMP_RAW / f"phone-{s['key']}.png"))
            ctx_phone.close()

            # 2. Tablet raw screenshots (1024x1366 @ 2x)
            ctx_tab = browser.new_context(viewport={"width": 1024, "height": 1366}, device_scale_factor=2, locale="zh-CN")
            tpage = ctx_tab.new_page()
            tpage.goto(base_url, wait_until="networkidle")
            tpage.wait_for_function("() => !!window.OBB?.app?._debug?.()?.manifest", timeout=30000)
            tpage.evaluate("""() => {
              const inp = document.getElementById('wb-command-input');
              if (inp) {
                inp.value = 'Home Depot 买了 113 元材料含税';
                document.getElementById('btn-wb-send')?.click();
              }
            }""")
            tpage.wait_for_timeout(1200)
            for s in SLIDES:
                tpage.evaluate(f"() => window.OBB.app.switchTab('{s['tab']}')")
                tpage.wait_for_timeout(450)
                tpage.evaluate("() => { window.scrollTo(0, 0); const t = document.getElementById('obb-toast'); if (t) t.style.display='none'; }")
                tpage.screenshot(path=str(TMP_RAW / f"tablet-{s['key']}.png"))
            ctx_tab.close()
        finally:
            browser.close()


def rounded_mask(size, radius):
    mask = Image.new("L", size, 0)
    draw = ImageDraw.Draw(mask)
    draw.rounded_rectangle([(0, 0), (size[0] - 1, size[1] - 1)], radius=radius, fill=255)
    return mask


def draw_gradient(width, height, top_rgb, bot_rgb):
    base = Image.new("RGB", (width, height), top_rgb)
    draw = ImageDraw.Draw(base)
    for y in range(height):
        r = int(top_rgb[0] + (bot_rgb[0] - top_rgb[0]) * y / max(1, height - 1))
        g = int(top_rgb[1] + (bot_rgb[1] - top_rgb[1]) * y / max(1, height - 1))
        b = int(top_rgb[2] + (bot_rgb[2] - top_rgb[2]) * y / max(1, height - 1))
        draw.line([(0, y), (width, y)], fill=(r, g, b))
    return base


def compose_slide(raw_path, out_path, width, height, title, subtitle, is_zh, is_tablet=False):
    bg = draw_gradient(width, height, (14, 118, 96), (9, 77, 63))
    draw = ImageDraw.Draw(bg)

    # Subtle decorative glow circles
    overlay = Image.new("RGBA", (width, height), (0, 0, 0, 0))
    od = ImageDraw.Draw(overlay)
    od.ellipse([int(width * 0.55), -int(height * 0.12), int(width * 1.25), int(height * 0.36)], fill=(255, 255, 255, 18))
    od.ellipse([-int(width * 0.25), int(height * 0.65), int(width * 0.45), int(height * 1.15)], fill=(255, 255, 255, 12))
    bg = Image.alpha_composite(bg.convert("RGBA"), overlay).convert("RGB")
    draw = ImageDraw.Draw(bg)

    title_size = int(height * (0.036 if not is_tablet else 0.034))
    sub_size = int(height * (0.020 if not is_tablet else 0.019))
    f_title = load_font(FONT_ZH_CANDIDATES if is_zh else FONT_EN_CANDIDATES, title_size)
    f_sub = load_font(FONT_ZH_CANDIDATES if is_zh else FONT_EN_REG_CANDIDATES, sub_size)

    top_pad = int(height * 0.055)
    tb = draw.textbbox((0, 0), title, font=f_title)
    tw = tb[2] - tb[0]
    th = tb[3] - tb[1]
    draw.text(((width - tw) // 2, top_pad), title, font=f_title, fill=(255, 255, 255))

    sb = draw.textbbox((0, 0), subtitle, font=f_sub)
    sw = sb[2] - sb[0]
    sh = sb[3] - sb[1]
    sub_y = top_pad + th + int(height * 0.016)
    draw.text(((width - sw) // 2, sub_y), subtitle, font=f_sub, fill=(222, 247, 239))

    # Device frame
    raw = Image.open(raw_path).convert("RGB")
    frame_top = sub_y + sh + int(height * 0.038)
    avail_h = height - frame_top - int(height * 0.032)
    avail_w = int(width * (0.84 if not is_tablet else 0.82))
    scale = min(avail_w / raw.width, avail_h / raw.height)
    dw = int(raw.width * scale)
    dh = int(raw.height * scale)
    resized = raw.resize((dw, dh), Image.Resampling.LANCZOS)

    fx = (width - dw) // 2
    fy = frame_top
    bezel = max(14, int(dw * 0.022))
    outer_r = max(36, int(dw * 0.075))
    inner_r = max(24, int(dw * 0.058))

    # Soft shadow + dark bezel
    draw.rounded_rectangle(
        [fx - bezel, fy - bezel, fx + dw + bezel, fy + dh + bezel],
        radius=outer_r,
        fill=(24, 24, 27),
        outline=(255, 255, 255),
        width=2,
    )
    mask = rounded_mask((dw, dh), inner_r)
    bg.paste(resized, (fx, fy), mask)

    out_path.parent.mkdir(parents=True, exist_ok=True)
    bg.convert("RGB").save(out_path, "PNG", optimize=True)


def generate_play_icon_and_feature():
    icon_src = Image.open(APP_ICON_SRC).convert("RGB")
    icon_512 = icon_src.resize((512, 512), Image.Resampling.LANCZOS)

    for locale, is_zh in [("en-US", False), ("zh-CN", True)]:
        img_dir = META / "android" / locale / "images"
        img_dir.mkdir(parents=True, exist_ok=True)
        icon_512.save(img_dir / "icon.png", "PNG", optimize=True)

        # Feature Graphic 1024x500
        fg = draw_gradient(1024, 500, (14, 118, 96), (11, 87, 71))
        ov = Image.new("RGBA", (1024, 500), (0, 0, 0, 0))
        od = ImageDraw.Draw(ov)
        od.ellipse([650, -120, 1120, 350], fill=(255, 255, 255, 20))
        od.ellipse([-120, 260, 320, 660], fill=(255, 255, 255, 14))
        fg = Image.alpha_composite(fg.convert("RGBA"), ov).convert("RGB")
        draw = ImageDraw.Draw(fg)

        badge = icon_src.resize((160, 160), Image.Resampling.LANCZOS).convert("RGBA")
        bmask = rounded_mask((160, 160), 34)
        # Soft drop shadow + crisp translucent white rim so the forest-green badge stands out on green banner
        fg_rgba = fg.convert("RGBA")
        shadow = Image.new("RGBA", (1024, 500), (0, 0, 0, 0))
        sdraw = ImageDraw.Draw(shadow)
        sdraw.rounded_rectangle([(82, 174), (246, 338)], radius=36, fill=(5, 36, 29, 75))
        sdraw.rounded_rectangle([(81, 167), (247, 333)], radius=36, outline=(255, 255, 255, 155), width=3)
        fg_rgba = Image.alpha_composite(fg_rgba, shadow)
        fg_rgba.paste(badge, (84, 170), bmask)
        fg = fg_rgba.convert("RGB")
        draw = ImageDraw.Draw(fg)

        f_big = load_font(FONT_ZH_CANDIDATES if is_zh else FONT_EN_CANDIDATES, 54)
        f_med = load_font(FONT_ZH_CANDIDATES if is_zh else FONT_EN_REG_CANDIDATES, 26)
        f_tag = load_font(FONT_ZH_CANDIDATES if is_zh else FONT_EN_REG_CANDIDATES, 20)

        draw.text((278, 152), "OpenBizBooks", font=f_big, fill=(255, 255, 255))
        sub_line = "AI 财务同事 · 离线记账、发票、工资与报税" if is_zh else "AI Books, Invoices, Payroll & Tax"
        tag_line = "由 JoshMoney 3.0 升级 · 本地算准每一分钱" if is_zh else "Formerly JoshMoney · On-device precision accounting"
        draw.text((278, 228), sub_line, font=f_med, fill=(230, 250, 243))
        draw.text((278, 276), tag_line, font=f_tag, fill=(186, 232, 217))
        fg.convert("RGB").save(img_dir / "featureGraphic.png", "PNG", optimize=True)


def main():
    httpd, port = start_server()
    try:
        print(f"-> Serving apps/web on 127.0.0.1:{port} and capturing live app screenshots...")
        capture_raw_screens(port)
    finally:
        httpd.shutdown()
        httpd.server_close()

    print("-> Composing iOS & Android store screenshots...")
    for idx, s in enumerate(SLIDES, start=1):
        raw_p = TMP_RAW / f"phone-{s['key']}.png"
        raw_t = TMP_RAW / f"tablet-{s['key']}.png"

        # iOS en-CA + zh-Hans
        compose_slide(raw_p, META / "ios/en-CA/screenshots/APP_IPHONE_65" / f"0{idx}-{s['key']}.png", 1284, 2778, s["en_title"], s["en_sub"], False, False)
        compose_slide(raw_t, META / "ios/en-CA/screenshots/APP_IPAD_PRO_3GEN_129" / f"0{idx}-{s['key']}.png", 2048, 2732, s["en_title"], s["en_sub"], False, True)
        compose_slide(raw_p, META / "ios/zh-Hans/screenshots/APP_IPHONE_65" / f"0{idx}-{s['key']}.png", 1284, 2778, s["zh_title"], s["zh_sub"], True, False)
        compose_slide(raw_t, META / "ios/zh-Hans/screenshots/APP_IPAD_PRO_3GEN_129" / f"0{idx}-{s['key']}.png", 2048, 2732, s["zh_title"], s["zh_sub"], True, True)

        # Android en-US + zh-CN phone
        compose_slide(raw_p, META / "android/en-US/images/phoneScreenshots" / f"0{idx}-{s['key']}.png", 1080, 1920, s["en_title"], s["en_sub"], False, False)
        compose_slide(raw_p, META / "android/zh-CN/images/phoneScreenshots" / f"0{idx}-{s['key']}.png", 1080, 1920, s["zh_title"], s["zh_sub"], True, False)

        if idx <= 2:
            compose_slide(raw_t, META / "android/en-US/images/sevenInchScreenshots" / f"0{idx}-{s['key']}.png", 1200, 1920, s["en_title"], s["en_sub"], False, True)
            compose_slide(raw_t, META / "android/zh-CN/images/sevenInchScreenshots" / f"0{idx}-{s['key']}.png", 1200, 1920, s["zh_title"], s["zh_sub"], True, True)
            compose_slide(raw_t, META / "android/en-US/images/tenInchScreenshots" / f"0{idx}-{s['key']}.png", 1600, 2560, s["en_title"], s["en_sub"], False, True)
            compose_slide(raw_t, META / "android/zh-CN/images/tenInchScreenshots" / f"0{idx}-{s['key']}.png", 1600, 2560, s["zh_title"], s["zh_sub"], True, True)

    generate_play_icon_and_feature()
    print("-> Done generating all store assets.")


if __name__ == "__main__":
    main()
