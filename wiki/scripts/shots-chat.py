import os
from playwright.sync_api import sync_playwright
from shotlib import capture
from PIL import Image, ImageDraw, ImageFont

_HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.environ.get("CC_WEB_SHOTS_DIR", os.path.join(_HERE, "..", "shots"))
BASE = os.environ.get("CC_WEB_BASE", "http://127.0.0.1:18002/")
PW = os.environ.get("CC_WEB_PASSWORD", "")
if not PW:
    raise SystemExit("请设置 CC_WEB_PASSWORD")
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"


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
    page.wait_for_timeout(1200)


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


def box(page, selector, nth=0, scroll=False):
    loc = page.locator(selector).nth(nth)
    if scroll:
        loc.scroll_into_view_if_needed()
        page.wait_for_timeout(120)
    b = loc.bounding_box()
    if not b:
        raise RuntimeError("no box for " + selector)
    return {"x": b["x"], "y": b["y"], "w": b["width"], "h": b["height"]}


def shot(page, name, region=None):
    page.wait_for_timeout(350)
    capture(page, os.path.join(OUT, name + ".png"), region=region)


def compose_vertical(before, after, out, captions):
    img1 = Image.open(before).convert("RGB")
    img2 = Image.open(after).convert("RGB")
    font = ImageFont.truetype(FONT, 34, index=0)
    bar = 56
    w = max(img1.width, img2.width)
    canvas = Image.new("RGB", (w, img1.height + img2.height + bar * 2), "#fffdf8")
    draw = ImageDraw.Draw(canvas)
    canvas.paste(img1, (0, 0))
    draw.rectangle([0, img1.height, w, img1.height + bar], fill="#f3e7d3")
    draw.text((20, img1.height + 10), captions[0], font=font, fill="#3d2f24")
    y = img1.height + bar
    canvas.paste(img2, (0, y))
    draw.rectangle([0, y + img2.height, w, y + img2.height + bar], fill="#f3e7d3")
    draw.text((20, y + img2.height + 10), captions[1], font=font, fill="#3d2f24")
    canvas.save(out)
    print("composed", out)


with sync_playwright() as p:
    browser = p.chromium.launch(headless=False)
    ctx = browser.new_context(viewport={"width": 1080, "height": 900}, device_scale_factor=2, locale="zh-CN")
    page = ctx.new_page()
    page.add_init_script("localStorage.setItem('cc-web-theme','washi')")
    login(page)

    # 12 消息悬停操作条与分钟级时间
    open_session(page, "数据库迁移脚本评审")
    target = page.locator("#messages .msg.user", has_text="线上 PG 版本是 12").first
    target.evaluate("el => el.scrollIntoView({block:'center'})")
    page.wait_for_timeout(300)
    target.hover()
    page.wait_for_timeout(400)
    ra = target.locator(".msg-actions").bounding_box()
    rt = target.locator(".msg-time").bounding_box()
    r_actions = {"x": ra["x"], "y": ra["y"], "w": ra["width"], "h": ra["height"]}
    r_time = {"x": rt["x"], "y": rt["y"], "w": rt["width"], "h": rt["height"]}
    annotate(
        page,
        [dict(r_actions, label="1"), dict(r_time, label="2", dx=r_time["w"] / 2 - 11, dy=-26)],
        "1  悬停气泡出现复制 / 编辑 / 重发 · 2  分钟级时间，悬停可看完整时间",
    )
    rb = target.bounding_box()
    xs = [rb["x"], ra["x"], rt["x"]]
    ys = [rb["y"], ra["y"], rt["y"]]
    xe = [rb["x"] + rb["width"], ra["x"] + ra["width"], rt["x"] + rt["width"]]
    ye = [rb["y"] + rb["height"], ra["y"] + ra["height"], rt["y"] + rt["height"]]
    left, top = max(0, min(xs) - 16), max(0, min(ys) - 16)
    shot(
        page,
        "12-msg-actions",
        region=(left, top, max(xe) + 16 - left, max(ye) + 16 - top),
    )

    # 13 工具参数按字段分区
    first_tool = page.locator("#messages .tool-call").first
    if not first_tool.get_attribute("open"):
        first_tool.locator("summary").click()
    page.wait_for_timeout(500)
    first_tool.evaluate("el => el.scrollIntoView({block:'center'})")
    page.wait_for_timeout(400)
    r_tool = box(page, "#messages .tool-call", 0)
    sections = page.locator("#messages .tool-call").first.locator(".tool-call-section")
    s0 = sections.nth(0).bounding_box()
    s1 = sections.nth(1).bounding_box()
    annotate(
        page,
        [
            dict(r_tool, label="1"),
            dict({"x": s0["x"], "y": s0["y"], "w": s0["width"], "h": s0["height"]}, label="2", dx=s0["width"] - 26, dy=8),
            dict({"x": s1["x"], "y": s1["y"], "w": s1["width"], "h": s1["height"]}, label="3", dx=s1["width"] - 26, dy=8),
        ],
        "1  展开工具调用 · 2  Target 字段单独成块 · 3  Payload 等长文本各自成块",
    )
    shot(page, "13-tool-sections")

    # 14 工具调用按文本边界折叠成工具组
    open_session(page, "构建失败排查与修复")
    group = page.locator("#messages .tool-group").first
    if not group.get_attribute("open"):
        group.locator(".tool-group-summary").click()
    page.wait_for_timeout(500)
    group.evaluate("el => el.scrollIntoView({block:'center'})")
    page.wait_for_timeout(400)
    r_group = box(page, "#messages .tool-group-summary", 0)
    r_inner0 = box(page, "#messages .tool-group-inner .tool-call", 0)
    r_inner1 = box(page, "#messages .tool-group-inner .tool-call", 1)
    annotate(
        page,
        [dict(r_group, label="1"), dict(r_inner0, label="2"), dict(r_inner1, label="3")],
        "1  同一段正文后的工具调用折成工具组 · 2/3  展开后逐个查看，正文仍然是分组边界",
    )
    shot(page, "14-tool-group")

    # 15 一键收起已完成工具（前 / 后对比）
    open_session(page, "构建失败排查与修复")
    msg = page.locator("#messages .msg.assistant").first
    groups = msg.locator(".tool-group")
    for i in range(groups.count()):
        g = groups.nth(i)
        if g.get_attribute("open") is None:
            g.locator(".tool-group-summary").click()
    page.wait_for_timeout(500)
    msg.evaluate("el => el.scrollIntoView({block:'start'})")
    page.wait_for_timeout(300)
    msg.hover()
    page.wait_for_timeout(300)
    fold_btn = msg.locator(".msg-tool-fold-btn")
    fb = fold_btn.bounding_box()
    annotate(
        page,
        [dict({"x": fb["x"], "y": fb["y"], "w": fb["width"], "h": fb["height"]}, label="1")],
        "1  回复操作条的收起按钮：已完成工具全部折回工具组，运行中的保持外露",
    )
    before_path = os.path.join(OUT, "_15-before.png")
    capture(page, before_path, footer=False, region=(350, 80, 720, 560))
    page.wait_for_timeout(200)
    fold_btn.click()
    page.wait_for_timeout(700)
    msg.evaluate("el => el.scrollIntoView({block:'start'})")
    page.wait_for_timeout(300)
    msg.hover()
    page.wait_for_timeout(300)
    r_group = box(page, "#messages .msg.assistant .tool-group-summary", 0)
    annotate(
        page,
        [dict(r_group, label="1")],
        "1：4 个已完成的工具调用收成两个「展开 N 个工具调用」",
    )
    after_path = os.path.join(OUT, "_15-after.png")
    capture(page, after_path, footer=False, region=(350, 80, 720, 560))
    compose_vertical(
        before_path,
        after_path,
        os.path.join(OUT, "15-tool-fold.png"),
        ("点击前：两段工具各自展开，按钮在回复操作条（1）", "点击后：4 个已完成工具收成两个工具组（1）"),
    )

    # 16 代码块自动换行
    open_session(page, "前端表格组件拆分")
    wrapper = page.locator("#messages .code-block-wrapper").last
    wrapper.evaluate("el => el.scrollIntoView({block:'center'})")
    page.wait_for_timeout(400)
    wrap_btn = wrapper.locator(".code-wrap-btn")
    print("wrap button:", wrap_btn.inner_text())
    r_wrap = wrap_btn.bounding_box()
    r_code = wrapper.locator("pre").bounding_box()
    annotate(
        page,
        [
            dict({"x": r_wrap["x"], "y": r_wrap["y"], "w": r_wrap["width"], "h": r_wrap["height"]}, label="1"),
            dict({"x": r_code["x"], "y": r_code["y"], "w": r_code["width"], "h": r_code["height"]}, label="2"),
        ],
        "1  Wrap 开关默认开启，可随时切回横向滚动 · 2  超长单行按窗口宽度自动折行",
    )
    shot(page, "16-code-wrap")

    # 17 右侧提问导航条悬停提示
    open_session(page, "任务队列重构方案讨论（长会话）")
    page.wait_for_timeout(800)
    ticks = page.locator(".msg-nav-tick")
    print("nav ticks:", ticks.count())
    tick = ticks.nth(8)
    tick.hover(force=True)
    page.wait_for_timeout(500)
    tip = page.locator("#msg-nav-tip")
    print("nav tip visible:", tip.is_visible(), tip.inner_text() if tip.is_visible() else "")
    r_tick = tick.bounding_box()
    r_nav = box(page, "#msg-nav")
    r_tip = tip.bounding_box()
    annotate(
        page,
        [
            dict({"x": r_tick["x"] - 4, "y": r_tick["y"] - 3, "w": r_tick["width"] + 8, "h": r_tick["height"] + 6}, label="1", dx=r_tick["width"] / 2 - 7, dy=-34),
            dict(r_tip, label="2", dx=8, dy=-30),
        ],
        "1  右侧每条刻度对应一轮提问 · 2  悬停预览提问原文，点击跳回那一轮",
    )
    shot(page, "17-nav-tip")

    # 18 会话内搜索与三个开关
    page.keyboard.press("Control+f")
    page.wait_for_timeout(500)
    page.fill("#msg-search-input", "队列")
    page.wait_for_timeout(900)
    page.click("#msg-search-include-tools")
    page.wait_for_timeout(600)
    r_search = box(page, "#msg-search")
    r_count = box(page, "#msg-search-count")
    r_tools = box(page, "#msg-search-include-tools")
    r_case = box(page, "#msg-search-case-sensitive")
    r_word = box(page, "#msg-search-whole-word")
    annotate(
        page,
        [
            dict(r_search, label="1"),
            dict(r_count, label="2", dx=r_count["w"] / 2 - 11, dy=r_count["h"] + 4),
            dict(r_tools, label="3", dx=-11, dy=r_tools["h"] + 4),
            dict(r_case, label="4", dx=-11, dy=r_case["h"] + 4),
            dict(r_word, label="5", dx=-11, dy=r_word["h"] + 4),
        ],
        "1  Ctrl+F 会话内搜索 · 2  命中数 · 3  含工具 · 4  区分大小写 · 5  全词匹配",
    )
    shot(page, "18-msg-search")
    page.click("#msg-search-close")
    page.wait_for_timeout(300)

    # 19 后台任务提示与唤醒
    open_session(page, "数据库迁移脚本评审")
    note = page.locator("#messages .msg-bg-note").last
    note.evaluate("el => el.scrollIntoView({block:'center'})")
    page.wait_for_timeout(400)
    r_note = note.bounding_box()
    r_wake = note.locator(".msg-bg-note-btn").bounding_box()
    annotate(
        page,
        [
            dict({"x": r_note["x"], "y": r_note["y"], "w": r_note["width"], "h": r_note["height"]}, label="1"),
            dict({"x": r_wake["x"], "y": r_wake["y"], "w": r_wake["width"], "h": r_wake["height"]}, label="2"),
        ],
        "1  后台任务未结束时提示本轮不会自动继续 · 2  点「唤醒」让 agent 接着处理",
    )
    shot(page, "19-bg-note")

    # 20 本轮缓存命中率与输出速度
    open_session(page, "支付回调重试策略梳理")
    stats = page.locator("#turn-stats")
    stats.evaluate("el => el.scrollIntoView({block:'center'})")
    page.wait_for_timeout(500)
    r_stats = stats.bounding_box()
    annotate(
        page,
        [dict({"x": r_stats["x"], "y": r_stats["y"], "w": r_stats["width"], "h": r_stats["height"]}, label="1", dx=r_stats["width"] - 26, dy=8)],
        "1  本轮结束后显示缓存命中率与输出速度；尚未产生本轮数据时显示 --",
        footer_bottom=110,
    )
    shot(page, "20-turn-stats", region=(286, 858, 800, 42))

    # 21 长会话到最前 / 到最后
    open_session(page, "任务队列重构方案讨论（长会话）")
    page.evaluate(
        """() => {
            const m = document.getElementById('messages');
            m.scrollTop = Math.floor(m.scrollHeight * 0.45);
            m.dispatchEvent(new Event('scroll'));
        }"""
    )
    page.wait_for_timeout(1200)
    jump = page.locator("#scroll-jump")
    print("jump visible:", jump.is_visible())
    r_jump = box(page, "#scroll-jump")
    r_top = box(page, "#scroll-jump-top")
    r_bottom = box(page, "#scroll-jump-bottom")
    annotate(
        page,
        [
            dict(r_jump, label="1", dx=r_jump["w"] / 2 - 11, dy=-30),
            dict(r_top, label="2", dx=-30, dy=-4),
            dict(r_bottom, label="3", dx=-30, dy=-4),
        ],
        "1  长会话右侧跳转圆钮 · 2  到最前 · 3  到最后",
    )
    shot(
        page,
        "21-scroll-jump",
        region=(
            max(0, r_jump["x"] - 110),
            max(0, r_jump["y"] - 48),
            r_jump["w"] + 130,
            r_jump["h"] + 72,
        ),
    )

    browser.close()
