"""把成对的同类截图拼成一张竖排对比图，减少 wiki 附件数量。"""

import os

from PIL import Image, ImageDraw, ImageFont

HERE = os.path.dirname(os.path.abspath(__file__))
SHOTS = os.environ.get("CC_WEB_SHOTS_DIR", os.path.join(HERE, "..", "shots"))
FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"

PAIRS = [
    (["22-model-picker.png", "23-effort-picker.png"], "22-23-model-effort.png",
     ["点开先选模型", "选定模型后进入思考强度"]),
    (["25-new-session-claude.png", "26-new-session-codex.png"], "25-26-new-session-routes.png",
     ["新建 Claude 会话：默认直连 llmproxy", "新建 Codex 会话：默认代理走 llmproxy"]),
    (["30-usage-llmproxy.png", "31-usage-apirouter.png"], "30-31-usage-panels.png",
     ["llmproxy：额度胶囊与按模型拆分", "APIRouter：订阅、钱包与 key 累计用量"]),
]


def compose(files, out, captions):
    imgs = [Image.open(os.path.join(SHOTS, f)).convert("RGB") for f in files]
    width = max(i.width for i in imgs)
    font = ImageFont.truetype(FONT, 26, index=0)
    bar = 46
    height = sum(i.height + bar for i in imgs)
    canvas = Image.new("RGB", (width, height), "#fffdf8")
    draw = ImageDraw.Draw(canvas)
    y = 0
    for img, text in zip(imgs, captions):
        draw.rectangle([0, y, width, y + bar], fill="#f3e7d3")
        draw.text((20, y + 10), text, font=font, fill="#3d2f24")
        y += bar
        canvas.paste(img, (0, y))
        y += img.height
    canvas.save(os.path.join(SHOTS, out))
    print("composed", out)


for files, out, captions in PAIRS:
    compose(files, out, captions)
