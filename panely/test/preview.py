"""Draws an approximate picture of the openHASP pages from a jsonl dump.

Usage: python3 preview.py <dump.jsonl> <out.png> <roboto.ttf> <mdi.ttf>
Only for checking the layout; the real panel renders with LVGL.
"""
import json
import sys
from PIL import Image, ImageDraw, ImageFont

SRC, OUT, ROBOTO, MDI = sys.argv[1:5]

fonts = {}


def font(kind, size):
    key = (kind, size)
    if key not in fonts:
        if kind == 'mdi':
            fonts[key] = ImageFont.truetype(MDI, size)
        else:
            f = ImageFont.truetype(ROBOTO, size)
            try:
                f.set_variation_by_axes([75, 400])  # condensed, regular
            except Exception:
                pass
            fonts[key] = f
    return fonts[key]


def mdi_char(ch):
    cp = ord(ch)
    if 0xE000 <= cp < 0xF000:
        return chr(0xF0000 + (cp - 0xE000))
    return chr(0xF1000 + (cp - 0xF000))


def color(c, default='#FFFFFF'):
    return c if isinstance(c, str) and c.startswith('#') else default


def segments(text):
    out = []
    for ch in text:
        icon = 0xE000 <= ord(ch) <= 0xF8FF
        if out and out[-1][0] == icon:
            out[-1][1] += ch
        else:
            out.append([icon, ch])
    return out


def text_width(text, size):
    w = 0
    for icon, s in segments(text):
        if icon:
            w += font('mdi', size).getlength(''.join(mdi_char(c) for c in s))
        else:
            w += font('txt', size).getlength(s)
    return w


def draw_line(d, x, y, text, size, fill):
    for icon, s in segments(text):
        if icon:
            s2 = ''.join(mdi_char(c) for c in s)
            f = font('mdi', size)
            d.text((x, y - size * 0.1), s2, font=f, fill=fill)
            x += f.getlength(s2)
        else:
            f = font('txt', size)
            d.text((x, y), s, font=f, fill=fill)
            x += f.getlength(s)


def wrap(text, size, width):
    lines = []
    for para in text.split('\n'):
        words = para.split(' ')
        cur = ''
        for w in words:
            t = (cur + ' ' + w).strip()
            if text_width(t, size) <= width or not cur:
                cur = t
            else:
                lines.append(cur)
                cur = w
        lines.append(cur)
    return lines


def dots(text, size, width):
    if text_width(text, size) <= width:
        return text
    while text and text_width(text + '...', size) > width:
        text = text[:-1]
    return text + '...'


def draw_text_box(d, o, x, y, w, h, centered_v=False, default_align='left'):
    text = o.get('text', '')
    if not text:
        return
    size = int(o.get('text_font', 16))
    fill = color(o.get('text_color'))
    mode = o.get('mode', 'crop')
    align = o.get('align', default_align)
    if mode == 'break':
        lines = wrap(text, size, w - 8)
    elif mode == 'dots':
        # like LVGL: wrap, keep the lines that fit the box, dots at the end of the last one
        line_h = {12: 18, 16: 23, 24: 32, 32: 43}.get(size, int(size * 1.35))
        fit = max(1, int(h // line_h)) if h else 1
        lines = wrap(text, size, w)
        if len(lines) > fit:
            lines = lines[:fit - 1] + [dots(' '.join(lines[fit - 1:]), size, w)]
    else:
        lines = text.split('\n')
    lh = int(size * 1.18)
    total = lh * len(lines)
    ty = y + (h - total) / 2 if centered_v else y
    for line in lines:
        lw = text_width(line, size)
        if align == 'center':
            tx = x + (w - lw) / 2
        elif align == 'right':
            tx = x + w - lw
        else:
            tx = x
        draw_line(d, tx, ty, line, size, fill)
        ty += lh


def rrect(d, x, y, w, h, r, fill):
    r = max(0, min(int(r), int(min(w, h) / 2)))
    d.rounded_rectangle([x, y, x + w - 1, y + h - 1], radius=r, fill=fill)


def main():
    objs = {}
    order = []
    pages = {}
    for line in open(SRC, encoding='utf8'):
        line = line.strip()
        if not line:
            continue
        o = json.loads(line)
        key = (o['page'], o['id'])
        if o['id'] == 0 and 'obj' not in o:
            pages.setdefault(o['page'], {}).update(o)
            continue
        if 'obj' in o:
            objs[key] = dict(o)
            order.append(key)
        elif key in objs:
            objs[key].update(o)

    def absolute(o):
        x, y = o.get('x', 0), o.get('y', 0)
        if o.get('parentid'):
            p = objs[(o['page'], o['parentid'])]
            px, py = absolute(p)
            return x + px, y + py
        return x, y

    shown = sorted({k[0] for k in order if k[0] > 0})
    ncol = min(3, len(shown))
    nrow = (len(shown) + ncol - 1) // ncol
    img = Image.new('RGB', (ncol * 500 - 20, nrow * 520), '#05070A')
    for n, page in enumerate(shown):
        col, row = n % ncol, n // ncol
        canvas = Image.new('RGB', (480, 480), color(pages.get(page, {}).get('bg_color'), '#000000'))
        d = ImageDraw.Draw(canvas)
        for key in [k for k in order if k[0] == page] + [k for k in order if k[0] == 0]:
            o = objs[key]
            if o.get('hidden') or o['obj'] == 'msgbox':
                continue
            x, y = absolute(o)
            w, h = o.get('w', 0), o.get('h', 0)
            t = o['obj']
            if t in ('obj', 'btn'):
                if o.get('bg_opa', 255) != 0:
                    rrect(d, x, y, w, h, o.get('radius', 0), color(o.get('bg_color'), '#2A2F36'))
                bw = o.get('border_width', 0)
                if bw:
                    side = o.get('border_side', 15)
                    bc = color(o.get('border_color'), '#444444')
                    if side & 1:
                        d.rectangle([x, y + h - bw, x + w - 1, y + h - 1], fill=bc)
                    if side & 2:
                        d.rectangle([x, y, x + w - 1, y + bw - 1], fill=bc)
                if t == 'btn':
                    draw_text_box(d, o, x, y, w, h, centered_v=True, default_align='center')
            elif t == 'label':
                draw_text_box(d, o, x, y, w, h)
            elif t == 'img':
                # a local LVGL .bin (true colour, RGB565 little endian) instead of the http address
                src = o.get('src') or ''
                try:
                    raw = open(src, 'rb').read()
                    v = int.from_bytes(raw[:4], 'little')
                    iw, ih = (v >> 10) & 2047, (v >> 21) & 2047
                    pic = Image.new('RGB', (iw, ih))
                    px = pic.load()
                    for i in range(iw * ih):
                        c = raw[4 + 2 * i] | (raw[5 + 2 * i] << 8)
                        px[i % iw, i // iw] = (((c >> 11) & 31) * 255 // 31, ((c >> 5) & 63) * 255 // 63, (c & 31) * 255 // 31)
                    canvas.paste(pic, (x, y))
                except OSError:
                    d.rectangle([x, y, x + 40, y + 40], outline='#FF00FF')
            elif t in ('bar', 'slider'):
                r = o.get('radius', h // 2)
                rrect(d, x, y, w, h, r, color(o.get('bg_color'), '#333333'))
                lo, hi = o.get('min', 0), o.get('max', 100)
                frac = (o.get('val', 0) - lo) / max(1, hi - lo)
                iw = max(h, int(w * frac))
                rrect(d, x, y, iw, h, r, color(o.get('bg_color10'), '#3D8BFD'))
                if t == 'slider':
                    cx = x + iw - h / 2
                    kr = h / 2 + 4
                    d.ellipse([cx - kr, y + h / 2 - kr, cx + kr, y + h / 2 + kr], fill=color(o.get('bg_color20'), '#FFFFFF'))
        img.paste(canvas, (col * 500, row * 520 + 30))
        ImageDraw.Draw(img).text((col * 500 + 4, row * 520 + 6), f'stránka {page}', font=font('txt', 18), fill='#8B96A5')
    img.save(OUT)


main()
