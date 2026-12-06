"""Generic lossless PDF page extraction, coordinate cropping, header pinning, and turn view cache."""
from __future__ import annotations

import hashlib
import io
import json
import math
import re
import threading
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Tuple, Union


def parse_pdf_target_pages(
    total_pages: int,
    page: Optional[Union[int, str]] = None,
    prompt: str = "",
) -> List[int]:
    """Parses explicit page/range specifiers or prompt page hints into validated 1-based page numbers."""
    target_pages: List[int] = []
    raw_page_str = str(page).strip() if page is not None else ""

    if not raw_page_str and prompt:
        m_range = re.search(r'第\s*(\d+)\s*(?:至|到|-)\s*(\d+)\s*页', prompt)
        m_single = re.search(r'第\s*(\d+)\s*页', prompt) or re.search(r'page\s*(\d+)', prompt, re.I)
        if m_range:
            p_start, p_end = int(m_range.group(1)), int(m_range.group(2))
            target_pages = list(range(max(1, min(p_start, p_end)), min(total_pages, max(p_start, p_end)) + 1))
        elif m_single:
            target_pages = [int(m_single.group(1))]

    if not target_pages and raw_page_str:
        if raw_page_str.lower() in ("all", "全部", "所有", "整份"):
            target_pages = list(range(1, min(total_pages, 4) + 1))
        elif "-" in raw_page_str:
            parts = raw_page_str.split("-", 1)
            try:
                s_p, e_p = int(parts[0].strip()), int(parts[1].strip())
                target_pages = list(range(max(1, min(s_p, e_p)), min(total_pages, max(s_p, e_p)) + 1))
            except ValueError:
                pass
        elif "," in raw_page_str or "，" in raw_page_str:
            for pt in re.split(r'[,，\s]+', raw_page_str):
                if pt.isdigit():
                    target_pages.append(int(pt))
        elif raw_page_str.isdigit():
            target_pages = [int(raw_page_str)]

    if not target_pages:
        target_pages = [1]

    return [pg for pg in target_pages if 1 <= pg <= total_pages]


def normalize_box(box: Any) -> Optional[Tuple[float, float, float, float]]:
    """Normalizes a [x0, y0, x1, y1] bounding box in [0.0, 1.0] into a validated 4-float tuple."""
    if box is None or box == "":
        return None
    raw = box
    if isinstance(raw, str):
        stripped = raw.strip()
        if not stripped:
            return None
        if stripped.startswith("[") and stripped.endswith("]"):
            try:
                raw = json.loads(stripped)
            except ValueError as exc:
                raise ValueError(f"裁剪坐标 JSON 无效: {exc}") from exc
        else:
            raw = [part.strip() for part in stripped.split(",") if part.strip()]
    if not isinstance(raw, (list, tuple)) or len(raw) != 4:
        raise ValueError("裁剪坐标必须是长度为 4 的归一化数组 [x0, y0, x1, y1]")
    coords: List[float] = []
    for item in raw:
        if isinstance(item, bool):
            raise ValueError("裁剪坐标不能为布尔值")
        try:
            val = float(item)
        except (TypeError, ValueError) as exc:
            raise ValueError(f"裁剪坐标必须为数值: {item!r}") from exc
        if not math.isfinite(val):
            raise ValueError("裁剪坐标必须为有限数值")
        coords.append(round(val, 6))
    x0, y0, x1, y1 = coords
    if not (0.0 <= x0 < x1 <= 1.0 and 0.0 <= y0 < y1 <= 1.0):
        raise ValueError(f"裁剪坐标必须满足 0<=x0<x1<=1 且 0<=y0<y1<=1，收到 {coords}")
    return (x0, y0, x1, y1)


def _extract_embedded_scan_image(page_obj: Any):
    """Returns lossless PIL image when a scanned PDF page contains a high-resolution dominant bitmap."""
    from PIL import Image

    raw_text = (page_obj.extract_text() or "").strip() if hasattr(page_obj, "extract_text") else ""
    images = getattr(page_obj, "images", None) or []
    if not images or len(raw_text) >= 120:
        return None
    total_bytes = sum(len(getattr(im, "data", b"") or b"") for im in images)
    sorted_imgs = sorted(images, key=lambda im: len(getattr(im, "data", b"") or b""), reverse=True)
    dominant = sorted_imgs[0]
    dom_bytes = getattr(dominant, "data", b"") or b""
    if not dom_bytes:
        return None
    if len(images) > 1 and total_bytes > 0 and (len(dom_bytes) / float(total_bytes)) < 0.85:
        return None

    img = Image.open(io.BytesIO(dom_bytes))
    img.load()
    if max(img.size) < 1600:
        return None

    try:
        rot = int(page_obj.get("/Rotate", 0) or 0) % 360
    except Exception:
        rot = 0
    if rot in (90, 180, 270):
        img = img.rotate(-rot, expand=True)
    return img


def extract_pdf_page_image(
    pdf_path: Path,
    page_number: int,
    *,
    dpi: int = 300,
    prefer_embedded_original: bool = True,
):
    """Extracts a single PDF page as a PIL Image, preferring lossless embedded scan bitmaps."""
    from PIL import Image

    if prefer_embedded_original:
        try:
            import pypdf

            reader = pypdf.PdfReader(str(pdf_path))
            if 0 <= page_number - 1 < len(reader.pages):
                embedded = _extract_embedded_scan_image(reader.pages[page_number - 1])
                if embedded is not None:
                    return embedded
        except Exception:
            pass

    try:
        import pdf2image

        imgs = pdf2image.convert_from_path(
            str(pdf_path),
            dpi=dpi,
            first_page=page_number,
            last_page=page_number,
        )
        if imgs:
            return imgs[0]
    except Exception:
        pass

    import pypdf

    reader = pypdf.PdfReader(str(pdf_path))
    if 0 <= page_number - 1 < len(reader.pages):
        page_obj = reader.pages[page_number - 1]
        images = getattr(page_obj, "images", None) or []
        if images:
            largest = max(images, key=lambda im: len(getattr(im, "data", b"") or b""))
            img = Image.open(io.BytesIO(largest.data))
            img.load()
            return img
    raise RuntimeError(f"无法提取第 {page_number} 页图像")


def is_dense_visual_page(img: Any) -> bool:
    """Identifies high-density pages (wide tables, dense scans) requiring high-resolution ViT encoding."""
    w, h = img.size
    return max(w, h) >= 2400 or (w * h) >= 3_500_000


def _to_pixel_rect(width: int, height: int, box: Tuple[float, float, float, float]) -> Tuple[int, int, int, int]:
    x0, y0, x1, y1 = box
    px0 = max(0, min(width - 1, round(x0 * width)))
    py0 = max(0, min(height - 1, round(y0 * height)))
    px1 = max(px0 + 1, min(width, round(x1 * width)))
    py1 = max(py0 + 1, min(height, round(y1 * height)))
    return (px0, py0, px1, py1)


def crop_and_compose_region(
    img: Any,
    crop_box: Any,
    *,
    header_box: Any = None,
    stub_box: Any = None,
):
    """Crops a normalized region and optionally pins header/stub anchor bands to preserve table alignment."""
    from PIL import Image

    c_norm = normalize_box(crop_box)
    if c_norm is None:
        return img
    h_norm = normalize_box(header_box)
    s_norm = normalize_box(stub_box)

    rgb = img.convert("RGB")
    w, h = rgb.size
    cx0, cy0, cx1, cy1 = _to_pixel_rect(w, h, c_norm)
    data_slice = rgb.crop((cx0, cy0, cx1, cy1))

    if h_norm is None and s_norm is None:
        return data_slice

    divider = 2
    bg_color = (255, 255, 255)
    line_color = (120, 120, 120)

    hx0, hy0, hx1, hy1 = _to_pixel_rect(w, h, h_norm) if h_norm is not None else (0, 0, 0, 0)
    sx0, sy0, sx1, sy1 = _to_pixel_rect(w, h, s_norm) if s_norm is not None else (0, 0, 0, 0)

    header_h = (hy1 - hy0) if h_norm is not None else 0
    stub_w = (sx1 - sx0) if s_norm is not None else 0
    data_w, data_h = data_slice.size

    canvas_w = (stub_w + divider + data_w) if s_norm is not None else data_w
    canvas_h = (header_h + divider + data_h) if h_norm is not None else data_h
    canvas = Image.new("RGB", (canvas_w, canvas_h), bg_color)

    data_x_offset = (stub_w + divider) if s_norm is not None else 0
    data_y_offset = (header_h + divider) if h_norm is not None else 0

    if h_norm is not None and s_norm is not None:
        corner = rgb.crop((sx0, hy0, sx1, hy1))
        canvas.paste(corner, (0, 0))
    if h_norm is not None:
        header_band = rgb.crop((cx0, hy0, cx1, hy1))
        canvas.paste(header_band, (data_x_offset, 0))
        canvas.paste(Image.new("RGB", (canvas_w, divider), line_color), (0, header_h))
    if s_norm is not None:
        stub_band = rgb.crop((sx0, cy0, sx1, cy1))
        canvas.paste(stub_band, (0, data_y_offset))
        canvas.paste(Image.new("RGB", (divider, canvas_h), line_color), (stub_w, 0))

    canvas.paste(data_slice, (data_x_offset, data_y_offset))
    return canvas


def encode_vision_image(
    img: Any,
    *,
    dense: bool = False,
    cropped: bool = False,
) -> Tuple[bytes, str, str]:
    """Encodes a PIL image for vision API transport, returning (bytes, mime, detail)."""
    from PIL import Image

    if cropped:
        max_dim, quality, detail = 2400, 94, "high"
    elif dense:
        max_dim, quality, detail = 3200, 92, "high"
    else:
        max_dim, quality, detail = 2048, 85, "auto"

    working = img
    w, h = working.size
    if max(w, h) > max_dim:
        scale = max_dim / float(max(w, h))
        new_size = (max(1, int(w * scale)), max(1, int(h * scale)))
        resample = getattr(getattr(Image, "Resampling", Image), "LANCZOS", Image.BICUBIC)
        working = working.resize(new_size, resample=resample)

    if working.mode not in ("RGB", "L"):
        working = working.convert("RGB")
    elif working.mode == "L":
        working = working.convert("RGB")

    buf = io.BytesIO()
    working.save(buf, format="JPEG", quality=quality, optimize=True)
    return buf.getvalue(), "image/jpeg", detail


class VisionViewCache:
    """Thread-safe per-turn cache preventing repeated full/crop scans of the exact same physical view."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._success_cache: Dict[Tuple[Any, ...], str] = {}
        self._failure_counts: Dict[Tuple[Any, ...], int] = {}

    def reset(self) -> None:
        with self._lock:
            self._success_cache.clear()
            self._failure_counts.clear()

    def get(self, key: Tuple[Any, ...]) -> Optional[str]:
        with self._lock:
            return self._success_cache.get(key)

    def put_success(self, key: Tuple[Any, ...], rendered: str) -> None:
        with self._lock:
            self._success_cache[key] = rendered
            self._failure_counts.pop(key, None)

    def record_failure(self, key: Tuple[Any, ...]) -> int:
        with self._lock:
            cnt = self._failure_counts.get(key, 0) + 1
            self._failure_counts[key] = cnt
            return cnt

    def failure_count(self, key: Tuple[Any, ...]) -> int:
        with self._lock:
            return self._failure_counts.get(key, 0)


_TURN_VISION_CACHE = VisionViewCache()


def get_vision_view_cache() -> VisionViewCache:
    return _TURN_VISION_CACHE


def reset_vision_view_cache() -> None:
    _TURN_VISION_CACHE.reset()


def _hash_file_sha256(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def build_vision_cache_key(canonical_name: str, params: Dict[str, Any]) -> Optional[Tuple[Any, ...]]:
    """Builds a physical-view identity key ignoring free-text prompt wording variations."""
    if canonical_name not in (
        "vision_inspect",
        "inspect_image",
        "image_inspect",
        "read_image",
        "ocr",
        "view_image",
        "analyze_image",
    ):
        return None
    raw_path = (
        params.get("file_path")
        or params.get("image_path")
        or params.get("path")
        or params.get("file")
        or params.get("filename")
        or (str(list(params.values())[0]) if params else "")
    )
    if not raw_path:
        return None
    from .file_tools import resolve_sandboxed_path

    p, err = resolve_sandboxed_path(str(raw_path), for_write=False, for_outbound=False)
    if err or p is None or not p.exists() or not p.is_file():
        return None

    try:
        file_sha = _hash_file_sha256(p)
    except OSError:
        return None

    page_spec: Tuple[int, ...] = ()
    if p.suffix.lower() == ".pdf":
        total_pages = 1
        try:
            import pypdf

            total_pages = len(pypdf.PdfReader(str(p)).pages)
        except Exception:
            pass
        page_arg = params.get("page") or params.get("page_number") or params.get("page_no") or params.get("pages")
        prompt_arg = str(params.get("prompt") or params.get("instruction") or params.get("query") or "")
        page_spec = tuple(parse_pdf_target_pages(total_pages, page_arg, prompt_arg))

    try:
        crop_norm = normalize_box(params.get("crop_box"))
        header_norm = normalize_box(params.get("header_box"))
        stub_norm = normalize_box(params.get("stub_box"))
    except ValueError:
        return None

    return (file_sha, page_spec, crop_norm, header_norm, stub_norm)
