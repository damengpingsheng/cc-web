import os
import subprocess

from PIL import Image, ImageDraw, ImageFont
from playwright.sync_api import sync_playwright

_HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("CC_WEB_SHOTS_DIR", os.path.join(_HERE, "..", "shots"))
RAW = os.path.join(OUT, "_04-raw.png")
BASE = os.environ.get("CC_WEB_BASE", "http://127.0.0.1:18002/")
PW = os.environ.get("CC_WEB_PASSWORD", "")
if not PW:
    raise SystemExit("请设置 CC_WEB_PASSWORD")
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"
ORANGE = "#d9480f"


def login(page):
    page.goto(BASE, wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(600)
    if page.locator("#login-password").count() and page.locator("#login-password").is_visible():
        page.fill("#login-password", PW)
        page.click("#login-form button[type=submit]")
        page.wait_for_selector("#app:not([hidden])", timeout=15000)
    page.wait_for_timeout(1500)


with sync_playwright() as p:
    browser = p.chromium.launch(
        headless=False,
        args=["--window-size=1200,900", "--window-position=0,0"],
    )
    ctx = browser.new_context(viewport={"width": 1200, "height": 800}, locale="zh-CN")
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)
    item = page.locator(".session-item", has_text="回归用例集整理").first
    item.scroll_into_view_if_needed()
    item.locator(".session-item-title").click()
    page.wait_for_timeout(1200)
    print("title:", page.title())
    tb = page.locator("#chat-title").bounding_box()
    subprocess.run(["import", "-window", "root", RAW], check=True)
    browser.close()

CHROME = 85
img = Image.open(RAW).convert("RGB")
crop = img.crop((0, 0, 780, 158))
TOP = 26
canvas0 = Image.new("RGB", (crop.width, crop.height + TOP), "#f7f7f7")
canvas0.paste(crop, (0, TOP))
crop = canvas0
draw = ImageDraw.Draw(crop)
font = ImageFont.truetype(FONT, 17, index=0)


def frame(x, y, w, h, label, dx=-11, dy=-11):
    draw.rectangle([x, y, x + w, y + h], outline=ORANGE, width=2)
    draw.ellipse([x + dx, y + dy, x + dx + 22, y + dy + 22], fill=ORANGE)
    draw.text((x + dx + 6, y + dy + 2), label, font=font, fill="#fff")


frame(6, 4 + TOP, 246, 34, "1")
frame(int(tb["x"]), int(tb["y"]) + CHROME + TOP, int(tb["width"]), int(tb["height"]), "2", dx=0, dy=-28)

bar_h = 40
canvas = Image.new("RGB", (crop.width, crop.height + bar_h), "#fffdf8")
canvas.paste(crop, (0, 0))
d = ImageDraw.Draw(canvas)
d.rectangle([0, crop.height, canvas.width, crop.height + 2], fill="#e6d9c6")
d.text((14, crop.height + 10), "1  浏览器标签页标题 · 2  会话头部标题，两者一致", font=font, fill="#3d2f24")
canvas.save(os.path.join(OUT, "04-tab-title.png"))
print("saved 04-tab-title")
