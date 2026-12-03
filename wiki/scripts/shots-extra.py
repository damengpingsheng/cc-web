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


def open_session(page, title):
    item = page.locator(".session-item", has_text=title).first
    item.scroll_into_view_if_needed()
    page.wait_for_timeout(150)
    item.locator(".session-item-title").click()
    page.wait_for_timeout(1000)


def annotate(page, items, footer=None, footer_bottom=0):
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
                const dx = it.dx === undefined ? -11 : it.dx;
                const dy = it.dy === undefined ? -11 : it.dy;
                badge.style.cssText = `position:absolute;left:${it.x + dx}px;top:${it.y + dy}px;width:22px;height:22px;border-radius:50%;background:#d9480f;color:#fff;font:600 13px/22px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-align:center;`;
                root.appendChild(badge);
            }
            if (payload.footer) {
                const bar = document.createElement('div');
                bar.textContent = payload.footer;
                bar.style.cssText = `position:absolute;left:0;right:0;bottom:${payload.footerBottom || 0}px;padding:9px 16px;background:rgba(255,252,246,.96);border-top:1px solid #e6d9c6;color:#3d2f24;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
                root.appendChild(bar);
            }
            document.body.appendChild(root);
        }""",
        {"items": items, "footer": footer, "footerBottom": footer_bottom},
    )


def rect(loc):
    b = loc.bounding_box()
    if not b:
        raise RuntimeError("no box")
    return {"x": b["x"], "y": b["y"], "w": b["width"], "h": b["height"]}


def shot(page, name):
    page.wait_for_timeout(350)
    capture(page, os.path.join(OUT, name + ".png"))


with sync_playwright() as p:
    browser = p.chromium.launch(headless=False)
    ctx = browser.new_context(viewport={"width": 1080, "height": 900}, device_scale_factor=2, locale="zh-CN")
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)
    open_session(page, "支付回调重试策略梳理")

    # 34 ↑ 回溯历史指令
    inp = page.locator("#msg-input")
    inp.click()
    page.wait_for_timeout(200)
    page.keyboard.press("ArrowUp")
    page.wait_for_timeout(400)
    print("history:", repr(inp.input_value()))
    r_inp = rect(inp)
    annotate(
        page,
        [dict(r_inp, label="1", dx=r_inp["w"] - 26, dy=8)],
        "1  聚焦输入框按 ↑ 取回之前发过的提问，按 ↓ 后退；再按 ↑ 可继续往前翻",
    )
    shot(page, "34-prompt-history")
    inp.fill("")

    # 35 草稿按会话暂存
    inp.fill("草稿：先确认回调验签用哪套证书，再决定重试策略")
    page.wait_for_timeout(500)
    open_session(page, "数据库迁移脚本评审")
    page.wait_for_timeout(500)
    open_session(page, "支付回调重试策略梳理")
    page.wait_for_timeout(700)
    print("draft back:", repr(inp.input_value()))
    r_inp = rect(inp)
    annotate(
        page,
        [dict(r_inp, label="1", dx=r_inp["w"] - 26, dy=8)],
        "1  在会话 A 写的草稿，切到别的会话再切回仍原样恢复；各会话草稿互不覆盖",
    )
    shot(page, "35-session-draft")
    inp.fill("")
    page.wait_for_timeout(300)

    # 33 小屏仍可用模型选择
    page.set_viewport_size({"width": 360, "height": 800})
    page.wait_for_timeout(700)
    page.click("#chat-model-state")
    page.wait_for_timeout(600)
    picker = page.locator("#option-picker")
    print("small picker visible:", picker.is_visible())
    r_picker = rect(picker)
    annotate(
        page,
        [dict(r_picker, label="1", dx=r_picker["w"] - 26, dy=8)],
        "1  窄屏下模型与思考强度选择器仍完整可用",
        footer_bottom=0,
    )
    shot(page, "33-small-model-picker")

    browser.close()
