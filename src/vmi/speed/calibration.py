"""Image -> road-plane (metres) calibration for speed estimation.

Two modes:

* ``homography`` (recommended for normal, tilted cameras): the user marks four
  points on the road that form a rectangle in the real world, P1→P2 along the
  rectangle's width and P2→P3 along its length, and enters the real width and
  length in metres. A perspective transform then maps any image point on the
  road plane to metres, so far and near vehicles are measured on the same scale.
* ``scale`` (only for cameras looking straight down): one constant number of
  metres per pixel.

The calibration is stored as JSON together with the frame size it was made on;
if a video has another resolution the points are rescaled.
"""
from __future__ import annotations

import json
import os
from dataclasses import dataclass, field
from typing import Optional

import cv2
import numpy as np

MODE_HOMOGRAPHY = "homography"
MODE_SCALE = "scale"
ANCHORS = ("bottom", "center")


class CalibrationError(ValueError):
    """Calibration data is missing or does not make sense (message is user-facing Thai)."""


def _polygon_is_convex(pts: np.ndarray) -> bool:
    signs = []
    n = len(pts)
    for i in range(n):
        a, b, c = pts[i], pts[(i + 1) % n], pts[(i + 2) % n]
        cross = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0])
        signs.append(np.sign(cross))
    signs = [s for s in signs if s != 0]
    return len(signs) == n and (all(s > 0 for s in signs) or all(s < 0 for s in signs))


@dataclass
class GroundCalibration:
    mode: str
    image_size: tuple                         # (width, height) the calibration was made on
    image_points: Optional[list] = None       # [[x, y]] * 4, homography mode
    width_m: float = 0.0                      # real length of P1→P2 (and P4→P3)
    length_m: float = 0.0                     # real length of P2→P3 (and P1→P4)
    meters_per_pixel: float = 0.0             # scale mode
    anchor: str = "bottom"                    # which point of a box touches the road
    note: str = ""
    _H: Optional[np.ndarray] = field(default=None, repr=False, compare=False)
    _sign: float = field(default=1.0, repr=False, compare=False)

    # ------------------------------------------------------------ construction
    @staticmethod
    def from_points(points, width_m: float, length_m: float, image_size,
                    anchor: str = "bottom", note: str = "") -> "GroundCalibration":
        c = GroundCalibration(MODE_HOMOGRAPHY, tuple(int(v) for v in image_size),
                              [[float(x), float(y)] for x, y in points], float(width_m),
                              float(length_m), anchor=anchor, note=note)
        c.validate()
        return c

    @staticmethod
    def from_scale(meters_per_pixel: float, image_size, anchor: str = "center",
                   note: str = "") -> "GroundCalibration":
        c = GroundCalibration(MODE_SCALE, tuple(int(v) for v in image_size),
                              meters_per_pixel=float(meters_per_pixel), anchor=anchor, note=note)
        c.validate()
        return c

    @staticmethod
    def from_reference(ref_pixels: float, ref_meters: float, image_size, anchor: str = "center",
                       note: str = "") -> "GroundCalibration":
        """Scale mode from an object of known size (e.g. a 4.5 m car that is 200 px long)."""
        if ref_pixels <= 0 or ref_meters <= 0:
            raise CalibrationError("ระยะอ้างอิงต้องมากกว่า 0 ทั้งพิกเซลและเมตร")
        return GroundCalibration.from_scale(ref_meters / ref_pixels, image_size, anchor, note)

    # ------------------------------------------------------------ validation
    def validate(self):
        if self.anchor not in ANCHORS:
            raise CalibrationError(f"anchor ต้องเป็น {' หรือ '.join(ANCHORS)} (ได้ '{self.anchor}')")
        if len(self.image_size) != 2 or min(self.image_size) <= 0:
            raise CalibrationError("image_size ต้องเป็น [กว้าง, สูง] ของเฟรมที่ใช้คาลิเบรต")
        if self.mode == MODE_SCALE:
            if not (self.meters_per_pixel > 0 and np.isfinite(self.meters_per_pixel)):
                raise CalibrationError("meters_per_pixel ต้องมากกว่า 0")
            return
        if self.mode != MODE_HOMOGRAPHY:
            raise CalibrationError(f"ไม่รู้จักโหมดคาลิเบรต '{self.mode}' (ใช้ homography หรือ scale)")
        pts = np.asarray(self.image_points or [], dtype=np.float64)
        if pts.shape != (4, 2) or not np.all(np.isfinite(pts)):
            raise CalibrationError("ต้องมีจุดบนภาพ 4 จุดพอดี ([[x, y], ...])")
        if not (self.width_m > 0 and self.length_m > 0):
            raise CalibrationError("ต้องระบุความกว้างและความยาวจริง (เมตร) มากกว่า 0")
        x, y = pts[:, 0], pts[:, 1]
        area = 0.5 * abs(float(np.dot(x, np.roll(y, -1)) - np.dot(y, np.roll(x, -1))))
        if area < 100:
            raise CalibrationError("จุด 4 จุดชิดกันเกินไป (พื้นที่ < 100 พิกเซล²) — เลือกพื้นที่ถนนให้กว้างขึ้น")
        if not _polygon_is_convex(pts):
            raise CalibrationError("จุด 4 จุดต้องเรียงต่อกันเป็นสี่เหลี่ยมนูน (P1→P2→P3→P4 ไปทางเดียวกัน "
                                   "ไม่ไขว้กัน)")

    # ------------------------------------------------------------ resolution handling
    def for_frame_size(self, width: int, height: int) -> "GroundCalibration":
        """Return a copy that fits frames of ``width``×``height`` (rescales points / scale)."""
        w0, h0 = self.image_size
        if (int(width), int(height)) == (w0, h0):
            return self
        sx, sy = width / w0, height / h0
        if abs(sx - sy) / max(sx, sy) > 0.02:
            raise CalibrationError(
                f"สัดส่วนภาพไม่ตรงกับตอนคาลิเบรต ({w0}x{h0} → {width}x{height}) — คาลิเบรตใหม่กับวิดีโอนี้")
        if self.mode == MODE_SCALE:
            return GroundCalibration.from_scale(self.meters_per_pixel / sx, (width, height),
                                                self.anchor, self.note)
        pts = [[x * sx, y * sy] for x, y in self.image_points]
        return GroundCalibration.from_points(pts, self.width_m, self.length_m, (width, height),
                                             self.anchor, self.note)

    # ------------------------------------------------------------ mapping
    def _homography(self) -> np.ndarray:
        if self._H is None:
            src = np.asarray(self.image_points, dtype=np.float32)
            dst = np.array([[0, 0], [self.width_m, 0], [self.width_m, self.length_m],
                            [0, self.length_m]], dtype=np.float32)
            self._H = cv2.getPerspectiveTransform(src, dst).astype(np.float64)
            # Sign of the homogeneous coordinate on the calibrated road area. Points with
            # the opposite sign lie beyond the horizon and have no position on the road.
            c = np.append(src.mean(axis=0), 1.0)
            self._sign = float(np.sign(self._H[2] @ c)) or 1.0
        return self._H

    def to_ground(self, points_xy) -> tuple:
        """Map image points (N, 2) to road-plane metres.

        Returns ``(ground (N, 2) float64, valid (N,) bool)``. Invalid points are at or
        beyond the horizon of the calibrated plane.
        """
        p = np.asarray(points_xy, dtype=np.float64).reshape(-1, 2)
        if self.mode == MODE_SCALE:
            return p * self.meters_per_pixel, np.ones(len(p), bool)
        H = self._homography()
        hp = np.hstack([p, np.ones((len(p), 1))]) @ H.T
        w = hp[:, 2] * self._sign
        valid = w > 1e-9
        out = np.full((len(p), 2), np.nan)
        out[valid] = hp[valid, :2] / hp[valid, 2:3]
        return out, valid

    def contains(self, point_xy) -> bool:
        """True if the image point is inside the marked calibration area (always True in scale mode)."""
        if self.mode == MODE_SCALE:
            return True
        poly = np.asarray(self.image_points, dtype=np.float32).reshape(-1, 1, 2)
        return cv2.pointPolygonTest(poly, (float(point_xy[0]), float(point_xy[1])), False) >= 0

    def anchor_point(self, box) -> tuple:
        """Point of a box (x1, y1, x2, y2) whose motion is measured."""
        x1, y1, x2, y2 = box
        if self.anchor == "bottom":
            return ((x1 + x2) / 2.0, float(y2))
        return ((x1 + x2) / 2.0, (y1 + y2) / 2.0)

    def describe_th(self) -> str:
        if self.mode == MODE_SCALE:
            return (f"สเกลคงที่ {self.meters_per_pixel:.5f} ม./พิกเซล (กล้องมองตรงลงพื้นเท่านั้น), "
                    f"จุดอ้างอิงกรอบ: {self.anchor}")
        return (f"perspective 4 จุด, สี่เหลี่ยมจริง {self.width_m:g} × {self.length_m:g} ม., "
                f"จุดอ้างอิงกรอบ: {self.anchor}")

    # ------------------------------------------------------------ JSON
    def to_dict(self) -> dict:
        d = {"version": 1, "mode": self.mode, "image_size": list(self.image_size),
             "anchor": self.anchor, "note": self.note}
        if self.mode == MODE_SCALE:
            d["meters_per_pixel"] = self.meters_per_pixel
        else:
            d.update(image_points=self.image_points, width_m=self.width_m, length_m=self.length_m)
        return d

    @staticmethod
    def from_dict(d: dict) -> "GroundCalibration":
        if not isinstance(d, dict):
            raise CalibrationError("ไฟล์คาลิเบรตต้องเป็น JSON object")
        try:
            mode = d.get("mode", MODE_HOMOGRAPHY)
            size = tuple(int(v) for v in d["image_size"])
            anchor = d.get("anchor", "bottom" if mode == MODE_HOMOGRAPHY else "center")
            if mode == MODE_SCALE:
                return GroundCalibration.from_scale(float(d["meters_per_pixel"]), size, anchor,
                                                    str(d.get("note", "")))
            return GroundCalibration.from_points(d["image_points"], float(d["width_m"]),
                                                 float(d["length_m"]), size, anchor,
                                                 str(d.get("note", "")))
        except CalibrationError:
            raise
        except (KeyError, TypeError, ValueError) as e:
            raise CalibrationError(f"ไฟล์คาลิเบรตไม่ครบหรือผิดรูปแบบ: {type(e).__name__}: {e}") from e

    def save(self, path: str):
        with open(path, "w", encoding="utf-8") as f:
            json.dump(self.to_dict(), f, ensure_ascii=False, indent=2)

    @staticmethod
    def load(path: str) -> "GroundCalibration":
        if not os.path.isfile(path):
            raise CalibrationError(f"ไม่พบไฟล์คาลิเบรต: {path}")
        try:
            with open(path, "r", encoding="utf-8") as f:
                data = json.load(f)
        except (OSError, json.JSONDecodeError) as e:
            raise CalibrationError(f"อ่านไฟล์คาลิเบรตไม่ได้: {e}") from e
        return GroundCalibration.from_dict(data)
