import os

from playwright.sync_api import sync_playwright
from shotlib import capture

_HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("CC_WEB_SHOTS_DIR", os.path.join(_HERE, "..", "shots"))
BASE = os.environ.get("CC_WEB_BASE", "http://127.0.0.1:18002/")
PW = os.environ.get("CC_WEB_PASSWORD", "")
if not PW:
    raise SystemExit("请设置 CC_WEB_PASSWORD")

EXPOSE = """
  window.__ccQueueDemo = {
    start: () => startGenerating(),
    enqueue: (text) => enqueueMessage(text, [], currentMode, currentAgent),
  };
"""


def patch_app(route):
    resp = route.fetch()
    body = resp.text()
    idx = body.rfind("})();")
    if idx < 0:
        raise RuntimeError("app.js tail not found")
    body = body[:idx] + EXPOSE + body[idx:]
    route.fulfill(response=resp, body=body)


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
    ctx.route("**/app.js*", patch_app)
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)
    item = page.locator(".session-item", has_text="支付回调重试策略梳理").first
    item.scroll_into_view_if_needed()
    item.locator(".session-item-title").click()
    page.wait_for_timeout(1500)
    page.evaluate(
        """() => {
            window.__ccQueueDemo.start();
            window.__ccQueueDemo.enqueue('先用旧配置跑一遍基线测试，把失败日志留下来。');
            window.__ccQueueDemo.enqueue('跑完把失败用例整理成表格发我。');
        }"""
    )
    page.wait_for_timeout(600)
    print("queue items:", page.locator(".message-queue-item").count())
    page.fill("#msg-input", "修完再跑一遍全量回归")
    page.wait_for_timeout(400)
    r_queue = rect(page.locator("#message-queue"))
    r_status = rect(page.locator(".message-queue-status"))
    r_input = rect(page.locator("#msg-input"))
    r_send = rect(page.locator("#send-btn"))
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
                badge.style.cssText = `position:absolute;left:${it.x + dx}px;top:${it.y + dy}px;width:22px;height:22px;border-radius:50%;background:#d9480f;color:#fff;font:600 13px/22px sans-serif;text-align:center;`;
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
                dict(r_queue, label="1"),
                dict(r_status, label="2", dx=r_status["w"] - 26, dy=6),
                dict(r_send, label="3", dx=r_send["w"] - 26, dy=6),
            ],
            "footer": "1  生成中继续输入即排队，按顺序等待 · 2  本轮结束后自动发送 · 3  发送键切换为入队",
        },
    )
    page.wait_for_timeout(300)
    capture(page, os.path.join(OUT, "37-pending-queue.png"))
    browser.close()
