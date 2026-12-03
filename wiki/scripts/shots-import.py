import os

from playwright.sync_api import sync_playwright
from shotlib import capture

_HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("CC_WEB_SHOTS_DIR", os.path.join(_HERE, "..", "shots"))
BASE = os.environ.get("CC_WEB_BASE", "http://127.0.0.1:18002/")
PW = os.environ.get("CC_WEB_PASSWORD", "")
if not PW:
    raise SystemExit("请设置 CC_WEB_PASSWORD")


def login(page):
    page.goto(BASE, wait_until="networkidle", timeout=30000)
    page.wait_for_timeout(600)
    if page.locator("#login-password").count() and page.locator("#login-password").is_visible():
        page.fill("#login-password", PW)
        page.click("#login-form button[type=submit]")
        page.wait_for_selector("#app:not([hidden])", timeout=15000)
    page.wait_for_timeout(1500)


def rect(loc):
    b = loc.bounding_box()
    if not b:
        raise RuntimeError("no box")
    return {"x": b["x"], "y": b["y"], "w": b["width"], "h": b["height"]}


with sync_playwright() as p:
    browser = p.chromium.launch(headless=False)
    ctx = browser.new_context(viewport={"width": 1080, "height": 900}, device_scale_factor=2, locale="zh-CN")
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)
    page.click("#new-chat-arrow")
    page.wait_for_selector("#new-chat-dropdown:not([hidden])", timeout=10000)
    page.wait_for_timeout(300)
    page.click("#import-session-btn")
    page.wait_for_selector(".import-search-row", timeout=20000)
    page.wait_for_timeout(800)
    page.fill(".import-search-row input", "cc")
    page.wait_for_timeout(900)
    print("count:", page.locator(".import-search-count").inner_text())
    print("items:", page.locator(".import-item").count())
    r_search = rect(page.locator(".import-search-row"))
    r_count = rect(page.locator(".import-search-count"))
    r_items = page.locator(".import-item")
    r0 = rect(r_items.nth(0))
    r1 = rect(r_items.nth(1))
    page.evaluate(
        """(payload) => {
            const old = document.getElementById('shot-anno');
            if (old) old.remove();
            const root = document.createElement('div');
            root.id = 'shot-anno';
            root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
            for (const it of payload.items) {
                const box = document.createElement('div');
                box.style.cssText = `position:absolute;left:${it.x}px;top:${it.y}px;width:${it.w}px;height:${it.h}px;border:2px solid #d9480f;border-radius:6px;box-shadow:0 0 0 2px rgba(255,255,255,.7);`;
                root.appendChild(box);
                const badge = document.createElement('div');
                badge.textContent = it.label;
                badge.style.cssText = `position:absolute;left:${it.x + (it.dx ?? -11)}px;top:${it.y + (it.dy ?? -11)}px;width:22px;height:22px;border-radius:50%;background:#d9480f;color:#fff;font:600 13px/22px sans-serif;text-align:center;`;
                root.appendChild(badge);
            }
            const bar = document.createElement('div');
            bar.textContent = payload.footer;
            bar.style.cssText = 'position:absolute;left:0;right:0;bottom:0;padding:9px 16px;background:rgba(255,252,246,.96);border-top:1px solid #e6d9c6;color:#3d2f24;font:13px/1.5 sans-serif;';
            root.appendChild(bar);
            document.body.appendChild(root);
        }""",
        {
            "items": [
                dict(r_search, label="1", dx=-24, dy=-4),
                dict(r_count, label="2", dx=r_count["w"] + 6, dy=-4),
                dict(r0, label="3", dx=-11, dy=-11),
                dict(r1, label="4", dx=-11, dy=-11),
            ],
            "footer": "1  按标题或项目目录过滤 · 2  命中数 · 3/4  命中项可单独导入",
        },
    )
    capture(page, os.path.join(OUT, "36-import-search.png"))
    browser.close()
