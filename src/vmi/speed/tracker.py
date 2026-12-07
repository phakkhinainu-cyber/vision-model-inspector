"""Small multi-object tracker (SORT-style, no extra dependencies).

Gives every vehicle a stable ID across frames so its motion can be measured.
Boxes are predicted with a constant-velocity model, matched to the new
detections by IoU (Hungarian assignment via SciPy when available, otherwise
greedy), then by centre distance for fast objects whose boxes no longer
overlap. It works with detections from any adapter (.pt or .onnx).
"""
from __future__ import annotations

from collections import Counter
from dataclasses import dataclass, field

import numpy as np

from ..core.imageops import box_iou

try:  # SciPy is a dependency of Ultralytics; fall back to greedy matching without it.
    from scipy.optimize import linear_sum_assignment as _lsa
except Exception:  # pragma: no cover
    _lsa = None


@dataclass
class Track:
    track_id: int
    box: np.ndarray                      # last observed box (x1, y1, x2, y2)
    last_frame: int
    confidence: float
    velocity: np.ndarray = field(default_factory=lambda: np.zeros(4))   # per frame
    hits: int = 1
    confirmed: bool = False
    class_votes: Counter = field(default_factory=Counter)

    @property
    def class_id(self) -> int:
        return self.class_votes.most_common(1)[0][0]

    def predict(self, frame_id: int) -> np.ndarray:
        return self.box + self.velocity * (frame_id - self.last_frame)


def _greedy(cost: np.ndarray, max_cost: float) -> list:
    pairs, used_r, used_c = [], set(), set()
    for flat in np.argsort(cost, axis=None):
        r, c = np.unravel_index(flat, cost.shape)
        if cost[r, c] > max_cost:
            break
        if r in used_r or c in used_c:
            continue
        used_r.add(r)
        used_c.add(c)
        pairs.append((int(r), int(c)))
    return pairs


def _assign(cost: np.ndarray, max_cost: float) -> list:
    if cost.size == 0:
        return []
    if _lsa is None:
        return _greedy(cost, max_cost)
    rows, cols = _lsa(cost)
    return [(int(r), int(c)) for r, c in zip(rows, cols) if cost[r, c] <= max_cost]


class IoUTracker:
    def __init__(self, iou_threshold: float = 0.25, max_center_dist: float = 0.6,
                 max_age: int = 15, min_hits: int = 3, velocity_smoothing: float = 0.5):
        """
        iou_threshold     minimum IoU between a predicted track box and a detection
        max_center_dist   second pass: centre distance / box diagonal allowed
        max_age           frames a track survives without a matching detection
        min_hits          detections needed before a track is reported (removes flicker)
        """
        self.iou_threshold = iou_threshold
        self.max_center_dist = max_center_dist
        self.max_age = max_age
        self.min_hits = min_hits
        self.alpha = velocity_smoothing
        self.tracks: list = []
        self._next_id = 1

    def reset(self):
        self.tracks.clear()
        self._next_id = 1

    def update(self, detections, frame_id: int) -> list:
        """Feed the detections of one frame. Returns ``[(Track, Detection)]`` for
        confirmed tracks that were matched in this frame."""
        dets = list(detections)
        boxes = np.array([d.box for d in dets], dtype=np.float64).reshape(-1, 4)
        preds = np.array([t.predict(frame_id) for t in self.tracks], dtype=np.float64).reshape(-1, 4)

        matches = []
        free_t, free_d = list(range(len(self.tracks))), list(range(len(dets)))
        if len(preds) and len(boxes):
            # 1) IoU
            cost = 1.0 - box_iou(preds, boxes)
            matches = _assign(cost, 1.0 - self.iou_threshold)
            free_t = [i for i in free_t if i not in {m[0] for m in matches}]
            free_d = [j for j in free_d if j not in {m[1] for m in matches}]
            # 2) centre distance for fast / small objects
            if free_t and free_d:
                pc = (preds[free_t, :2] + preds[free_t, 2:]) / 2
                dc = (boxes[free_d, :2] + boxes[free_d, 2:]) / 2
                diag = np.hypot(preds[free_t, 2] - preds[free_t, 0], preds[free_t, 3] - preds[free_t, 1])
                dist = np.linalg.norm(pc[:, None, :] - dc[None, :, :], axis=2) / np.maximum(diag, 1)[:, None]
                extra = _assign(dist, self.max_center_dist)
                extra = [(free_t[r], free_d[c]) for r, c in extra]
                matches += extra
                free_t = [i for i in free_t if i not in {m[0] for m in extra}]
                free_d = [j for j in free_d if j not in {m[1] for m in extra}]

        out = []
        for ti, di in matches:
            t, d = self.tracks[ti], dets[di]
            dt = max(1, frame_id - t.last_frame)
            new_box = boxes[di]
            t.velocity = self.alpha * (new_box - t.box) / dt + (1 - self.alpha) * t.velocity
            t.box = new_box
            t.last_frame = frame_id
            t.confidence = float(d.confidence)
            t.hits += 1
            t.class_votes[int(d.class_id)] += 1
            if t.hits >= self.min_hits:
                t.confirmed = True
            if t.confirmed:
                out.append((t, d))
        for di in free_d:
            d = dets[di]
            t = Track(self._next_id, boxes[di].copy(), frame_id, float(d.confidence))
            t.class_votes[int(d.class_id)] += 1
            if self.min_hits <= 1:
                t.confirmed = True
                out.append((t, d))
            self._next_id += 1
            self.tracks.append(t)
        self.tracks = [t for t in self.tracks if frame_id - t.last_frame <= self.max_age]
        return out
