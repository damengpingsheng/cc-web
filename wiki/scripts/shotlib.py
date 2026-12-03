import io
import os

from PIL import Image, ImageDraw, ImageFont

FONT = "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc"

_READ = """() => {
    const root = document.getElementById('shot-anno');
    if (!root) return {boxes: [], footer: null};
    const kids = Array.from(root.children);
    const boxes = [];
    let footer = null;
    let footerY = null;
    for (const el of kids) {
        const s = el.style;
        if (s.borderRadius === '50%') continue;
        if (s.left === '0px' && s.right === '0px') {
            footer = el.textContent;
            footerY = el.getBoundingClientRect().y;
            continue;
        }
        const r = el.getBoundingClientRect();
        boxes.push({x: r.x, y: r.y, w: r.width, h: r.height});
    }
    return {boxes, footer, footerY};
}"""


def _measure(draw, text, font):
    if hasattr(draw, "textlength"):
        return draw.textlength(text, font=font)
    return draw.textsize(text, font=font)[0]


def _wrap(draw, text, font, max_w):
    lines, line = [], ""
    for ch in text:
        if _measure(draw, line + ch, font) <= max_w:
            line += ch
        else:
            lines.append(line)
            line = ch
    if line:
        lines.append(line)
    return lines


def capture(page, path, pad=30, dsf=2, footer=True, region=None):
    info = page.evaluate(_READ)
    png = page.screenshot()
    img = Image.open(io.BytesIO(png)).convert("RGB")
    boxes = info.get("boxes") or []
    footer_y = info.get("footerY")
    limit = img.height
    if footer_y is not None:
        limit = max(0, int(footer_y * dsf) - 4)
    if region:
        x, y, w, h = region
        left, top = max(0, int(x * dsf)), max(0, int(y * dsf))
        right = min(img.width, int((x + w) * dsf))
        bottom = int((y + h) * dsf)
        if limit > top:
            bottom = min(limit, bottom)
        img = img.crop((left, top, right, bottom))
    elif boxes:
        x0 = min(b["x"] for b in boxes)
        y0 = min(b["y"] for b in boxes)
        x1 = max(b["x"] + b["w"] for b in boxes)
        y1 = max(b["y"] + b["h"] for b in boxes)
        left = max(0, int((x0 - pad) * dsf))
        top = max(0, int((y0 - pad) * dsf))
        right = min(img.width, int((x1 + pad) * dsf))
        bottom = int((y1 + pad) * dsf)
        if limit > top:
            bottom = min(limit, bottom)
        img = img.crop((left, top, right, bottom))

    footer = info.get("footer") if footer else None
    if footer:
        font = ImageFont.truetype(FONT, 24, index=0)
        probe = ImageDraw.Draw(img)
        lines = _wrap(probe, footer, font, img.width - 48)
        line_h = 34
        bar_h = line_h * len(lines) + 20
        canvas = Image.new("RGB", (img.width, img.height + bar_h), "#fffdf8")
        canvas.paste(img, (0, 0))
        draw = ImageDraw.Draw(canvas)
        draw.rectangle([0, img.height, canvas.width, img.height + 2], fill="#e6d9c6")
        y = img.height + 10
        for line in lines:
            draw.text((24, y), line, font=font, fill="#3d2f24")
            y += line_h
        img = canvas

    img.save(path)
    print("saved", os.path.basename(path))
