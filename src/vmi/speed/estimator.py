"""Speed of tracked vehicles on the calibrated road plane.

For every confirmed track the anchor point of its box (bottom centre for tilted
cameras, centre for top-down cameras) is mapped to metres. The speed is the
slope of a least-squares line through the positions of the last ``window_s``
seconds, then smoothed per vehicle. Measurements are skipped while the box
touches the frame border (a cut-off box moves differently from the vehicle)
and tracks are reset when a jump would mean an impossible speed (ID switch).
"""
from __future__ import annotations

import statistics
from collections import deque
from dataclasses import dataclass, field
from typing import Optional

import numpy as np

from .calibration import GroundCalibration

STATUS_OK = "ok"              # speed measured in this frame
STATUS_WARMING = "warming"    # not enough history yet
STATUS_EDGE = "edge"          # box touches the frame border
STATUS_OUTSIDE = "outside"    # outside the calibrated area (zone_only)
STATUS_HORIZON = "horizon"    # point has no position on the road plane


@dataclass
class SpeedReading:
    track_id: int
    class_id: int
    class_name: str
    box: tuple
    confidence: float
    anchor_px: tuple
    ground_m: Optional[tuple]
    speed_kmh: Optional[float]          # smoothed speed (last known value if not measured now)
    status: str
    over_limit: bool = False

    @property
    def measured(self) -> bool:
        return self.status == STATUS_OK


@dataclass
class VehicleStats:
    track_id: int
    class_votes: dict = field(default_factory=dict)
    first_time: float = 0.0
    last_time: float = 0.0
    first_frame: int = 0
    last_frame: int = 0
    speeds: list = field(default_factory=list)       # smoothed speeds of measured frames
    over_limit: bool = False

    @property
    def class_name(self) -> str:
        return max(self.class_votes.items(), key=lambda kv: kv[1])[0] if self.class_votes else ""

    def row(self) -> dict:
        s = self.speeds
        return {
            "track_id": self.track_id,
            "class": self.class_name,
            "first_time_s": round(self.first_time, 3),
            "last_time_s": round(self.last_time, 3),
            "first_frame": self.first_frame,
            "last_frame": self.last_frame,
            "measurements": len(s),
            "avg_kmh": round(sum(s) / len(s), 1) if s else "",
            "median_kmh": round(statistics.median(s), 1) if s else "",
            "max_kmh": round(max(s), 1) if s else "",
            "over_limit": int(self.over_limit),
        }


class _History:
    __slots__ = ("samples", "speed")

    def __init__(self):
        self.samples = deque()       # (t, X, Y)
        self.speed = None            # smoothed km/h


def _fit_speed(samples) -> float:
    a = np.asarray(samples, dtype=np.float64)
    t = a[:, 0] - a[:, 0].mean()
    den = float(np.dot(t, t))
    if den <= 0:
        return 0.0
    vx = float(np.dot(t, a[:, 1] - a[:, 1].mean())) / den
    vy = float(np.dot(t, a[:, 2] - a[:, 2].mean())) / den
    return float(np.hypot(vx, vy)) * 3.6


class SpeedEstimator:
    def __init__(self, calib: GroundCalibration, window_s: float = 0.8, min_span_s: float = 0.4,
                 min_samples: int = 3, smoothing: float = 0.35, max_kmh: float = 250.0,
                 limit_kmh: Optional[float] = None, zone_only: bool = False, edge_margin: int = 3):
        if window_s <= 0 or min_span_s <= 0 or min_span_s > window_s:
            raise ValueError("ต้องได้ 0 < min_span_s ≤ window_s")
        self.calib = calib
        self.window_s = window_s
        self.min_span_s = min_span_s
        self.min_samples = max(2, int(min_samples))
        self.smoothing = float(np.clip(smoothing, 0.01, 1.0))
        self.max_kmh = max_kmh
        self.limit_kmh = limit_kmh
        self.zone_only = zone_only
        self.edge_margin = edge_margin
        self._hist: dict = {}
        self.stats: dict = {}

    def _touches_edge(self, box, frame_size) -> bool:
        w, h = frame_size
        m = self.edge_margin
        x1, y1, x2, y2 = box
        return x1 <= m or y1 <= m or x2 >= w - 1 - m or y2 >= h - 1 - m

    def update(self, track_id: int, class_id: int, class_name: str, box, confidence: float,
               t: float, frame_id: int, frame_size) -> SpeedReading:
        """Add one observation of a confirmed track at time ``t`` (seconds)."""
        box = tuple(float(v) for v in box)
        h = self._hist.setdefault(track_id, _History())
        st = self.stats.get(track_id)
        if st is None:
            st = self.stats[track_id] = VehicleStats(track_id, first_time=t, first_frame=frame_id)
        st.last_time, st.last_frame = t, frame_id
        st.class_votes[class_name] = st.class_votes.get(class_name, 0) + 1

        anchor = self.calib.anchor_point(box)
        ground, valid = self.calib.to_ground([anchor])
        g = tuple(map(float, ground[0])) if valid[0] else None
        status = STATUS_OK
        if not valid[0]:
            status = STATUS_HORIZON
        elif self._touches_edge(box, frame_size):
            status = STATUS_EDGE
        elif self.zone_only and not self.calib.contains(anchor):
            status = STATUS_OUTSIDE
        if status != STATUS_OK:
            h.samples.clear()          # do not bridge over unreliable positions
            return self._reading(track_id, class_id, class_name, box, confidence, anchor, g, h, status)

        s = h.samples
        if s:
            dt = t - s[-1][0]
            if dt <= 0:                # same timestamp twice: ignore the sample
                return self._reading(track_id, class_id, class_name, box, confidence, anchor, g, h,
                                     STATUS_WARMING if h.speed is None else STATUS_OK)
            jump_kmh = np.hypot(g[0] - s[-1][1], g[1] - s[-1][2]) / dt * 3.6
            if jump_kmh > self.max_kmh * 1.5:    # tracker swapped vehicles
                s.clear()
        s.append((t, g[0], g[1]))
        while s and t - s[0][0] > self.window_s:
            s.popleft()
        if len(s) < self.min_samples or s[-1][0] - s[0][0] < self.min_span_s - 1e-9:
            return self._reading(track_id, class_id, class_name, box, confidence, anchor, g, h,
                                 STATUS_WARMING)
        v = _fit_speed(s)
        if v > self.max_kmh:
            s.clear()
            return self._reading(track_id, class_id, class_name, box, confidence, anchor, g, h,
                                 STATUS_WARMING)
        h.speed = v if h.speed is None else h.speed + self.smoothing * (v - h.speed)
        st.speeds.append(h.speed)
        r = self._reading(track_id, class_id, class_name, box, confidence, anchor, g, h, STATUS_OK)
        if r.over_limit:
            st.over_limit = True
        return r

    def _reading(self, track_id, class_id, class_name, box, conf, anchor, g, h, status) -> SpeedReading:
        over = (self.limit_kmh is not None and h.speed is not None and h.speed > self.limit_kmh)
        return SpeedReading(track_id, int(class_id), class_name, box, float(conf),
                            tuple(map(float, anchor)), g, h.speed, status, over)

    def prune(self, alive_track_ids):
        """Forget the position history of tracks that no longer exist (stats are kept)."""
        alive = set(alive_track_ids)
        for k in [k for k in self._hist if k not in alive]:
            del self._hist[k]

    def summary_rows(self) -> list:
        return [st.row() for _, st in sorted(self.stats.items())]
