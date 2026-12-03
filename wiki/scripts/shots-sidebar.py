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


def ensure_sidebar(page):
    if page.locator("#menu-btn").is_visible():
        page.click("#menu-btn")
        page.wait_for_timeout(500)


def annotate(page, items, footer=None):
    """items: list of (rect, label, note) where rect is dict x/y/w/h in viewport coords."""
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
                badge.style.cssText = `position:absolute;left:${it.x - 11}px;top:${it.y - 11}px;width:22px;height:22px;border-radius:50%;background:#d9480f;color:#fff;font:600 13px/22px -apple-system,BlinkMacSystemFont,"Segoe UI",sans-serif;text-align:center;box-shadow:0 1px 3px rgba(0,0,0,.3);`;
                root.appendChild(badge);
            }
            if (payload.footer) {
                const bar = document.createElement('div');
                bar.textContent = payload.footer;
                bar.style.cssText = 'position:absolute;left:0;right:0;bottom:0;padding:9px 16px;background:rgba(255,252,246,.96);border-top:1px solid #e6d9c6;color:#3d2f24;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
                root.appendChild(bar);
            }
            document.body.appendChild(root);
        }""",
        {"items": items, "footer": footer},
    )


def box_of(page, selector, nth=0):
    loc = page.locator(selector).nth(nth)
    loc.scroll_into_view_if_needed()
    page.wait_for_timeout(150)
    b = loc.bounding_box()
    return {"x": b["x"], "y": b["y"], "w": b["width"], "h": b["height"]}


def shot(page, name, region=None):
    page.wait_for_timeout(300)
    capture(page, os.path.join(OUT, name + ".png"), region=region)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=False)
    ctx = browser.new_context(viewport={"width": 1080, "height": 900}, device_scale_factor=2, locale="zh-CN")
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)

    # 01 sidebar resize
    page.locator(".session-item-title", has_text="支付回调重试策略梳理").first.click()
    page.wait_for_timeout(1200)
    handle = page.locator("#sidebar-resizer")
    b = handle.bounding_box()
    page.mouse.move(b["x"] + b["width"] / 2, b["y"] + 200)
    page.mouse.down()
    page.mouse.move(b["x"] + b["width"] / 2 + 70, b["y"] + 200, steps=12)
    page.mouse.up()
    page.wait_for_timeout(500)
    r = box_of(page, "#sidebar-resizer")
    r["x"] -= 3
    r["w"] = 8
    r["y"] = 116
    r["h"] = 240
    annotate(
        page,
        [dict(r, label="1")],
        "1  拖动会话列表右边缘调整宽度，宽度记入 localStorage，刷新后保持",
    )
    shot(page, "01-sidebar-resize", region=(max(0, r["x"] - 280), 90, 560, 380))


    # 02 collapse sidebar
    page.reload(wait_until="networkidle")
    page.wait_for_timeout(1500)
    page.click("#sidebar-collapse-btn")
    page.wait_for_timeout(600)
    r = box_of(page, "#menu-btn")
    annotate(page, [dict(r, label="1")], "1  收起会话列表后，点左上角按钮重新展开")
    shot(page, "02-sidebar-collapsed", region=(0, 0, 460, 220))

    # 03 group fold: highlight folded group containing current session + unread dot
    page.reload(wait_until="networkidle")
    page.wait_for_timeout(1500)
    ensure_sidebar(page)
    page.locator(".session-item-title", has_text="支付回调重试策略梳理").first.click()
    page.wait_for_timeout(1000)
    # collapse the group header of 业务开发
    page.locator(".session-group-header", has_text="业务开发").first.click()
    page.locator(".session-group-header", has_text="文档").first.click()
    page.wait_for_timeout(500)
    r1 = box_of(page, ".session-group-header", 0)
    r2 = box_of(page, ".session-group-header", 2)
    annotate(
        page,
        [dict(r1, label="1"), dict(r2, label="2")],
        "1  折叠组头高亮（当前会话在该组）；悬停可见「运行中」徽标 · 2  组头的未读红点",
    )
    shot(page, "03-group-fold")
    page.locator(".session-group-header", has_text="业务开发").first.click()
    page.locator(".session-group-header", has_text="文档").first.click()
    page.wait_for_timeout(400)

    # 04 tab title
    page.reload(wait_until="networkidle")
    page.wait_for_timeout(1500)
    ensure_sidebar(page)
    page.locator(".session-item-title", has_text="支付回调重试策略梳理").first.click()
    page.wait_for_timeout(1000)
    title = page.title()
    print("document.title =", title)
    r = box_of(page, "#chat-title")
    annotate(page, [dict(r, label="1")], f"1  浏览器标签页标题与当前会话标题一致：{title}")
    # 04 由 shots-tab.py 抓取带浏览器标签栏的窗口截图

    # 05 hover long title tooltip (native title needs headful; tooltip is drawn as an overlay mock)
    page.reload(wait_until="networkidle")
    page.wait_for_timeout(1500)
    ensure_sidebar(page)
    item = page.locator(".session-item", has_text="任务队列重构方案讨论").first
    item.hover()
    page.wait_for_timeout(700)
    tb = item.locator(".session-item-title").bounding_box()
    page.evaluate(
        """(payload) => {
            const old = document.getElementById('shot-anno');
            if (old) old.remove();
            const root = document.createElement('div');
            root.id = 'shot-anno';
            root.style.cssText = 'position:fixed;inset:0;pointer-events:none;z-index:2147483647;';
            const tip = document.createElement('div');
            tip.textContent = payload.text;
            tip.style.cssText = `position:absolute;left:${payload.x}px;top:${payload.y}px;padding:6px 10px;background:#fffdf8;border:1px solid #cdbca6;border-radius:6px;box-shadow:0 6px 18px rgba(60,40,20,.18);color:#2f241b;font:13px/1.45 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC",sans-serif;white-space:nowrap;`;
            root.appendChild(tip);
            const frame = document.createElement('div');
            frame.style.cssText = `position:absolute;left:${payload.x - 6}px;top:${payload.y - 6}px;width:${payload.w + 12}px;height:${payload.h + 12}px;border:2px solid #d9480f;border-radius:6px;`;
            root.appendChild(frame);
            const bar = document.createElement('div');
            bar.textContent = '悬停会话标题时显示完整标题；同一行右侧出现重命名 / 删除等操作按钮';
            bar.style.cssText = 'position:absolute;left:0;right:0;bottom:0;padding:9px 16px;background:rgba(255,252,246,.96);border-top:1px solid #e6d9c6;color:#3d2f24;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC",sans-serif;';
            root.appendChild(bar);
            document.body.appendChild(root);
        }""",
        {"x": tb["x"], "y": tb["y"] + tb["height"] + 8, "w": tb["width"], "h": tb["height"], "text": "任务队列重构方案讨论（长会话）"},
    )
    shot(page, "05-hover-title")

    # 06 session id copy
    page.reload(wait_until="networkidle")
    page.wait_for_timeout(1500)
    ensure_sidebar(page)
    page.locator(".session-item-title", has_text="支付回调重试策略梳理").first.click()
    page.wait_for_timeout(800)
    item = page.locator(".session-item.active").first
    item.hover()
    page.wait_for_timeout(600)
    rid = item.locator(".session-item-claude-id").bounding_box()
    rbtn = item.locator(".session-item-claude-id-copy").bounding_box()
    rid["x"] -= 4; rid["y"] -= 2; rid["width"] += 8; rid["height"] += 4
    rbtn["x"] -= 5; rbtn["y"] -= 5; rbtn["width"] += 10; rbtn["height"] += 10
    annotate(
        page,
        [
            {"x": rid["x"], "y": rid["y"], "w": rid["width"], "h": rid["height"], "label": "1"},
            {"x": rbtn["x"], "y": rbtn["y"], "w": rbtn["width"], "h": rbtn["height"], "label": "2"},
        ],
        "1  会话项下方显示 CLI session id · 2  悬停出现复制按钮，点击即复制整串 id",
    )
    shot(page, "06-session-id-copy")

    browser.close()
