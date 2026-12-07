"""Command line for vehicle speed estimation.

    python -m vmi.speed calibrate --source traffic.mp4 --width-m 7.5 --length-m 24 --out calib.json
    python -m vmi.speed run --model yolo11n.pt --source traffic.mp4 --calib calib.json --limit 80

See docs/SPEED_TH.md for how to calibrate and how accurate the result is.
"""
from __future__ import annotations

import argparse
import json
import os
import sys
import time

USAGE_TH = """\
วัดความเร็วยานพาหนะจากวิดีโอ (YOLO + tracking + คาลิเบรตพื้นถนน)

ขั้นตอน:
  1) คาลิเบรต: มาร์ก 4 มุมของสี่เหลี่ยมบนถนนที่รู้ขนาดจริง
     python -m vmi.speed calibrate --source traffic.mp4 --width-m 7.5 --length-m 24 --out calib.json
  2) วัดความเร็ว:
     python -m vmi.speed run --model yolo11n.pt --source traffic.mp4 --calib calib.json --limit 80
ดูรายละเอียดใน docs/SPEED_TH.md
"""


def _stdout_safe():
    for s in (sys.stdout, sys.stderr):
        try:
            s.reconfigure(errors="replace")
        except Exception:
            pass


def _parse_points(text: str) -> list:
    pts = []
    for part in text.replace(" ", "").split(";"):
        if part:
            x, y = part.split(",")
            pts.append([float(x), float(y)])
    if len(pts) != 4:
        raise ValueError("ต้องมี 4 จุดในรูปแบบ \"x1,y1;x2,y2;x3,y3;x4,y4\"")
    return pts


def _read_frame(source: str, frame_no: int = 0):
    import cv2

    from ..core.imageops import IMAGE_EXTS, imread_unicode
    from ..sources.opencv_source import windows_safe_path
    from .runner import parse_source
    if isinstance(source, str) and source.lower().endswith(IMAGE_EXTS):
        return imread_unicode(source)
    src = parse_source(source)
    cap = cv2.VideoCapture(src if not isinstance(src, str) or "://" in src else windows_safe_path(src))
    if not cap.isOpened():
        raise SystemExit(f"เปิดแหล่งวิดีโอไม่ได้: {source}")
    if frame_no > 0:
        cap.set(cv2.CAP_PROP_POS_FRAMES, frame_no)
    ok, frame = cap.read()
    cap.release()
    if not ok:
        raise SystemExit(f"อ่านเฟรมที่ {frame_no} ไม่ได้: {source}")
    return frame


def pick_points_interactive(frame) -> list:
    """Let the user click 4 road points in an OpenCV window. Returns [] if cancelled."""
    import cv2
    h, w = frame.shape[:2]
    k = min(1.0, 1400 / w, 850 / h)
    base = cv2.resize(frame, (int(w * k), int(h * k))) if k < 1 else frame.copy()
    pts = []
    win = "Calibrate: click P1..P4 | Enter=save  Backspace=undo  Esc=cancel"

    def on_mouse(event, x, y, flags, param):
        if event == cv2.EVENT_LBUTTONDOWN and len(pts) < 4:
            pts.append([x / k, y / k])

    cv2.namedWindow(win, cv2.WINDOW_AUTOSIZE)
    cv2.setMouseCallback(win, on_mouse)
    hint = ["P1 -> P2 = width (across the road)", "P2 -> P3 = length (along the road)",
            "P3 -> P4 -> back to P1: same rectangle"]
    while True:
        img = base.copy()
        for i, line in enumerate(hint):
            cv2.putText(img, line, (10, 24 + 22 * i), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 0, 0), 3, cv2.LINE_AA)
            cv2.putText(img, line, (10, 24 + 22 * i), cv2.FONT_HERSHEY_SIMPLEX, 0.6, (0, 230, 255), 1, cv2.LINE_AA)
        disp = [(int(round(x * k)), int(round(y * k))) for x, y in pts]
        for i, p in enumerate(disp):
            cv2.circle(img, p, 5, (0, 190, 255), -1, cv2.LINE_AA)
            cv2.putText(img, f"P{i + 1}", (p[0] + 6, p[1] - 6), cv2.FONT_HERSHEY_SIMPLEX, 0.6,
                        (0, 190, 255), 2, cv2.LINE_AA)
            if i:
                cv2.line(img, disp[i - 1], p, (0, 190, 255), 2, cv2.LINE_AA)
        if len(disp) == 4:
            cv2.line(img, disp[3], disp[0], (0, 190, 255), 2, cv2.LINE_AA)
        cv2.imshow(win, img)
        key = cv2.waitKey(30) & 0xFF
        if key in (13, 10, 32) and len(pts) == 4:
            break
        if key in (8, 127, ord("u")) and pts:
            pts.pop()
        if key == 27:
            pts = []
            break
        try:
            if cv2.getWindowProperty(win, cv2.WND_PROP_VISIBLE) < 1:
                pts = [] if len(pts) < 4 else pts
                break
        except cv2.error:
            break
    cv2.destroyWindow(win)
    return pts


def _calibration_from_args(a, image_size):
    from .calibration import GroundCalibration
    anchor = a.anchor
    if a.calib:
        c = GroundCalibration.load(a.calib)
        if anchor:
            c.anchor = anchor
            c.validate()
        return c
    if a.mpp:
        return GroundCalibration.from_scale(a.mpp, image_size, anchor or "center")
    if a.ref_pixels and a.ref_meters:
        return GroundCalibration.from_reference(a.ref_pixels, a.ref_meters, image_size, anchor or "center")
    raise SystemExit("ต้องระบุการคาลิเบรต: --calib calib.json (แนะนำ) หรือ --mpp / --ref-pixels + --ref-meters")


def cmd_calibrate(a) -> int:
    import cv2

    from ..core.imageops import imwrite_unicode
    from .calibration import GroundCalibration
    from .render import draw_ground_grid, draw_zone
    frame = _read_frame(a.source, a.frame)
    h, w = frame.shape[:2]
    if a.mpp or (a.ref_pixels and a.ref_meters):
        calib = _calibration_from_args(argparse.Namespace(calib="", mpp=a.mpp, ref_pixels=a.ref_pixels,
                                                          ref_meters=a.ref_meters, anchor=a.anchor),
                                       (w, h))
    else:
        if not (a.width_m and a.length_m):
            raise SystemExit("ต้องระบุ --width-m และ --length-m (ขนาดจริงของสี่เหลี่ยมที่มาร์ก หน่วยเมตร)")
        pts = _parse_points(a.points) if a.points else pick_points_interactive(frame)
        if not pts:
            print("ยกเลิกการคาลิเบรต")
            return 1
        calib = GroundCalibration.from_points(pts, a.width_m, a.length_m, (w, h), a.anchor or "bottom",
                                              a.note)
    calib.note = a.note or calib.note
    calib.save(a.out)
    print(f"บันทึกคาลิเบรตแล้ว: {a.out}\n  {calib.describe_th()}")
    if a.preview:
        vis = frame.copy()
        draw_ground_grid(vis, calib, a.grid_m)
        draw_zone(vis, calib)
        cv2.putText(vis, f"grid = {a.grid_m:g} m", (10, h - 12), cv2.FONT_HERSHEY_SIMPLEX, 0.6,
                    (0, 190, 255), 2, cv2.LINE_AA)
        imwrite_unicode(a.preview, vis)
        print(f"ภาพตรวจสอบ (เส้นกริดบนพื้นถนน): {a.preview}")
    return 0


def _default_outputs(source: str, a):
    from ..core.export import unique_path
    from .runner import parse_source
    src = parse_source(source)
    if isinstance(src, str) and "://" not in src:
        base = os.path.splitext(os.path.abspath(src))[0]
    else:
        base = os.path.abspath(time.strftime("speed_%Y%m%d_%H%M%S"))
    out = a.out or ("" if a.no_video else unique_path(base + "_speed.mp4"))
    log_csv = a.csv or unique_path(base + "_speed_log.csv")
    summary = a.summary or unique_path(base + "_speed_summary.csv")
    return out, log_csv, summary


def cmd_run(a) -> int:
    from ..adapters.base import ModelLoadError
    from ..adapters.registry import create_adapter
    from .calibration import CalibrationError
    from .runner import RunConfig, SpeedRunError, run_speed
    try:
        frame = _read_frame(a.source, 0)
        calib = _calibration_from_args(a, (frame.shape[1], frame.shape[0]))
        print(f"คาลิเบรต: {calib.describe_th()}")
        adapter = create_adapter(a.model)
        info = adapter.load(a.model, a.device)
        print(f"โมเดล: {info.identity.name} ({info.identity.adapter}, {info.device}, "
              f"{info.classes.count} คลาส)")
        out, log_csv, summary = _default_outputs(a.source, a)
        cfg = RunConfig(conf=a.conf, iou=a.iou, imgsz=a.imgsz, device=a.device, stride=a.stride,
                        limit_kmh=a.limit, zone_only=a.zone_only, window_s=a.window,
                        min_span_s=min(a.window, max(0.2, a.window / 2)), max_frames=a.max_frames,
                        fps=a.fps, show=a.show, show_zone=not a.hide_zone, title=a.title)
        last = [0.0]

        def progress(done, total, t):
            now = time.time()
            if now - last[0] >= 2 or (total and done >= total):
                last[0] = now
                pct = f" ({100 * done / total:.0f}%)" if total else ""
                print(f"  เฟรม {done}{'/' + str(total) if total else ''}{pct}  เวลาวิดีโอ {t:.1f} s",
                      flush=True)

        rep = run_speed(adapter, a.source, calib, cfg, out, log_csv, summary, a.classes, progress)
        adapter.close()
    except (ModelLoadError, CalibrationError, SpeedRunError) as e:
        print(f"ผิดพลาด: {e}", file=sys.stderr)
        return 2
    print(f"\nเสร็จ: ประมวลผล {rep['frames_processed']} เฟรม ใน {rep['elapsed_s']} s "
          f"({rep['processing_fps']} FPS, inference เฉลี่ย {rep['mean_inference_ms']} ms)")
    print(f"ยานพาหนะที่ติดตามได้ {rep['vehicles_tracked']} คัน, วัดความเร็วได้ {rep['vehicles_measured']} คัน"
          + (f", เกิน {a.limit:g} km/h: {rep['over_limit']} คัน" if a.limit else ""))
    for v in rep["vehicles"][:30]:
        print(f"  #{v['track_id']:<4} {v['class']:<12} เฉลี่ย {v['avg_kmh']:>6} km/h   "
              f"สูงสุด {v['max_kmh']:>6} km/h" + ("   เกินกำหนด" if v["over_limit"] else ""))
    if len(rep["vehicles"]) > 30:
        print(f"  ... อีก {len(rep['vehicles']) - 30} คัน (ดูไฟล์สรุป)")
    for k, label in (("video", "วิดีโอผลลัพธ์"), ("log_csv", "log รายเฟรม"), ("summary_csv", "สรุปรายคัน")):
        if rep["outputs"][k]:
            print(f"{label}: {rep['outputs'][k]}")
    if a.report:
        with open(a.report, "w", encoding="utf-8") as f:
            json.dump(rep, f, ensure_ascii=False, indent=2)
        print(f"รายงาน JSON: {a.report}")
    return 0


def build_parser() -> argparse.ArgumentParser:
    ap = argparse.ArgumentParser(prog="python -m vmi.speed", description=USAGE_TH,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)

    def calib_args(p, with_file=True):
        g = p.add_argument_group("คาลิเบรต")
        if with_file:
            g.add_argument("--calib", default="", help="ไฟล์ JSON จากคำสั่ง calibrate (แนะนำ)")
        g.add_argument("--mpp", type=float, default=0.0,
                       help="เมตรต่อพิกเซล (เฉพาะกล้องที่มองตรงลงพื้น)")
        g.add_argument("--ref-pixels", type=float, default=0.0,
                       help="ความยาววัตถุอ้างอิงในภาพ (พิกเซล) ใช้คู่กับ --ref-meters")
        g.add_argument("--ref-meters", type=float, default=0.0, help="ความยาวจริงของวัตถุอ้างอิง (เมตร)")
        g.add_argument("--anchor", choices=("bottom", "center"), default="",
                       help="จุดของกรอบที่ใช้วัดตำแหน่ง: bottom = ล้อแตะพื้น (กล้องเอียง), "
                            "center = กลางกรอบ (กล้องมองตรงลง)")

    c = sub.add_parser("calibrate", help="มาร์ก 4 จุดบนถนนแล้วบันทึกเป็นไฟล์คาลิเบรต")
    c.add_argument("--source", required=True, help="วิดีโอ / ภาพ / เลขกล้อง / URL")
    c.add_argument("--frame", type=int, default=0, help="ใช้เฟรมที่เท่าไรของวิดีโอ")
    c.add_argument("--out", default="calib.json")
    c.add_argument("--width-m", type=float, default=0.0, help="ระยะจริง P1→P2 (เมตร) เช่น ความกว้าง 2 เลน = 7.0")
    c.add_argument("--length-m", type=float, default=0.0, help="ระยะจริง P2→P3 (เมตร) ตามแนวถนน")
    c.add_argument("--points", default="", help="กำหนดจุดเองแทนการคลิก: \"x1,y1;x2,y2;x3,y3;x4,y4\"")
    c.add_argument("--preview", default="", help="บันทึกภาพตรวจสอบพร้อมเส้นกริดบนพื้น (.jpg/.png)")
    c.add_argument("--grid-m", type=float, default=1.0, help="ระยะห่างเส้นกริดในภาพตรวจสอบ (เมตร)")
    c.add_argument("--note", default="", help="หมายเหตุที่เก็บไว้ในไฟล์ เช่น ที่มาของขนาดจริง")
    calib_args(c, with_file=False)
    c.set_defaults(func=cmd_calibrate)

    r = sub.add_parser("run", help="ตรวจจับ ติดตาม และวัดความเร็ว")
    r.add_argument("--model", required=True, help="โมเดล .pt หรือ .onnx (เช่น yolo11n.pt)")
    r.add_argument("--source", required=True, help="ไฟล์วิดีโอ / เลขกล้อง (0) / rtsp://...")
    calib_args(r)
    o = r.add_argument_group("ผลลัพธ์")
    o.add_argument("--out", default="", help="วิดีโอผลลัพธ์ (.mp4/.avi) ค่าเริ่มต้น <ชื่อวิดีโอ>_speed.mp4")
    o.add_argument("--no-video", action="store_true", help="ไม่ต้องสร้างวิดีโอผลลัพธ์")
    o.add_argument("--csv", default="", help="log รายเฟรม (ค่าเริ่มต้น <ชื่อวิดีโอ>_speed_log.csv)")
    o.add_argument("--summary", default="", help="สรุปรายคัน (ค่าเริ่มต้น <ชื่อวิดีโอ>_speed_summary.csv)")
    o.add_argument("--report", default="", help="รายงาน JSON")
    o.add_argument("--show", action="store_true", help="แสดงหน้าต่างผลระหว่างประมวลผล (กด q เพื่อหยุด)")
    o.add_argument("--hide-zone", action="store_true", help="ไม่วาดพื้นที่คาลิเบรตในวิดีโอ")
    o.add_argument("--title", default="", help="ข้อความหัวมุมซ้ายบน (ASCII)")
    m = r.add_argument_group("การตรวจจับและการวัด")
    m.add_argument("--classes", default="vehicles",
                   help="vehicles (car/motorcycle/bus/truck), all หรือรายการรหัส/ชื่อคั่นด้วย , ")
    m.add_argument("--limit", type=float, default=None, help="จำกัดความเร็ว km/h (กรอบสีแดงเมื่อเกิน)")
    m.add_argument("--conf", type=float, default=0.3)
    m.add_argument("--iou", type=float, default=0.5)
    m.add_argument("--imgsz", type=int, default=640)
    m.add_argument("--device", default="auto", help="auto / cpu / cuda:0")
    m.add_argument("--stride", type=int, default=1, help="ตรวจทุก N เฟรม (เร็วขึ้นบน CPU)")
    m.add_argument("--window", type=float, default=0.8, help="ช่วงเวลาที่ใช้คำนวณความเร็ว (วินาที)")
    m.add_argument("--zone-only", action="store_true", help="วัดเฉพาะรถที่อยู่ในพื้นที่คาลิเบรต")
    m.add_argument("--fps", type=float, default=0.0, help="กำหนด FPS เอง ถ้าไฟล์ระบุผิด")
    m.add_argument("--max-frames", type=int, default=0, help="หยุดหลังจากกี่เฟรม (0 = ทั้งวิดีโอ)")
    r.set_defaults(func=cmd_run)
    return ap


def main(argv=None) -> int:
    _stdout_safe()
    a = build_parser().parse_args(argv)
    return a.func(a)


if __name__ == "__main__":
    sys.exit(main())
