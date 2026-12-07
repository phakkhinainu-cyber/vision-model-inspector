"""Run detection → tracking → speed estimation over a video file, camera or stream.

Outputs (all optional):
  * annotated video (boxes, ID, speed, calibration area)
  * per-frame log CSV (one row per vehicle per processed frame)
  * per-vehicle summary CSV (average / median / maximum speed, over-limit flag)

The model is loaded through the normal adapter registry, so YOLOv8/YOLO11 .pt
and ONNX models work the same way as in the main program.
"""
from __future__ import annotations

import csv
import logging
import math
import os
import shutil
import tempfile
import time
from dataclasses import dataclass
from typing import Callable, Optional

import cv2

from ..core.types import InferenceSettings
from ..sources.opencv_source import windows_safe_path
from .calibration import GroundCalibration
from .estimator import SpeedEstimator
from .render import draw_frame
from .tracker import IoUTracker

log = logging.getLogger(__name__)

VEHICLE_NAMES = ("car", "motorcycle", "motorbike", "bus", "truck")

LOG_FIELDS = ["frame", "time_s", "track_id", "class", "confidence", "x1", "y1", "x2", "y2",
              "anchor_x", "anchor_y", "ground_x_m", "ground_y_m", "speed_kmh", "status",
              "over_limit"]
SUMMARY_FIELDS = ["track_id", "class", "first_time_s", "last_time_s", "first_frame", "last_frame",
                  "measurements", "avg_kmh", "median_kmh", "max_kmh", "over_limit"]


class SpeedRunError(RuntimeError):
    """User-facing (Thai) error while running speed estimation."""


def resolve_classes(spec: str, names: dict):
    """Turn ``--classes`` into a set of class ids (None = every class) and a note.

    ``spec``: "" / "vehicles" (default: car, motorcycle, bus, truck if the model has them),
    "all", or a comma list of class ids and/or names.
    """
    spec = (spec or "vehicles").strip()
    lower = {str(n).strip().lower(): int(i) for i, n in names.items()}
    if spec.lower() == "all":
        return None, "นับทุกคลาสของโมเดล"
    if spec.lower() == "vehicles":
        ids = {lower[n] for n in VEHICLE_NAMES if n in lower}
        if not ids:
            return None, ("โมเดลไม่มีคลาสชื่อ car/motorcycle/bus/truck — ใช้ทุกคลาส "
                          "(ระบุเองได้ด้วย --classes)")
        return ids, "คลาสยานพาหนะ: " + ", ".join(names[i] for i in sorted(ids))
    ids = set()
    for part in (p.strip() for p in spec.split(",")):
        if not part:
            continue
        if part.lstrip("-").isdigit():
            i = int(part)
            if i not in names:
                raise SpeedRunError(f"โมเดลไม่มีคลาสรหัส {i} (มี 0–{max(names)})")
            ids.add(i)
        elif part.lower() in lower:
            ids.add(lower[part.lower()])
        else:
            raise SpeedRunError(f"โมเดลไม่มีคลาสชื่อ '{part}'")
    if not ids:
        raise SpeedRunError("--classes ว่าง")
    return ids, "คลาสที่เลือก: " + ", ".join(names[i] for i in sorted(ids))


def parse_source(source: str):
    """Camera index ("0") → int, otherwise the path/URL string."""
    s = str(source).strip()
    return int(s) if s.isdigit() else s


@dataclass
class RunConfig:
    conf: float = 0.3
    iou: float = 0.5
    imgsz: int = 640
    device: str = "auto"
    stride: int = 1                  # run detection on every N-th frame
    limit_kmh: Optional[float] = None
    zone_only: bool = False
    window_s: float = 0.8
    min_span_s: float = 0.4
    max_frames: int = 0              # 0 = whole video
    fps: float = 0.0                 # override the video's FPS (0 = from file)
    show: bool = False
    show_zone: bool = True
    title: str = ""


class _VideoOut:
    """cv2.VideoWriter that also works for non-ASCII output paths on Windows."""

    def __init__(self, path: str, fps: float, size):
        self.path = path
        self._tmp = None
        target = path
        if not path.isascii():
            # Write under an ASCII name (in the 8.3 short form of the target folder if possible,
            # else the temp folder) and move it to the real name when finished.
            ext = os.path.splitext(path)[1] or ".mp4"
            folder = windows_safe_path(os.path.dirname(os.path.abspath(path)))
            if not folder.isascii():
                folder = tempfile.gettempdir()
            self._tmp = target = os.path.join(folder, f"vmi_speed_{os.getpid()}_{id(self)}{ext}")
        fourcc = cv2.VideoWriter_fourcc(*("mp4v" if target.lower().endswith(".mp4") else "MJPG"))
        self.vw = cv2.VideoWriter(target, fourcc, max(1.0, fps), tuple(size))
        if not self.vw.isOpened():
            raise SpeedRunError(f"สร้างไฟล์วิดีโอผลลัพธ์ไม่ได้: {path} (ลองใช้นามสกุล .mp4 หรือ .avi)")

    def write(self, img):
        self.vw.write(img)

    def close(self):
        self.vw.release()
        if self._tmp:
            shutil.move(self._tmp, self.path)


def run_speed(adapter, source, calib: GroundCalibration, cfg: RunConfig,
              out_video: str = "", log_csv: str = "", summary_csv: str = "",
              class_spec: str = "vehicles",
              on_progress: Optional[Callable[[int, int, float], None]] = None,
              stop_flag: Optional[Callable[[], bool]] = None) -> dict:
    """Process ``source`` with an already-loaded ``adapter``. Returns a report dict."""
    if adapter.info is None:
        raise SpeedRunError("ยังไม่ได้โหลดโมเดล")
    names = adapter.info.classes.names
    class_ids, class_note = resolve_classes(class_spec, names)
    stride = max(1, int(cfg.stride))

    src = parse_source(source)
    live = isinstance(src, int) or "://" in str(src)
    if not live and not os.path.isfile(src):
        raise SpeedRunError(f"ไม่พบไฟล์วิดีโอ: {src}")
    cap = cv2.VideoCapture(src if live else windows_safe_path(src))
    if not cap.isOpened():
        raise SpeedRunError(f"เปิดแหล่งวิดีโอไม่ได้: {source}")
    ok, frame = cap.read()
    if not ok or frame is None:
        cap.release()
        raise SpeedRunError(f"อ่านเฟรมแรกไม่ได้: {source}")
    h, w = frame.shape[:2]
    calib = calib.for_frame_size(w, h)

    fps = float(cfg.fps or cap.get(cv2.CAP_PROP_FPS) or 0)
    if not live and not (1.0 <= fps <= 1000.0):
        cap.release()
        raise SpeedRunError("อ่าน FPS ของวิดีโอไม่ได้ — ระบุเองด้วย --fps (ความเร็วคำนวณจากเวลาระหว่างเฟรม)")
    total = int(cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0) if not live else 0
    if cfg.max_frames:
        total = min(total, cfg.max_frames) if total else cfg.max_frames

    settings = InferenceSettings(conf=cfg.conf, iou=cfg.iou, imgsz=cfg.imgsz, device=cfg.device)
    frames_per_s = fps if fps >= 1 else 25.0
    tracker = IoUTracker(max_age=max(stride * 2, int(math.ceil(1.0 * frames_per_s))), min_hits=3)
    est = SpeedEstimator(calib, window_s=cfg.window_s, min_span_s=cfg.min_span_s,
                         limit_kmh=cfg.limit_kmh, zone_only=cfg.zone_only)

    writer = _VideoOut(out_video, (fps or 25.0) / stride, (w, h)) if out_video else None
    log_f = open(log_csv, "w", newline="", encoding="utf-8-sig") if log_csv else None
    log_w = csv.DictWriter(log_f, LOG_FIELDS) if log_f else None
    if log_w:
        log_w.writeheader()

    report = {"source": str(source), "frame_size": [w, h], "fps": fps, "stride": stride,
              "calibration": calib.to_dict(), "classes": class_note, "frames_read": 0,
              "frames_processed": 0, "stopped_by_user": False}
    t_start = time.time()
    t0_live = time.monotonic()
    infer_ms = 0.0
    frame_idx = 0
    try:
        while ok and frame is not None:
            if cfg.max_frames and frame_idx >= cfg.max_frames:
                break
            if stop_flag and stop_flag():
                report["stopped_by_user"] = True
                break
            if frame_idx % stride == 0:
                t = (time.monotonic() - t0_live) if live else frame_idx / fps
                ti = time.perf_counter()
                dets = adapter.predict(frame, settings)
                infer_ms += (time.perf_counter() - ti) * 1000
                if class_ids is not None:
                    dets = [d for d in dets if d.class_id in class_ids]
                readings = []
                for track, det in tracker.update(dets, frame_idx):
                    cid = track.class_id
                    readings.append(est.update(track.track_id, cid, names.get(cid, f"class_{cid}"),
                                               det.box, det.confidence, t, frame_idx, (w, h)))
                est.prune(tr.track_id for tr in tracker.tracks)
                if log_w:
                    for r in readings:
                        log_w.writerow({
                            "frame": frame_idx, "time_s": round(t, 4), "track_id": r.track_id,
                            "class": r.class_name, "confidence": round(r.confidence, 3),
                            "x1": round(r.box[0], 1), "y1": round(r.box[1], 1),
                            "x2": round(r.box[2], 1), "y2": round(r.box[3], 1),
                            "anchor_x": round(r.anchor_px[0], 1), "anchor_y": round(r.anchor_px[1], 1),
                            "ground_x_m": round(r.ground_m[0], 3) if r.ground_m else "",
                            "ground_y_m": round(r.ground_m[1], 3) if r.ground_m else "",
                            "speed_kmh": round(r.speed_kmh, 2) if r.speed_kmh is not None else "",
                            "status": r.status, "over_limit": int(r.over_limit)})
                if writer or cfg.show:
                    vis = draw_frame(frame, readings, calib, t, cfg.limit_kmh, cfg.show_zone, cfg.title)
                    if writer:
                        writer.write(vis)
                    if cfg.show:
                        cv2.imshow("Vehicle speed (q = stop)", vis)
                        if (cv2.waitKey(1) & 0xFF) in (ord("q"), 27):
                            report["stopped_by_user"] = True
                            break
                report["frames_processed"] += 1
                if on_progress:
                    on_progress(frame_idx + 1, total, t)
            frame_idx += 1
            ok, frame = cap.read()
    except KeyboardInterrupt:
        report["stopped_by_user"] = True
    finally:
        report["frames_read"] = frame_idx
        cap.release()
        if writer:
            writer.close()
        if log_f:
            log_f.close()
        if cfg.show:
            cv2.destroyAllWindows()

    rows = est.summary_rows()
    if summary_csv:
        with open(summary_csv, "w", newline="", encoding="utf-8-sig") as f:
            sw = csv.DictWriter(f, SUMMARY_FIELDS)
            sw.writeheader()
            sw.writerows(rows)
    measured = [r for r in rows if r["measurements"]]
    elapsed = time.time() - t_start
    report.update(
        vehicles_tracked=len(rows), vehicles_measured=len(measured),
        over_limit=sum(r["over_limit"] for r in rows),
        elapsed_s=round(elapsed, 2),
        processing_fps=round(report["frames_processed"] / elapsed, 2) if elapsed > 0 else 0,
        mean_inference_ms=round(infer_ms / max(1, report["frames_processed"]), 1),
        outputs={"video": out_video, "log_csv": log_csv, "summary_csv": summary_csv},
        vehicles=measured)
    return report
