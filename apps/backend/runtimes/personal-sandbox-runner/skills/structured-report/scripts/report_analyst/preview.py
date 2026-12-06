"""Visual overlay preview rendering for anchor regions and cropped verification slices."""
from __future__ import annotations

from pathlib import Path
from typing import Dict, List, Sequence, Tuple

from PIL import Image, ImageDraw, ImageFont

from .models import AnchorRegion

_KIND_COLORS: Dict[str, Tuple[int, int, int]] = {
    "title": (107, 114, 128),
    "legend": (147, 51, 234),
    "summary": (37, 99, 235),
    "header": (225, 29, 72),
    "stub": (14, 165, 233),
    "matrix": (5, 150, 105),
    "notes": (217, 119, 6),
}


def _load_font(size: int = 24) -> ImageFont.ImageFont:
    for fp in (
        "/usr/share/fonts/truetype/dejavu/DejaVuSans-Bold.ttf",
        "/usr/share/fonts/truetype/liberation/LiberationSans-Bold.ttf",
        "/System/Library/Fonts/Helvetica.ttc",
    ):
        if Path(fp).exists():
            try:
                return ImageFont.truetype(fp, size=size)
            except Exception:
                continue
    return ImageFont.load_default()


def crop_norm_box(img: Image.Image, norm_bbox: Tuple[float, float, float, float]) -> Image.Image:
    w, h = img.size
    x0 = max(0, min(w - 1, round(norm_bbox[0] * w)))
    y0 = max(0, min(h - 1, round(norm_bbox[1] * h)))
    x1 = max(x0 + 1, min(w, round(norm_bbox[2] * w)))
    y1 = max(y0 + 1, min(h, round(norm_bbox[3] * h)))
    return img.crop((x0, y0, x1, y1))


def render_anchors_overlay(
    img: Image.Image,
    anchors: Sequence[AnchorRegion],
    out_path: Path,
    *,
    max_dim: int = 2200,
) -> Path:
    base = img.convert("RGBA")
    w, h = base.size
    overlay = Image.new("RGBA", (w, h), (0, 0, 0, 0))
    draw = ImageDraw.Draw(overlay, "RGBA")
    font = _load_font(size=max(18, min(32, w // 140)))
    stroke = max(4, w // 700)

    for reg in anchors:
        color = _KIND_COLORS.get(reg.kind, (37, 99, 235))
        x0 = max(0, min(w - 2, round(reg.bbox[0] * w)))
        y0 = max(0, min(h - 2, round(reg.bbox[1] * h)))
        x1 = max(x0 + 2, min(w - 1, round(reg.bbox[2] * w)))
        y1 = max(y0 + 2, min(h - 1, round(reg.bbox[3] * h)))
        draw.rectangle([x0, y0, x1, y1], fill=(*color, 26), outline=(*color, 235), width=stroke)
        tag = f"{reg.kind.upper()}: {reg.region_id}"
        try:
            tb = draw.textbbox((0, 0), tag, font=font)
            tw, th = max(12, tb[2] - tb[0]), max(12, tb[3] - tb[1])
        except Exception:
            tw, th = len(tag) * 14, 22
        lx = max(0, x0 + 4)
        ly = max(0, y0 + 4)
        draw.rectangle([lx, ly, lx + tw + 18, ly + th + 12], fill=(*color, 235))
        draw.text((lx + 9, ly + 6), tag, fill=(255, 255, 255, 255), font=font)

    composed = Image.alpha_composite(base, overlay).convert("RGB")
    cw, ch = composed.size
    if max(cw, ch) > max_dim:
        scale = max_dim / float(max(cw, ch))
        composed = composed.resize((max(1, int(cw * scale)), max(1, int(ch * scale))), Image.Resampling.LANCZOS)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    composed.save(out_path, format="PNG")
    return out_path
