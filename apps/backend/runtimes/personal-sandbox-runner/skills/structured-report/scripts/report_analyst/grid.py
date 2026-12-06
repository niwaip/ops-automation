"""Wired-table grid line detection, skew correction, and merged-cell topology reconstruction."""
from __future__ import annotations

from collections import deque
from typing import Dict, List, Optional, Sequence, Tuple

import cv2
import numpy as np
from PIL import Image

from .models import Grid, GridCell


def _cluster_coords(coords: Sequence[int], merge_dist: int) -> List[int]:
    if len(coords) == 0:
        return []
    sorted_c = sorted(int(c) for c in coords)
    groups: List[List[int]] = [[sorted_c[0]]]
    for c in sorted_c[1:]:
        if c - groups[-1][-1] <= merge_dist:
            groups[-1].append(c)
        else:
            groups.append([c])
    return [round(sum(g) / len(g)) for g in groups]


def _binarize(gray: np.ndarray) -> np.ndarray:
    return cv2.adaptiveThreshold(
        gray,
        255,
        cv2.ADAPTIVE_THRESH_MEAN_C,
        cv2.THRESH_BINARY_INV,
        15,
        10,
    )


def estimate_skew_deg(binary: np.ndarray) -> float:
    """Estimates page skew angle in degrees from dominant horizontal lines."""
    h, w = binary.shape
    h_kernel = cv2.getStructuringElement(cv2.MORPH_RECT, (max(30, w // 35), 1))
    h_mask = cv2.morphologyEx(binary, cv2.MORPH_OPEN, h_kernel)
    lines = cv2.HoughLinesP(
        h_mask,
        rho=1,
        theta=np.pi / 1800.0,
        threshold=80,
        minLineLength=max(60, w // 10),
        maxLineGap=15,
    )
    if lines is None or len(lines) == 0:
        return 0.0
    angles: List[float] = []
    for ln in lines:
        x1, y1, x2, y2 = ln[0]
        if x2 == x1:
            continue
        ang = float(np.degrees(np.arctan2(y2 - y1, x2 - x1)))
        if -5.0 <= ang <= 5.0:
            angles.append(ang)
    if not angles:
        return 0.0
    return float(np.median(angles))


def deskew_image(img: Image.Image) -> Tuple[Image.Image, float]:
    """Rotates image to remove skew if > 0.25 degrees."""
    rgb = np.array(img.convert("RGB"))
    gray = cv2.cvtColor(rgb, cv2.COLOR_RGB2GRAY)
    binary = _binarize(gray)
    angle = estimate_skew_deg(binary)
    if abs(angle) <= 0.25:
        return img, 0.0
    h, w = rgb.shape[:2]
    mat = cv2.getRotationMatrix2D((w / 2.0, h / 2.0), angle, 1.0)
    rotated = cv2.warpAffine(
        rgb,
        mat,
        (w, h),
        flags=cv2.INTER_CUBIC,
        borderMode=cv2.BORDER_CONSTANT,
        borderValue=(255, 255, 255),
    )
    return Image.fromarray(rotated), round(angle, 3)


def _extract_line_masks(binary: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    h, w = binary.shape
    h_len = max(25, w // 60)
    v_len = max(25, h // 50)
    h_mask = cv2.morphologyEx(binary, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (h_len, 1)))
    v_mask = cv2.morphologyEx(binary, cv2.MORPH_OPEN, cv2.getStructuringElement(cv2.MORPH_RECT, (1, v_len)))
    # Close tiny gaps (e.g. dashed lines or scan breaks)
    h_mask = cv2.morphologyEx(h_mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (9, 1)))
    v_mask = cv2.morphologyEx(v_mask, cv2.MORPH_CLOSE, cv2.getStructuringElement(cv2.MORPH_RECT, (1, 9)))
    return h_mask, v_mask


def detect_table_regions(img: Image.Image, *, min_area_ratio: float = 0.01) -> List[Tuple[int, int, int, int]]:
    """Finds bounding boxes of distinct wired-table components on the page, sorted by area desc."""
    gray = cv2.cvtColor(np.array(img.convert("RGB")), cv2.COLOR_RGB2GRAY)
    binary = _binarize(gray)
    h_mask, v_mask = _extract_line_masks(binary)
    combined = cv2.bitwise_or(h_mask, v_mask)
    dilated = cv2.dilate(combined, cv2.getStructuringElement(cv2.MORPH_RECT, (5, 5)))
    num_labels, _, stats, _ = cv2.connectedComponentsWithStats(dilated)
    h, w = gray.shape
    min_area = h * w * min_area_ratio
    boxes: List[Tuple[int, Tuple[int, int, int, int]]] = []
    for lbl in range(1, num_labels):
        x, y, bw, bh, _ = stats[lbl]
        area = bw * bh
        if area >= min_area and bw >= 80 and bh >= 50:
            boxes.append((area, (int(x), int(y), int(x + bw), int(y + bh))))
    boxes.sort(key=lambda item: item[0], reverse=True)
    return [b for _, b in boxes]


def detect_grid(
    img: Image.Image,
    *,
    roi_bbox: Optional[Tuple[int, int, int, int]] = None,
    deskew: bool = True,
    min_line_density: float = 0.12,
) -> Grid:
    """Detects x_lines, y_lines, and merged GridCell topology inside a table region."""
    work_img = img.convert("RGB")
    skew_deg = 0.0
    if deskew:
        work_img, skew_deg = deskew_image(work_img)

    w, h = work_img.size
    if roi_bbox is None:
        regions = detect_table_regions(work_img, min_area_ratio=0.05)
        roi = regions[0] if regions else (0, 0, w, h)
    else:
        roi = roi_bbox

    rx0, ry0, rx1, ry1 = max(0, roi[0]), max(0, roi[1]), min(w, roi[2]), min(h, roi[3])
    crop = np.array(work_img.crop((rx0, ry0, rx1, ry1)))
    gray = cv2.cvtColor(crop, cv2.COLOR_RGB2GRAY)
    binary = _binarize(gray)
    h_mask, v_mask = _extract_line_masks(binary)

    ch, cw = gray.shape
    h_proj = (h_mask > 0).mean(axis=1)
    v_proj = (v_mask > 0).mean(axis=0)

    y_raw = np.where(h_proj >= min_line_density)[0]
    x_raw = np.where(v_proj >= min_line_density)[0]

    y_local = _cluster_coords(y_raw.tolist(), merge_dist=max(8, ch // 250))
    x_local = _cluster_coords(x_raw.tolist(), merge_dist=max(8, cw // 300))

    if len(x_local) < 2 or len(y_local) < 2:
        return Grid(width=w, height=h, x_lines=[], y_lines=[], cells=[], skew_deg=skew_deg, table_bbox=(rx0, ry0, rx1, ry1))

    # Build elementary cell connectivity to reconstruct merged cells (rowspan / colspan)
    n_rows = len(y_local) - 1
    n_cols = len(x_local) - 1
    band = 4

    has_top = np.zeros((n_rows + 1, n_cols), dtype=bool)
    for r in range(n_rows + 1):
        y = y_local[r]
        ys, ye = max(0, y - band), min(ch, y + band + 1)
        for c in range(n_cols):
            xs, xe = x_local[c], x_local[c + 1]
            if xe > xs:
                cov = (h_mask[ys:ye, xs:xe].max(axis=0) > 0).mean()
                has_top[r, c] = cov >= (0.35 if (xe - xs) < 25 else 0.50)

    has_left = np.zeros((n_rows, n_cols + 1), dtype=bool)
    for c in range(n_cols + 1):
        x = x_local[c]
        xs, xe = max(0, x - band), min(cw, x + band + 1)
        for r in range(n_rows):
            ys, ye = y_local[r], y_local[r + 1]
            if ye > ys:
                cov = (v_mask[ys:ye, xs:xe].max(axis=1) > 0).mean()
                has_left[r, c] = cov >= (0.35 if (ye - ys) < 25 else 0.50)

    visited = np.zeros((n_rows, n_cols), dtype=bool)
    cells: List[GridCell] = []

    for r in range(n_rows):
        for c in range(n_cols):
            if visited[r, c]:
                continue
            q = deque([(r, c)])
            visited[r, c] = True
            min_r, max_r, min_c, max_c = r, r, c, c
            while q:
                cr, cc = q.popleft()
                min_r, max_r = min(min_r, cr), max(max_r, cr)
                min_c, max_c = min(min_c, cc), max(max_c, cc)
                # Right neighbor if no left border at cc+1
                if cc + 1 < n_cols and not visited[cr, cc + 1] and not has_left[cr, cc + 1]:
                    visited[cr, cc + 1] = True
                    q.append((cr, cc + 1))
                # Left neighbor
                if cc - 1 >= 0 and not visited[cr, cc - 1] and not has_left[cr, cc]:
                    visited[cr, cc - 1] = True
                    q.append((cr, cc - 1))
                # Down neighbor if no top border at cr+1
                if cr + 1 < n_rows and not visited[cr + 1, cc] and not has_top[cr + 1, cc]:
                    visited[cr + 1, cc] = True
                    q.append((cr + 1, cc))
                # Up neighbor
                if cr - 1 >= 0 and not visited[cr - 1, cc] and not has_top[cr, cc]:
                    visited[cr - 1, cc] = True
                    q.append((cr - 1, cc))

            bx0 = rx0 + x_local[min_c]
            by0 = ry0 + y_local[min_r]
            bx1 = rx0 + x_local[max_c + 1]
            by1 = ry0 + y_local[max_r + 1]
            cells.append(
                GridCell(
                    r0=min_r,
                    r1=max_r + 1,
                    c0=min_c,
                    c1=max_c + 1,
                    bbox=(bx0, by0, bx1, by1),
                    norm_bbox=(
                        round(bx0 / w, 6),
                        round(by0 / h, 6),
                        round(bx1 / w, 6),
                        round(by1 / h, 6),
                    ),
                )
            )

    x_abs = [rx0 + x for x in x_local]
    y_abs = [ry0 + y for y in y_local]
    return Grid(
        width=w,
        height=h,
        x_lines=x_abs,
        y_lines=y_abs,
        cells=cells,
        skew_deg=skew_deg,
        table_bbox=(x_abs[0], y_abs[0], x_abs[-1], y_abs[-1]),
    )
