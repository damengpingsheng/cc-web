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


def box(page, selector, nth=0):
    return rect(page.locator(selector).nth(nth))


def parent_rect(loc):
    return rect(loc.locator("xpath=.."))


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

    # 22 模型选择
    model_state = page.locator("#chat-model-state")
    r_state = rect(model_state)
    page.click("#chat-model-state")
    page.wait_for_timeout(500)
    picker = page.locator("#option-picker")
    r_picker = rect(picker)
    r_first = box(page, "#option-picker .option-picker-item", 0)
    r_second = box(page, "#option-picker .option-picker-item", 1)
    annotate(
        page,
        [
            dict(r_state, label="1"),
            dict(r_picker, label="2", dx=r_picker["w"] - 26, dy=8),
            dict(r_first, label="3", dx=-11, dy=-24),
            dict(r_second, label="4", dx=-11, dy=-24),
        ],
        "1  输入框左侧常驻显示模型与思考强度 · 2  点开先选模型 · 3/4  对应 opus/sonnet 槽位",
    )
    shot(page, "22-model-picker")

    # 23 思考强度二级选择
    page.locator("#option-picker .option-picker-item").first.click()
    page.wait_for_timeout(600)
    picker = page.locator("#option-picker")
    r_picker = rect(picker)
    r_high = box(page, "#option-picker .option-picker-item", 3)
    annotate(
        page,
        [dict(r_picker, label="1", dx=-11, dy=22), dict(r_high, label="2", dx=-11, dy=-24)],
        "1  选定模型后进入思考强度 · 2  当前 high，选中项带勾；另有 low / medium / xhigh / max",
    )
    shot(page, "23-effort-picker")
    page.keyboard.press("Escape")
    page.wait_for_timeout(300)

    # 24 会话级四路由
    r_gw = box(page, "#chat-gateway")
    page.click("#chat-gateway")
    page.wait_for_timeout(400)
    r_menu = box(page, "#chat-gateway-menu")
    r_cur = box(page, "#chat-gateway-menu .chat-agent-option.active")
    annotate(
        page,
        [
            dict(r_gw, label="1"),
            dict(r_menu, label="2", dx=r_menu["w"] - 26, dy=r_menu["h"] + 2),
            dict(r_cur, label="3", dx=-30, dy=-4),
        ],
        "1  会话头部路由徽标 · 2  代理/直连 × apirouter/llmproxy 四路由 · 3  当前生效项",
    )
    shot(page, "24-gateway-menu")
    page.keyboard.press("Escape")
    page.wait_for_timeout(300)

    # 25 新建 Claude 会话默认路由
    page.click("#new-chat-btn")
    page.wait_for_timeout(600)
    r_modal = box(page, "#new-session-overlay .modal-panel")
    r_ns_gw = box(page, "#ns-gateway-select")
    annotate(
        page,
        [dict(r_modal, label="1"), dict(r_ns_gw, label="2")],
        "1  新建 Claude 会话 · 2  Claude 默认「直连 llmproxy」，可在创建前改",
    )
    shot(page, "25-new-session-claude")
    page.click("#ns-close-btn")
    page.wait_for_timeout(400)

    # 26 新建 Codex 会话默认路由
    page.click("#chat-agent-btn")
    page.wait_for_timeout(300)
    page.click("#chat-agent-menu [data-agent='codex']")
    page.wait_for_timeout(1200)
    page.click("#new-chat-btn")
    page.wait_for_timeout(700)
    print("codex modal title:", page.locator("#new-session-overlay .modal-title").inner_text())
    print("codex gateway:", page.locator("#ns-gateway-select").input_value())
    r_modal = box(page, "#new-session-overlay .modal-panel")
    r_ns_gw = box(page, "#ns-gateway-select")
    annotate(
        page,
        [dict(r_modal, label="1"), dict(r_ns_gw, label="2")],
        "1  新建 Codex 会话 · 2  Codex 默认「代理走 llmproxy」，按 agent 取不同默认值",
    )
    shot(page, "26-new-session-codex")
    page.click("#ns-close-btn")
    page.wait_for_timeout(400)
    page.click("#chat-agent-btn")
    page.wait_for_timeout(300)
    page.click("#chat-agent-menu [data-agent='claude']")
    page.wait_for_timeout(1200)

    # 27 发送快捷键设置
    page.click("#settings-btn")
    page.wait_for_timeout(900)
    page.click("[data-open-theme-page]")
    page.wait_for_timeout(700)
    r_shortcut = parent_rect(page.locator("#send-shortcut-select"))
    annotate(
        page,
        [dict(r_shortcut, label="1", dx=r_shortcut["w"] - 26, dy=8)],
        "1  设置 → 外观与输入 → 确认快捷键：Enter 或 Cmd/Ctrl+Enter 发送",
    )
    shot(page, "27-send-shortcut")
    page.click(".settings-subpage-panel .settings-back")
    page.wait_for_timeout(400)

    # 32 自建网关模板（先做，避免通知面板状态干扰）
    page.select_option("#claude-tpl-select", "__new__")
    page.wait_for_timeout(700)
    page.set_viewport_size({"width": 1080, "height": 1050})
    page.wait_for_timeout(600)
    r_modal = box(page, ".settings-panel", 1)
    r_key = parent_rect(page.locator("#tpl-ed-apikey"))
    r_base = parent_rect(page.locator("#tpl-ed-apibase"))
    annotate(
        page,
        [
            dict(r_modal, label="1"),
            dict(r_key, label="2", dx=r_key["w"] - 26, dy=8),
            dict(r_base, label="3", dx=r_base["w"] - 26, dy=8),
        ],
        "1  Claude API 模板编辑器 · 2  API Key · 3  API Base URL 可填自建网关或第三方中转",
    )
    shot(page, "32-custom-gateway")
    page.click("#tpl-modal-close")
    page.wait_for_timeout(400)
    page.set_viewport_size({"width": 1080, "height": 900})
    page.wait_for_timeout(600)

    # 28 每轮结束后自动整理标题
    page.click("[data-open-notify-page]")
    page.wait_for_timeout(1100)
    r_auto = parent_rect(page.locator("#notify-auto-title"))
    r_note = box(page, ".settings-subpage-panel .settings-inline-note")
    annotate(
        page,
        [
            dict(r_auto, label="1", dx=r_auto["w"] - 26, dy=8),
            dict(r_note, label="2", dx=-24, dy=-4),
        ],
        "1  每轮结束后自动整理标题，后台生成不阻塞本轮 · 2  只改首问派生或此前自动生成的标题",
    )
    shot(page, "28-auto-title")

    # 29 钉钉机器人
    page.select_option("#notify-provider", "dingtalk")
    page.wait_for_timeout(600)
    r_provider = parent_rect(page.locator("#notify-provider"))
    r_wh = parent_rect(page.locator("#notify-dingtalk-webhook"))
    r_at = parent_rect(page.locator("#notify-dingtalk-atall"))
    annotate(
        page,
        [
            dict(r_provider, label="1", dx=r_provider["w"] - 26, dy=8),
            dict(r_wh, label="2", dx=r_wh["w"] - 26, dy=8),
            dict(r_at, label="3", dx=r_at["w"] - 26, dy=8),
        ],
        "1  通知方式选钉钉机器人 · 2  填机器人 Webhook · 3  可选发送时 @所有人",
    )
    shot(page, "29-dingtalk")
    page.click(".settings-subpage-panel .settings-back")
    page.wait_for_timeout(400)
    page.click(".settings-panel .settings-close")
    page.wait_for_timeout(500)

    # 30 llmproxy 用量胶囊
    page.hover("#llmproxy-usage")
    page.wait_for_timeout(900)
    r_meter = box(page, "#llmproxy-usage .llmproxy-usage-meter")
    r_sum = box(page, "#llmproxy-usage-details .llmproxy-usage-summary")
    r_g0 = box(page, "#llmproxy-usage-details .llmproxy-usage-group", 0)
    r_g1 = box(page, "#llmproxy-usage-details .llmproxy-usage-group", 1)
    r_g2 = box(page, "#llmproxy-usage-details .llmproxy-usage-group", 2)
    annotate(
        page,
        [
            dict(r_meter, label="1"),
            dict(r_sum, label="2", dx=r_sum["w"] - 26, dy=8),
            dict(r_g0, label="3", dx=r_g0["w"] - 26, dy=8),
            dict(r_g1, label="4", dx=r_g1["w"] - 26, dy=8),
            dict(r_g2, label="5", dx=r_g2["w"] - 26, dy=8),
        ],
        "1  本月额度胶囊 · 2  已用/总额与剩余 · 3/4/5  今日、本月、历史按模型拆分",
    )
    shot(page, "30-usage-llmproxy")

    # 31 APIRouter 用量
    page.hover("#apirouter-usage")
    page.wait_for_timeout(900)
    r_meter = box(page, "#apirouter-usage .llmproxy-usage-meter")
    r_sum = box(page, "#apirouter-usage-details .llmproxy-usage-summary")
    r_g0 = box(page, "#apirouter-usage-details .llmproxy-usage-group", 0)
    r_g1 = box(page, "#apirouter-usage-details .llmproxy-usage-group", 1)
    r_g2 = box(page, "#apirouter-usage-details .llmproxy-usage-group", 2)
    annotate(
        page,
        [
            dict(r_meter, label="1"),
            dict(r_sum, label="2", dx=r_sum["w"] - 26, dy=8),
            dict(r_g0, label="3", dx=r_g0["w"] - 26, dy=8),
            dict(r_g1, label="4", dx=r_g1["w"] - 26, dy=8),
            dict(r_g2, label="5", dx=r_g2["w"] - 26, dy=8),
        ],
        "1  APIRouter 用量胶囊 · 2  当前订阅已用/总额与剩余 · 3/4/5  订阅计划、钱包余额、当前 key 累计",
    )
    shot(page, "31-usage-apirouter")

    browser.close()
