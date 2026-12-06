"""Cross-platform PDF rendering via pypdfium2 and vector-line extraction via pdfplumber."""
from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

from PIL import Image


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def get_pdf_page_count(pdf_path: Path) -> int:
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf_path))
    try:
        return len(doc)
    finally:
        doc.close()


def render_pdf_page(pdf_path: Path, page_num: int = 1, *, dpi: int = 300) -> Image.Image:
    """Renders a 1-based PDF page to an RGB PIL Image using pypdfium2 (zero poppler dep)."""
    import pypdfium2 as pdfium

    doc = pdfium.PdfDocument(str(pdf_path))
    try:
        if page_num < 1 or page_num > len(doc):
            raise IndexError(f"Page {page_num} out of range (1..{len(doc)})")
        page = doc[page_num - 1]
        scale = dpi / 72.0
        bitmap = page.render(scale=scale)
        pil_img = bitmap.to_pil()
        return pil_img.convert("RGB")
    finally:
        doc.close()


def extract_vector_lines(
    pdf_path: Path,
    page_num: int = 1,
    *,
    dpi: int = 300,
) -> Optional[Dict[str, Any]]:
    """Extracts vector line coordinates from native PDFs via pdfplumber, scaled to target DPI."""
    import pdfplumber

    scale = dpi / 72.0
    with pdfplumber.open(str(pdf_path)) as pdf:
        if page_num < 1 or page_num > len(pdf.pages):
            return None
        page = pdf.pages[page_num - 1]
        h_segs: List[Tuple[int, int, int]] = []
        v_segs: List[Tuple[int, int, int]] = []

        for ln in page.lines or []:
            x0, x1 = sorted((float(ln["x0"]) * scale, float(ln["x1"]) * scale))
            top, bot = sorted((float(ln["top"]) * scale, float(ln["bottom"]) * scale))
            if abs(bot - top) <= 3.0 and (x1 - x0) >= 15.0:
                h_segs.append((round(top), round(x0), round(x1)))
            elif abs(x1 - x0) <= 3.0 and (bot - top) >= 15.0:
                v_segs.append((round(x0), round(top), round(bot)))

        for rect in page.rects or []:
            x0, x1 = float(rect["x0"]) * scale, float(rect["x1"]) * scale
            top, bot = float(rect["top"]) * scale, float(rect["bottom"]) * scale
            if (x1 - x0) >= 15.0 and (bot - top) >= 15.0:
                h_segs.append((round(top), round(x0), round(x1)))
                h_segs.append((round(bot), round(x0), round(x1)))
                v_segs.append((round(x0), round(top), round(bot)))
                v_segs.append((round(x1), round(top), round(bot)))

        if len(h_segs) < 4 or len(v_segs) < 4:
            return None
        return {
            "width": round(float(page.width) * scale),
            "height": round(float(page.height) * scale),
            "h_segs": h_segs,
            "v_segs": v_segs,
        }
