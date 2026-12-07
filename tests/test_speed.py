"""Vehicle speed estimation: calibration maths, tracker, estimator and the full run.

Ground truth comes from synthetic scenes: a virtual camera looks at a road
plane, vehicles move at known speeds and their boxes are projected into the
image (with pixel noise). No real model is needed; the end-to-end test uses a
fake adapter that finds bright rectangles in a generated video.
"""
import csv
import json
import os

import cv2
import numpy as np
import pytest

from vmi.adapters.base import ModelAdapter, ModelInfo
from vmi.core.classes import ClassRegistry
from vmi.core.types import AdapterCapabilities, Detection, ModelIdentity
from vmi.speed.calibration import CalibrationError, GroundCalibration
from vmi.speed.estimator import STATUS_EDGE, STATUS_OK, STATUS_WARMING, SpeedEstimator
from vmi.speed.render import draw_frame, draw_ground_grid
from vmi.speed.runner import RunConfig, SpeedRunError, resolve_classes, run_speed
from vmi.speed.tracker import IoUTracker

# A tilted camera: ground rectangle 7 m × 20 m appears as this trapezoid in a 1280×720 frame.
QUAD = [(400, 600), (880, 600), (720, 250), (560, 250)]
SIZE = (1280, 720)


def tilted():
    return GroundCalibration.from_points(QUAD, 7.0, 20.0, SIZE)


def ground_to_image(calib, pts):
    Hinv = np.linalg.inv(calib._homography())
    p = np.hstack([np.asarray(pts, float), np.ones((len(pts), 1))]) @ Hinv.T
    return p[:, :2] / p[:, 2:3]


def vehicle_box(calib, x_m, y_m, width_m=1.8, height_px_per_m=None):
    """Box whose bottom centre is at ground (x_m, y_m); width follows the perspective."""
    left, right = ground_to_image(calib, [[x_m - width_m / 2, y_m], [x_m + width_m / 2, y_m]])
    w = right[0] - left[0]
    bx, by = (left + right) / 2
    return (bx - w / 2, by - 0.8 * w, bx + w / 2, by)


# ------------------------------------------------------------------ calibration
def test_homography_maps_marked_rectangle_to_metres():
    c = tilted()
    g, ok = c.to_ground(QUAD)
    assert ok.all()
    assert np.allclose(g, [[0, 0], [7, 0], [7, 20], [0, 20]], atol=1e-6)
    # far points are further apart in metres per pixel than near points
    near = c.to_ground([(600, 590), (600, 580)])[0]
    far = c.to_ground([(640, 260), (640, 250)])[0]
    assert abs(far[1, 1] - far[0, 1]) > 3 * abs(near[1, 1] - near[0, 1])


def test_points_beyond_horizon_are_invalid():
    c = tilted()
    _, ok = c.to_ground([(640, 400), (640, -2000)])
    assert ok.tolist() == [True, False]


@pytest.mark.parametrize("pts,w,l", [
    (QUAD[:3], 7, 20),                                     # 3 points
    ([QUAD[0], QUAD[2], QUAD[1], QUAD[3]], 7, 20),         # crossed (bow-tie)
    (QUAD, 0, 20),                                         # no width
    ([(10, 10), (12, 10), (12, 12), (10, 12)], 7, 20),     # tiny area
])
def test_bad_calibrations_are_rejected(pts, w, l):
    with pytest.raises(CalibrationError):
        GroundCalibration.from_points(pts, w, l, SIZE)


def test_calibration_json_roundtrip_and_resize(tmp_path):
    c = tilted()
    p = tmp_path / "คาลิเบรต.json"
    c.save(str(p))
    c2 = GroundCalibration.load(str(p))
    assert c2.to_dict() == c.to_dict()
    half = c2.for_frame_size(640, 360)
    g_full = c.to_ground([(640, 400)])[0]
    g_half = half.to_ground([(320, 200)])[0]
    assert np.allclose(g_full, g_half, atol=1e-6)
    with pytest.raises(CalibrationError):
        c2.for_frame_size(640, 640)                      # other aspect ratio
    with pytest.raises(CalibrationError):
        GroundCalibration.from_dict({"mode": "homography", "image_size": [1, 1]})


def test_scale_mode_and_reference():
    c = GroundCalibration.from_reference(200, 4.5, SIZE)
    assert c.mode == "scale" and c.anchor == "center"
    g, ok = c.to_ground([(200, 0)])
    assert ok.all() and np.isclose(g[0, 0], 4.5)
    assert np.isclose(c.for_frame_size(640, 360).meters_per_pixel, 2 * c.meters_per_pixel)


# ------------------------------------------------------------------ tracker
def _det(box, cls=2, conf=0.9):
    return Detection(0, cls, conf, tuple(float(v) for v in box))


def test_tracker_keeps_ids_through_motion_and_short_gaps():
    tr = IoUTracker(min_hits=3, max_age=5)
    seen = {}
    for f in range(40):
        dets = [_det((100 + 12 * f, 100, 160 + 12 * f, 140)),       # moves right fast
                _det((600, 300 - 6 * f, 700, 380 - 6 * f))]        # moves up
        if 20 <= f < 23:
            dets = dets[1:]                                          # first one missed 3 frames
        for t, d in tr.update(dets, f):
            seen.setdefault(round(d.box[1]) == 100, set()).add(t.track_id)
    assert seen[True] == {1} and seen[False] == {2}


def test_tracker_needs_min_hits_and_drops_old_tracks():
    tr = IoUTracker(min_hits=3, max_age=2)
    assert tr.update([_det((0, 0, 10, 10))], 0) == []
    assert tr.update([_det((1, 0, 11, 10))], 1) == []
    assert len(tr.update([_det((2, 0, 12, 10))], 2)) == 1
    tr.update([], 5)
    assert tr.tracks == []


# ------------------------------------------------------------------ estimator
def _drive(calib, speed_kmh, fps=30.0, seconds=2.0, noise_px=0.0, lane_x=3.5, seed=0):
    rng = np.random.default_rng(seed)
    est = SpeedEstimator(calib, window_s=0.8, min_span_s=0.4)
    v = speed_kmh / 3.6
    readings = []
    for i in range(int(seconds * fps)):
        t = i / fps
        box = np.array(vehicle_box(calib, lane_x, 2 + v * t)) + rng.normal(0, noise_px, 4)
        readings.append(est.update(1, 2, "car", box, 0.9, t, i, SIZE))
    return est, readings


@pytest.mark.parametrize("kmh", [20, 60, 120])
def test_speed_is_accurate_on_a_tilted_camera(kmh):
    est, rs = _drive(tilted(), kmh, seconds=20 / (kmh / 3.6) * 0.8 if kmh > 36 else 2.0)
    ok = [r.speed_kmh for r in rs if r.status == STATUS_OK]
    assert ok, [r.status for r in rs]
    assert abs(ok[-1] - kmh) / kmh < 0.01
    assert rs[0].status == STATUS_WARMING


def test_speed_with_pixel_noise_stays_within_five_percent():
    est, rs = _drive(tilted(), 90, seconds=0.75, noise_px=1.0)
    ok = [r.speed_kmh for r in rs if r.status == STATUS_OK]
    assert len(ok) > 5
    assert abs(np.median(ok) - 90) / 90 < 0.05
    row = est.summary_rows()[0]
    assert row["measurements"] == len(ok) and row["class"] == "car"


def test_box_on_frame_edge_is_not_measured():
    est = SpeedEstimator(tilted())
    r = est.update(1, 2, "car", (500, 600, 600, SIZE[1] - 1), 0.9, 0.0, 0, SIZE)
    assert r.status == STATUS_EDGE and r.speed_kmh is None


def test_limit_and_id_switch_reset():
    c = GroundCalibration.from_scale(0.05, SIZE)
    est = SpeedEstimator(c, limit_kmh=50)
    for i in range(20):                                     # 30 px/frame * 0.05 m * 30 fps = 45 m/s
        x = 100 + 10 * i
        r = est.update(1, 2, "car", (x, 300, x + 80, 340), 0.9, i / 30, i, SIZE)
    assert r.status == STATUS_OK and abs(r.speed_kmh - 54) < 0.5 and r.over_limit
    assert est.summary_rows()[0]["over_limit"] == 1
    # jump of 600 px in one frame = 3240 km/h: history restarts instead of a fake speed
    r = est.update(1, 2, "car", (900, 300, 980, 340), 0.9, 20 / 30, 20, SIZE)
    assert r.status == STATUS_WARMING


# ------------------------------------------------------------------ classes
def test_resolve_classes():
    coco = {0: "person", 1: "bicycle", 2: "car", 3: "motorcycle", 5: "bus", 7: "truck"}
    ids, _ = resolve_classes("vehicles", coco)
    assert ids == {2, 3, 5, 7}
    assert resolve_classes("all", coco)[0] is None
    assert resolve_classes("car, 1", coco)[0] == {1, 2}
    assert resolve_classes("vehicles", {0: "รถยนต์"})[0] is None       # custom model: all classes
    with pytest.raises(SpeedRunError):
        resolve_classes("boat", coco)


# ------------------------------------------------------------------ end to end
class BlobAdapter(ModelAdapter):
    """Finds bright rectangles: a stand-in detector with exact boxes."""
    key = "blob"

    def __init__(self):
        super().__init__()
        self.info = ModelInfo(ModelIdentity("blob", "/blob", "0" * 64, "blob", ".x"),
                              AdapterCapabilities("detect", (".x",), False),
                              ClassRegistry({0: "person", 2: "car"}, "model"), "cpu", True, "-")

    def load(self, path, device="auto"):
        return self.info

    def predict(self, image, settings):
        mask = (image[:, :, 1] > 128).astype(np.uint8)
        n, _, stats, _ = cv2.connectedComponentsWithStats(mask)
        return [Detection(i - 1, 2, 0.9, (float(x), float(y), float(x + w), float(y + h)))
                for i, (x, y, w, h, a) in enumerate(stats) if i and a > 50]


def make_traffic(path, fps=25.0, n=75, mpp=0.05, speeds=(36.0, 72.0)):
    """Top-down scene: rectangles 4.5 m long moving right at ``speeds`` km/h."""
    w, h = 640, 240
    vw = cv2.VideoWriter(path, cv2.VideoWriter_fourcc(*"MJPG"), fps, (w, h))
    assert vw.isOpened()
    for i in range(n):
        f = np.full((h, w, 3), 30, np.uint8)
        for lane, kmh in enumerate(speeds):
            x = 20 + (kmh / 3.6) * (i / fps) / mpp
            y = 40 + lane * 100
            cv2.rectangle(f, (int(round(x)), y), (int(round(x + 4.5 / mpp)), y + 36), (255, 255, 255), -1)
        vw.write(f)
    vw.release()


def test_run_speed_end_to_end(tmp_path):
    video = str(tmp_path / "ถนน.avi")
    make_traffic(video)
    calib = GroundCalibration.from_scale(0.05, (640, 240))
    out = str(tmp_path / "ผล.avi")
    log_csv, summary = str(tmp_path / "log.csv"), str(tmp_path / "summary.csv")
    rep = run_speed(BlobAdapter(), video, calib, RunConfig(limit_kmh=50), out, log_csv, summary)
    assert rep["frames_processed"] == 75 and rep["vehicles_measured"] == 2
    with open(summary, encoding="utf-8-sig") as f:
        rows = list(csv.DictReader(f))
    got = sorted(float(r["median_kmh"]) for r in rows if r["median_kmh"])
    assert abs(got[0] - 36) < 1.0 and abs(got[1] - 72) < 1.5
    assert sorted(int(r["over_limit"]) for r in rows) == [0, 1]
    with open(log_csv, encoding="utf-8-sig") as f:
        log_rows = list(csv.DictReader(f))
    assert {"edge", "ok", "warming"} <= {r["status"] for r in log_rows}
    cap = cv2.VideoCapture(out)
    assert int(cap.get(cv2.CAP_PROP_FRAME_COUNT)) == 75
    cap.release()
    json.dumps(rep)                                          # report is JSON-serialisable


def test_stride_skips_frames_but_keeps_speed(tmp_path):
    video = str(tmp_path / "v.avi")
    make_traffic(video, n=100, speeds=(54.0,))
    calib = GroundCalibration.from_scale(0.05, (640, 240))
    rep = run_speed(BlobAdapter(), video, calib, RunConfig(stride=2), "", "", "")
    assert rep["frames_processed"] == 50
    v = rep["vehicles"][0]
    assert abs(float(v["median_kmh"]) - 54) < 1.5


def test_render_and_grid_do_not_fail():
    c = tilted()
    img = np.zeros((SIZE[1], SIZE[0], 3), np.uint8)
    draw_ground_grid(img, c, 2.0)
    assert img.any()
    est, rs = _drive(c, 80, seconds=0.6)
    out = draw_frame(img, rs[-1:], c, 1.0, limit_kmh=60, title="test")
    assert out.shape == img.shape


def test_cli_calibrate_with_points(tmp_path):
    from vmi.speed.cli import main
    img = str(tmp_path / "frame.png")
    cv2.imwrite(img, np.zeros((SIZE[1], SIZE[0], 3), np.uint8))
    out = str(tmp_path / "calib.json")
    pts = ";".join(f"{x},{y}" for x, y in QUAD)
    assert main(["calibrate", "--source", img, "--points", pts, "--width-m", "7", "--length-m", "20",
                 "--out", out, "--preview", str(tmp_path / "p.png")]) == 0
    assert GroundCalibration.load(out).to_dict() == tilted().to_dict()
    assert os.path.isfile(tmp_path / "p.png")
