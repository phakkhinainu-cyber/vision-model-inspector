"""Draw tracked vehicles, their speed and the calibration area on a frame (OpenCV only).

Labels are drawn with OpenCV's Latin font; class names that are not ASCII
(e.g. Thai names from a custom model) are shown as ``class<id>``.
"""
from __future__ import annotations

import cv2
import numpy as np

from .calibration import MODE_HOMOGRAPHY, GroundCalibration

GREEN = (80, 200, 60)
RED = (40, 40, 230)
GREY = (170, 170, 170)
ZONE = (255, 190, 0)
WHITE = (255, 255, 255)
BLACK = (0, 0, 0)


def display_class(name: str, class_id: int) -> str:
    return name.title() if name and name.isascii() else f"class{class_id}"


FONT = cv2.FONT_HERSHEY_SIMPLEX


def _overlaps(a, b) -> bool:
    return not (a[2] <= b[0] or b[2] <= a[0] or a[3] <= b[1] or b[3] <= a[1])


def _place_label(img, text, box, color, scale, thick, taken: list):
    """Draw ``text`` above the box (or below / inside it if that spot is taken)."""
    h, w = img.shape[:2]
    (tw, th), base = cv2.getTextSize(text, FONT, scale, thick)
    lw, lh = tw + 6, th + base + 6
    x1, y1, x2, y2 = box
    x = int(np.clip(x1, 0, max(0, w - lw)))
    candidates = [y1 - lh, y2, y1]                 # above, below, inside top
    rect = None
    for y in candidates:
        y = int(np.clip(y, 0, max(0, h - lh)))
        r = (x, y, x + lw, y + lh)
        if not any(_overlaps(r, t) for t in taken):
            rect = r
            break
    if rect is None:
        y = int(np.clip(candidates[0], 0, max(0, h - lh)))
        rect = (x, y, x + lw, y + lh)
    taken.append(rect)
    cv2.rectangle(img, rect[:2], rect[2:], color, -1)
    cv2.putText(img, text, (rect[0] + 3, rect[1] + th + 3), FONT, scale,
                BLACK if sum(color) > 380 else WHITE, thick, cv2.LINE_AA)


def draw_zone(img, calib: GroundCalibration, alpha: float = 0.12):
    if calib.mode != MODE_HOMOGRAPHY:
        return
    pts = np.round(np.asarray(calib.image_points)).astype(np.int32)
    over = img.copy()
    cv2.fillPoly(over, [pts], ZONE)
    cv2.addWeighted(over, alpha, img, 1 - alpha, 0, dst=img)
    cv2.polylines(img, [pts], True, ZONE, 1, cv2.LINE_AA)
    for i, (x, y) in enumerate(pts, 1):
        cv2.circle(img, (int(x), int(y)), 4, ZONE, -1, cv2.LINE_AA)
        cv2.putText(img, f"P{i}", (int(x) + 5, int(y) - 5), cv2.FONT_HERSHEY_SIMPLEX, 0.45, ZONE, 1,
                    cv2.LINE_AA)


def draw_ground_grid(img, calib: GroundCalibration, step_m: float = 1.0, extent_m: float = 0.0):
    """Project a metric grid of the road plane back onto the image (to check a calibration).

    In homography mode the grid covers the marked rectangle (plus ``extent_m`` around it);
    straight, evenly spaced lines that follow the road markings mean the calibration is right.
    """
    import math
    h, w = img.shape[:2]
    if calib.mode == MODE_HOMOGRAPHY:
        Hinv = np.linalg.inv(calib._homography())
        x0, x1 = -extent_m, calib.width_m + extent_m
        y0, y1 = -extent_m, calib.length_m + extent_m

        def to_img(pts):
            p = np.hstack([np.asarray(pts, np.float64), np.ones((len(pts), 1))]) @ Hinv.T
            return p[:, :2] / p[:, 2:3]
    else:
        mpp = calib.meters_per_pixel
        x0, x1, y0, y1 = 0.0, w * mpp, 0.0, h * mpp

        def to_img(pts):
            return np.asarray(pts, np.float64) / mpp
    n = 40
    for i in range(int(math.floor(x0 / step_m)), int(math.ceil(x1 / step_m)) + 1):
        x = i * step_m
        if x0 - 1e-9 <= x <= x1 + 1e-9:
            line = to_img([[x, y0 + (y1 - y0) * k / n] for k in range(n + 1)])
            cv2.polylines(img, [np.round(line).astype(np.int32)], False, ZONE, 1, cv2.LINE_AA)
    for j in range(int(math.floor(y0 / step_m)), int(math.ceil(y1 / step_m)) + 1):
        y = j * step_m
        if y0 - 1e-9 <= y <= y1 + 1e-9:
            line = to_img([[x0 + (x1 - x0) * k / n, y] for k in range(n + 1)])
            cv2.polylines(img, [np.round(line).astype(np.int32)], False, ZONE, 1, cv2.LINE_AA)
    return img


def draw_frame(frame: np.ndarray, readings, calib: GroundCalibration, time_s: float,
               limit_kmh=None, show_zone: bool = True, title: str = "") -> np.ndarray:
    img = frame.copy()
    h, w = img.shape[:2]
    thick = 1 if w < 1600 else 2
    if show_zone:
        draw_zone(img, calib)
    taken = []
    # Near (lower) vehicles first so their labels get the best spot.
    for r in sorted(readings, key=lambda r: -r.box[3]):
        x1, y1, x2, y2 = (int(round(v)) for v in r.box)
        if r.speed_kmh is None:
            color = GREY
        else:
            color = RED if r.over_limit else GREEN
        cv2.rectangle(img, (x1, y1), (x2, y2), color, 3 if r.over_limit else 2)
        text = f"{display_class(r.class_name, r.class_id)} #{r.track_id}"
        if r.speed_kmh is not None:
            text += f" {r.speed_kmh:.0f} km/h"
        scale = float(np.clip((x2 - x1) / 170.0, 0.33, 0.6)) * max(1.0, w / 1920)
        _place_label(img, text, (x1, y1, x2, y2), color, scale, thick, taken)
        ax, ay = (int(round(v)) for v in r.anchor_px)
        cv2.circle(img, (ax, ay), 3, color, -1, cv2.LINE_AA)
    hud = [title] if title else []
    hud.append(f"t = {time_s:6.2f} s   vehicles: {len(readings)}"
               + (f"   limit: {limit_kmh:g} km/h" if limit_kmh is not None else ""))
    scale = max(0.45, min(0.7, w / 2200))
    y = h - 8
    for line in reversed(hud):
        (tw, th), base = cv2.getTextSize(line, FONT, scale, thick)
        cv2.rectangle(img, (6, y - th - base - 6), (14 + tw, y), BLACK, -1)
        cv2.putText(img, line, (10, y - base - 3), FONT, scale, WHITE, thick, cv2.LINE_AA)
        y -= th + base + 10
    return img
