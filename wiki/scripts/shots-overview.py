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


def annotate(page, items, footer=None):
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
                bar.style.cssText = 'position:absolute;left:0;right:0;bottom:0;padding:9px 16px;background:rgba(255,252,246,.96);border-top:1px solid #e6d9c6;color:#3d2f24;font:13px/1.5 -apple-system,BlinkMacSystemFont,"Segoe UI","Noto Sans CJK SC",sans-serif;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;';
                root.appendChild(bar);
            }
            document.body.appendChild(root);
        }""",
        {"items": items, "footer": footer},
    )


def box(page, selector, nth=0):
    loc = page.locator(selector).nth(nth)
    loc.scroll_into_view_if_needed()
    page.wait_for_timeout(120)
    b = loc.bounding_box()
    if not b:
        raise RuntimeError("no box for " + selector)
    return {"x": b["x"], "y": b["y"], "w": b["width"], "h": b["height"]}


def shot(page, name, region=None):
    page.wait_for_timeout(350)
    capture(page, os.path.join(OUT, name + ".png"), region=region)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=False)
    ctx = browser.new_context(viewport={"width": 1080, "height": 900}, device_scale_factor=2, locale="zh-CN")
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)
    page.click("#session-overview-btn")
    page.wait_for_timeout(1200)

    # 07 overview
    r_search = box(page, ".session-overview-search")
    r_filters = box(page, ".session-overview-controls")
    r_focus = box(page, "#session-overview-focus")
    r_audit = box(page, "#session-overview-title-audit")
    annotate(
        page,
        [
            dict(r_search, label="1"),
            dict(r_focus, label="2"),
            dict(r_filters, label="3", dx=8, dy=-30),
            dict(r_audit, label="4"),
        ],
        "1  搜索标题/项目/会话 ID · 2  最近活跃 · 3  按 Agent 与状态筛选 · 4  整理标题",
    )
    shot(page, "07-overview")

    # 08 overview search with body + regex
    page.fill("#session-overview-search", "^线上|回调")
    page.click("#session-overview-body-search")
    page.click("#session-overview-regex")
    page.wait_for_timeout(1200)
    r = box(page, ".session-overview-search")
    rcount = box(page, "#session-overview-match-count")
    rcount["x"] -= 3
    rcount["w"] += 6
    annotate(
        page,
        [dict(r, label="1"), dict(rcount, label="2", dx=rcount["w"] / 2 - 11, dy=-26)],
        "1  正文搜索与正则开关同时打开 · 2  命中条数；正文命中会显示命中位置与片段",
    )
    shot(page, "08-overview-search")

    # reset search
    page.click("#session-overview-body-search")
    page.click("#session-overview-regex")
    page.fill("#session-overview-search", "")
    page.wait_for_timeout(800)

    # 09 overview group collapse
    doc_group = page.locator(".session-overview-group", has_text="文档").first
    doc_group.scroll_into_view_if_needed()
    page.wait_for_timeout(300)
    doc_btn = doc_group.locator(".session-overview-group-toggle")
    doc_btn.click()
    page.wait_for_timeout(500)
    r = doc_group.locator(".session-overview-group-header").bounding_box()
    annotate(page, [dict(r, label="1")], "1  点击分组标题折叠/展开，折叠状态按分组持久化")
    shot(
        page,
        "09-overview-collapse",
        region=(max(0, r["x"] - 20), max(0, r["y"] - 46), r["width"] + 40, 196),
    )
    doc_btn.click()
    page.wait_for_timeout(400)

    # 10 overview item gateway & model (focus card)
    focus_item = page.locator("#session-overview-focus .session-overview-focus-card").first
    focus_item.scroll_into_view_if_needed()
    page.wait_for_timeout(200)
    rg = box(page, "#session-overview-focus .session-overview-focus-card", 0)
    annotate(page, [dict(rg, label="1")], "1  最近活跃卡片同时显示 Agent、当前路由与模型")
    shot(page, "10-overview-focus")

    # 11 title audit
    page.click("#session-overview-title-audit")
    page.wait_for_timeout(2500)
    rpanel = box(page, ".session-title-audit-panel")
    annotate(page, [dict(rpanel, label="1")], "1  整理标题：列出从首条提问派生的标题，逐条填写或确认后批量改名")
    shot(page, "11-title-audit")

    browser.close()
