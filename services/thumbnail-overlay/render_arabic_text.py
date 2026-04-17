#!/usr/bin/env python3
"""Full-frame RGBA overlay: left panel + two-tier Arabic headline + brand badge."""
# noqa: INP001
#
# Layout.BASIC + reshaper + bidi: correct joining for variable Cairo TTF.

import json
import sys
from pathlib import Path

import arabic_reshaper
from bidi.algorithm import get_display
from PIL import Image, ImageChops, ImageDraw, ImageFont, ImageFilter


def make_reshaper(font_path: str) -> arabic_reshaper.ArabicReshaper:
    try:
        return arabic_reshaper.ArabicReshaper(
            arabic_reshaper.config_for_true_type_font(
                font_path,
                arabic_reshaper.ENABLE_ALL_LIGATURES,
            )
        )
    except Exception:
        return arabic_reshaper.ArabicReshaper()


def shape_line(s: str, reshaper: arabic_reshaper.ArabicReshaper) -> str:
    if not s or not s.strip():
        return ""
    return get_display(reshaper.reshape(s.strip()))


def smoothstep(t: float) -> float:
    t = max(0.0, min(1.0, t))
    return t * t * (3.0 - 2.0 * t)


def draw_left_panel(draw: ImageDraw.ImageDraw, w: int, h: int, frac: float) -> None:
    """Dark left column for CTR text: strong near-black on the far left, fading to transparent.

    Keeps the right side (subject) free of overlay so the face stays clean.
    """
    pw = max(2, int(w * frac))
    for x in range(pw):
        t = smoothstep(x / max(pw - 1, 1))
        # Opacity: heavy at left edge, gone at panel edge (t=1 -> alpha 0)
        a = int(255 * (0.92 * (1.0 - t) ** 1.25))
        # Slight lift at extreme left for extra readability
        if t < 0.12:
            a = min(255, a + int(35 * (1.0 - t / 0.12)))
        # Near-black; tiny cool shift reads well under white/yellow type
        r = int(6 + 18 * t)
        g = int(6 + 16 * t)
        b = int(12 + 22 * t)
        draw.line([(x, 0), (x, h)], fill=(r, g, b, a))


def build_tracked_line_layer(
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, ...],
    stroke_w: int,
    stroke_fill: tuple[int, ...],
    shadow_layers: list[dict],
    track: float,
    layout_pad_stroke: int | None = None,
) -> Image.Image:
    """Rasterize one headline line (shadow + stroke + fill); same geometry as on-canvas draw."""
    # Extra pad keeps stroke/shadow inside the layer so nothing clips at paste (x, y).
    pad = (layout_pad_stroke if layout_pad_stroke is not None else stroke_w) + 96
    probe = ImageDraw.Draw(Image.new("RGBA", (4, 4)))
    b0 = probe.textbbox((0, 0), text, font=font, stroke_width=stroke_w)
    iw = int(b0[2] - b0[0]) + pad * 2
    ih = int(b0[3] - b0[1]) + pad * 2
    layer = Image.new("RGBA", (max(4, iw), max(4, ih)), (0, 0, 0, 0))
    ld = ImageDraw.Draw(layer)
    ox = float(pad - b0[0])
    oy = float(pad - b0[1])
    for layer_spec in shadow_layers:
        dx = int(layer_spec.get("dx", 4))
        dy = int(layer_spec.get("dy", 5))
        rgba = tuple(layer_spec.get("rgba", [0, 0, 0, 100]))
        ld.text(
            (ox + dx, oy + dy),
            text,
            font=font,
            fill=rgba,
            stroke_width=0,
        )
    ld.text(
        (ox, oy),
        text,
        font=font,
        fill=fill,
        stroke_width=stroke_w,
        stroke_fill=stroke_fill,
    )
    bb = layer.getbbox()
    if not bb:
        return Image.new("RGBA", (1, 1), (0, 0, 0, 0))
    layer = layer.crop(bb)
    if track > 1.001:
        nw = max(1, int(round(layer.width * track)))
        layer = layer.resize((nw, layer.height), Image.Resampling.LANCZOS)
    return layer


def draw_line_tracked(
    dest: Image.Image,
    x: float,
    y: float,
    text: str,
    font: ImageFont.FreeTypeFont,
    fill: tuple[int, ...],
    stroke_w: int,
    stroke_fill: tuple[int, ...],
    shadow_layers: list[dict],
    track: float,
    layout_pad_stroke: int | None = None,
) -> tuple[float, float, float, float]:
    """Draw one line; layout_pad_stroke unifies canvas padding so multi-line blocks share one left edge."""
    layer = build_tracked_line_layer(
        text,
        font,
        fill,
        stroke_w,
        stroke_fill,
        shadow_layers,
        track,
        layout_pad_stroke,
    )
    dest.alpha_composite(layer, (int(round(x)), int(round(y))))
    return (
        float(x),
        float(y),
        float(x + layer.width),
        float(y + layer.height),
    )


def draw_badge_gradient(
    img: Image.Image,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    radius: int,
    top: tuple[int, int, int, int],
    bot: tuple[int, int, int, int],
) -> None:
    """Vertical dark gradient inside rounded rect (YouTube-style tag)."""
    sw = x1 - x0
    sh = y1 - y0
    tmp = Image.new("RGBA", (sw, sh), (0, 0, 0, 0))
    td = ImageDraw.Draw(tmp)
    for yy in range(sh):
        t = yy / max(sh - 1, 1)
        r = int(top[0] * (1 - t) + bot[0] * t)
        g = int(top[1] * (1 - t) + bot[1] * t)
        b = int(top[2] * (1 - t) + bot[2] * t)
        a = int(top[3] * (1 - t) + bot[3] * t)
        td.line([(0, yy), (sw, yy)], fill=(r, g, b, a))
    mask = Image.new("L", (sw, sh), 0)
    md = ImageDraw.Draw(mask)
    rr = min(radius, sw // 2, sh // 2)
    md.rounded_rectangle([0, 0, sw, sh], radius=rr, fill=255)
    alpha = tmp.split()[3]
    alpha = ImageChops.multiply(alpha, mask)
    tmp.putalpha(alpha)
    img.alpha_composite(tmp, (x0, y0))


def draw_badge_glow(
    img: Image.Image,
    x0: int,
    y0: int,
    x1: int,
    y1: int,
    radius: int,
    rgba: tuple[int, int, int, int],
    blur: int,
    pad: int,
) -> None:
    """Soft outer glow under the badge."""
    w, h = img.size
    glow = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    gd = ImageDraw.Draw(glow)
    rr = radius + 2
    gd.rounded_rectangle(
        [x0 - pad, y0 - pad, x1 + pad, y1 + pad],
        radius=rr,
        fill=rgba,
    )
    glow = glow.filter(ImageFilter.GaussianBlur(blur))
    img.alpha_composite(glow)


def stack_metrics_headline_ink(
    lines: list[str],
    fonts: list[ImageFont.FreeTypeFont],
    strokes: list[int],
    shadows_per_line: list[list[dict]],
    line_spacing: float,
    track: float,
    layout_pad_stroke: int,
) -> tuple[float, float, int, list[float]]:
    """Vertical stack using real layer pixels (stroke+shadow+track). One unified headline block."""
    y = 0.0
    block_w = 0
    bottoms: list[float] = []
    dummy_fill = (255, 255, 255, 255)
    dummy_stroke = (0, 0, 0, 255)
    for i, ln in enumerate(lines):
        layer = build_tracked_line_layer(
            ln,
            fonts[i],
            dummy_fill,
            strokes[i],
            dummy_stroke,
            shadows_per_line[i],
            track,
            layout_pad_stroke,
        )
        block_w = max(block_w, layer.width)
        bottoms.append(y + float(layer.height))
        if i < len(lines) - 1:
            y = bottoms[-1] + float(line_spacing)
    cluster_top = 0.0
    cluster_bottom = bottoms[-1] if bottoms else 0.0
    return cluster_top, cluster_bottom, block_w, bottoms


def pick_primary_font_size(
    font_path: str,
    lines: list[str],
    secondary_scale: float,
    primary_line_scale: float,
    line_spacing: float,
    stroke_pri: int,
    stroke_sec: int,
    shadow_primary: list[dict],
    shadow_secondary: list[dict],
    font_max: int,
    font_min: int,
    target_max_h: int,
    max_w_limit: int,
    track: float,
) -> tuple[int, list[ImageFont.FreeTypeFont], list[int]]:
    n = len(lines)
    shadows_per_line = (
        [shadow_secondary, shadow_primary] if n >= 2 else [shadow_primary]
    )
    fs_pri = font_max
    chosen = font_min
    chosen_fonts: list[ImageFont.FreeTypeFont] = []
    chosen_strokes: list[int] = []
    p_scale = max(0.55, min(1.15, float(primary_line_scale)))
    # Keep shrinking below font_min if needed so measured ink width never exceeds max_w_limit
    # (wide Arabic + stroke/shadow can exceed the budget at font_min; old fallback ignored width).
    fs_floor = 28
    while fs_pri >= fs_floor:
        fs_pri_line = max(fs_floor, int(round(fs_pri * p_scale)))
        fs_sec_line = max(fs_floor, int(round(fs_pri_line * secondary_scale)))
        if n >= 2:
            fonts = [
                ImageFont.truetype(
                    font_path, fs_sec_line, layout_engine=ImageFont.Layout.BASIC
                ),
                ImageFont.truetype(
                    font_path, fs_pri_line, layout_engine=ImageFont.Layout.BASIC
                ),
            ]
            strokes = [stroke_sec, stroke_pri]
        else:
            fonts = [
                ImageFont.truetype(
                    font_path, fs_pri_line, layout_engine=ImageFont.Layout.BASIC
                ),
            ]
            strokes = [stroke_pri]
        pad_unify = max(strokes)
        ct, cb, bw, _ = stack_metrics_headline_ink(
            lines,
            fonts,
            strokes,
            shadows_per_line,
            line_spacing,
            track,
            pad_unify,
        )
        th = int(cb - ct)
        if th <= target_max_h and int(bw) <= max_w_limit:
            chosen = fs_pri_line
            chosen_fonts = fonts
            chosen_strokes = strokes
            break
        fs_pri -= 2
    if not chosen_fonts:
        fs_try = font_min
        while fs_try >= fs_floor:
            fs_pri = fs_try
            fs_pri_line = max(fs_floor, int(round(fs_pri * p_scale)))
            fs_sec_line = max(fs_floor, int(round(fs_pri_line * secondary_scale)))
            if n >= 2:
                fonts = [
                    ImageFont.truetype(
                        font_path, fs_sec_line, layout_engine=ImageFont.Layout.BASIC
                    ),
                    ImageFont.truetype(
                        font_path, fs_pri_line, layout_engine=ImageFont.Layout.BASIC
                    ),
                ]
                strokes = [stroke_sec, stroke_pri]
            else:
                fonts = [
                    ImageFont.truetype(
                        font_path, fs_pri_line, layout_engine=ImageFont.Layout.BASIC
                    ),
                ]
                strokes = [stroke_pri]
            pad_unify = max(strokes)
            _, _, bw, _ = stack_metrics_headline_ink(
                lines,
                fonts,
                strokes,
                shadows_per_line,
                line_spacing,
                track,
                pad_unify,
            )
            if int(bw) <= max_w_limit:
                chosen_fonts = fonts
                chosen_strokes = strokes
                chosen = fs_pri_line
                break
            fs_try -= 2
        if not chosen_fonts:
            fs_pri_line = max(fs_floor, 34)
            fs_sec_line = max(fs_floor, int(round(fs_pri_line * secondary_scale)))
            if n >= 2:
                chosen_fonts = [
                    ImageFont.truetype(
                        font_path, fs_sec_line, layout_engine=ImageFont.Layout.BASIC
                    ),
                    ImageFont.truetype(
                        font_path, fs_pri_line, layout_engine=ImageFont.Layout.BASIC
                    ),
                ]
                chosen_strokes = [stroke_sec, stroke_pri]
            else:
                chosen_fonts = [
                    ImageFont.truetype(
                        font_path, fs_pri_line, layout_engine=ImageFont.Layout.BASIC
                    ),
                ]
                chosen_strokes = [stroke_pri]
    return chosen, chosen_fonts, chosen_strokes


def main() -> None:
    if len(sys.argv) != 3:
        print("usage: render_arabic_text.py <spec.json> <output.png>", file=sys.stderr)
        sys.exit(2)
    spec_path = Path(sys.argv[1])
    out_path = Path(sys.argv[2])
    spec = json.loads(spec_path.read_text(encoding="utf-8"))

    font_path = spec["font_path"]
    reshaper = make_reshaper(font_path)

    raw_lines = spec["lines"]
    lines = [shape_line(str(x), reshaper) for x in raw_lines if str(x).strip()]
    if not lines:
        lines = [
            shape_line("\u0644\u0627 \u062a\u062b\u0642!", reshaper),
            shape_line("\u0623\u0628\u062f\u0627\u064b!", reshaper),
        ]

    label_raw = str(spec.get("label") or "").strip()
    label = shape_line(label_raw, reshaper) if label_raw else ""

    w = int(spec["width"])
    h = int(spec["height"])
    line_spacing = float(spec.get("line_spacing") or 14)
    margin_x = int(spec.get("margin_x") or round(w * 0.072))
    stroke_pri = int(spec.get("stroke_width_primary") or spec.get("stroke_width") or 12)
    stroke_sec = int(spec.get("stroke_width_secondary") or 9)
    secondary_scale = float(spec.get("secondary_line_scale") or 0.70)
    primary_line_scale = float(spec.get("primary_line_scale") or 1.0)
    letter_track = float(spec.get("letter_track") or 1.026)

    font_max = int(spec.get("font_size_max") or round(h * 0.278))
    font_min = int(spec.get("font_size_min") or round(h * 0.168))
    target_max_h = int(h * float(spec.get("target_text_height_frac") or 0.44))
    paste_inset = int(float(spec.get("headline_paste_inset_px") or 0))
    panel_frac = float(spec.get("panel_width_frac") or 0.40)
    max_w_user = int(w * float(spec.get("max_text_width_frac") or 0.40))
    safe_inset_r = int(spec.get("text_safe_inset_right_px") or 36)
    panel_right_px = int(round(w * panel_frac))
    x_budget_left = margin_x + paste_inset
    max_w_from_panel = panel_right_px - x_budget_left - safe_inset_r
    max_w_limit = min(max_w_user, max(96, max_w_from_panel))

    shadow_primary = spec.get("shadow_layers_primary") or spec.get("shadow_layers") or [
        {"dx": 10, "dy": 12, "rgba": [0, 0, 0, 185]},
        {"dx": 5, "dy": 6, "rgba": [0, 0, 0, 125]},
    ]
    shadow_secondary = spec.get("shadow_layers_secondary") or [
        {"dx": 8, "dy": 10, "rgba": [0, 0, 0, 140]},
        {"dx": 4, "dy": 5, "rgba": [0, 0, 0, 90]},
    ]

    _, headline_fonts, headline_strokes = pick_primary_font_size(
        font_path,
        lines,
        secondary_scale,
        primary_line_scale,
        line_spacing,
        stroke_pri,
        stroke_sec,
        shadow_primary,
        shadow_secondary,
        font_max,
        font_min,
        target_max_h,
        max_w_limit,
        letter_track,
    )

    fill_secondary = tuple(
        spec.get("secondary_fill_rgba") or [248, 250, 255, 255],
    )
    fill_primary = tuple(spec.get("primary_fill_rgba") or spec.get("fill_rgba") or [255, 215, 65, 255])
    stroke_fill = tuple(spec.get("stroke_rgba") or (0, 0, 0, 255))

    label_font_size = int(spec.get("label_font_size") or round(h * 0.053))
    label_gap_after_headline = int(spec.get("label_gap_after_headline") or 42)
    label_clearance_buffer = float(spec.get("label_clearance_buffer") or 16)
    label_pad_x = int(spec.get("label_pad_x") or 26)
    label_pad_y = int(spec.get("label_pad_y") or 16)
    label_radius = int(spec.get("label_radius") or 12)

    label_fill = tuple(spec.get("label_fill_rgba") or (255, 252, 248, 255))
    label_stroke = tuple(spec.get("label_stroke_rgba") or (0, 0, 0, 210))
    label_stroke_w = int(spec.get("label_stroke_width") or 1)
    label_shadow = tuple(spec.get("label_shadow_rgba") or (0, 0, 0, 100))
    pill_top = tuple(spec.get("label_pill_top_rgba") or (34, 30, 28, 252))
    pill_bot = tuple(spec.get("label_pill_bot_rgba") or (10, 8, 7, 255))
    pill_border = tuple(spec.get("label_pill_border_rgba") or (255, 218, 95, 85))
    badge_glow_rgba = tuple(spec.get("badge_glow_rgba") or (255, 200, 90, 55))
    badge_glow_blur = int(spec.get("badge_glow_blur") or 10)
    badge_glow_pad = int(spec.get("badge_glow_pad") or 10)

    label_font = ImageFont.truetype(
        font_path,
        label_font_size,
        layout_engine=ImageFont.Layout.BASIC,
    )

    probe = Image.new("RGBA", (4, 4))
    draw_probe = ImageDraw.Draw(probe)

    fills = (
        [fill_secondary, fill_primary]
        if len(lines) >= 2
        else [fill_primary]
    )
    shadows_per_line = (
        [shadow_secondary, shadow_primary]
        if len(lines) >= 2
        else [shadow_primary]
    )

    pad_headline = max(headline_strokes)
    cluster_top, cluster_bottom, block_w, bottoms_sim = stack_metrics_headline_ink(
        lines,
        headline_fonts,
        headline_strokes,
        shadows_per_line,
        line_spacing,
        letter_track,
        pad_headline,
    )

    panel_w = int(round(w * panel_frac))
    inner_pad = max(0, panel_w - 2 * margin_x)
    headline_panel_center = bool(spec.get("headline_panel_center", True))
    xi_head = float(margin_x)
    if headline_panel_center and block_w > 0 and inner_pad > 0:
        xi_head = float(margin_x) + max(0.0, (float(inner_pad) - float(block_w)) / 2.0)
    # Extra pixels right of margin so stroke/shadow/RTL ink never hugs the frame edge.
    xi_draw = xi_head + float(paste_inset)

    sim_tail = bottoms_sim[-1] if bottoms_sim else 0.0
    label_y_sim = sim_tail + float(label_gap_after_headline) + label_clearance_buffer
    cluster_bottom_sim = cluster_bottom
    if label:
        lb_meas = draw_probe.textbbox(
            (xi_draw, label_y_sim),
            label,
            font=label_font,
            stroke_width=label_stroke_w,
        )
        cluster_bottom_sim = float(lb_meas[3])

    cluster_h = cluster_bottom_sim - cluster_top
    vertical_shift = float((h - cluster_h) // 2) - cluster_top

    img = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    panel_draw = ImageDraw.Draw(img)
    draw_left_panel(panel_draw, w, h, panel_frac)

    y_draw = vertical_shift
    ink_bottom = 0.0
    for i, ln in enumerate(lines):
        font = headline_fonts[i]
        sw = headline_strokes[i]
        fill = fills[i] if i < len(fills) else fills[-1]
        sh_layers = shadows_per_line[i] if i < len(shadows_per_line) else shadows_per_line[-1]
        _, _, _, btm = draw_line_tracked(
            img,
            xi_draw,
            y_draw,
            ln,
            font,
            fill,
            sw,
            stroke_fill,
            sh_layers,
            letter_track,
            pad_headline,
        )
        ink_bottom = max(ink_bottom, btm)
        if i < len(lines) - 1:
            y_draw = btm + line_spacing

    if label:
        tail_bottom = ink_bottom if lines else float(vertical_shift)
        ty = tail_bottom + float(label_gap_after_headline)
        tx = xi_draw

        lb = draw_probe.textbbox(
            (tx, ty),
            label,
            font=label_font,
            stroke_width=label_stroke_w,
        )
        pill_top_need = float(lb[1]) - float(label_pad_y)
        min_clear = (
            tail_bottom + float(label_gap_after_headline) + label_clearance_buffer
            if lines
            else 0.0
        )
        if lines and pill_top_need < min_clear:
            ty += min_clear - pill_top_need

        lb = draw_probe.textbbox(
            (tx, ty),
            label,
            font=label_font,
            stroke_width=label_stroke_w,
        )
        pill_x0 = int(lb[0]) - label_pad_x
        pill_y0 = int(lb[1]) - label_pad_y
        pill_x1 = int(lb[2]) + label_pad_x
        pill_y1 = int(lb[3]) + label_pad_y

        draw_badge_glow(
            img,
            pill_x0,
            pill_y0,
            pill_x1,
            pill_y1,
            label_radius,
            badge_glow_rgba,
            badge_glow_blur,
            badge_glow_pad,
        )
        draw_badge_gradient(
            img,
            pill_x0,
            pill_y0,
            pill_x1,
            pill_y1,
            label_radius,
            pill_top,
            pill_bot,
        )
        draw = ImageDraw.Draw(img)
        draw.rounded_rectangle(
            [pill_x0, pill_y0, pill_x1, pill_y1],
            radius=label_radius,
            outline=pill_border,
            width=2,
        )

        draw.text(
            (tx + 2, ty + 2),
            label,
            font=label_font,
            fill=label_shadow,
            stroke_width=0,
        )
        draw.text(
            (tx, ty),
            label,
            font=label_font,
            fill=label_fill,
            stroke_width=label_stroke_w,
            stroke_fill=label_stroke,
        )

    img.save(out_path, format="PNG")


if __name__ == "__main__":
    main()
