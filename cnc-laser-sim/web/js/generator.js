/* G-code generator: basic shapes and SVG import, for CNC milling and laser.
 * Shapes are lists of polylines (arrays of [x,y]); closed polylines repeat
 * their first point at the end.
 */
(function (global) {
  'use strict';

  const f3 = (v) => {
    const s = (Math.round(v * 1000) / 1000).toFixed(3);
    return s.replace(/\.?0+$/, '') === '-0' ? '0' : s.replace(/\.?0+$/, '');
  };

  // ---- shapes --------------------------------------------------------------
  function rectPoly(x, y, w, h, r) {
    r = Math.max(0, Math.min(r || 0, w / 2, h / 2));
    if (r <= 0) return [[x, y], [x + w, y], [x + w, y + h], [x, y + h], [x, y]];
    const pts = [];
    const corner = (cx, cy, a0) => {
      for (let i = 0; i <= 8; i++) {
        const a = a0 + (i / 8) * Math.PI / 2;
        pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
      }
    };
    corner(x + w - r, y + r, -Math.PI / 2);
    corner(x + w - r, y + h - r, 0);
    corner(x + r, y + h - r, Math.PI / 2);
    corner(x + r, y + r, Math.PI);
    pts.push(pts[0].slice());
    return pts;
  }
  function circlePoly(cx, cy, r, n) {
    n = n || Math.max(24, Math.min(360, Math.ceil(2 * Math.PI * r / 0.5)));
    const pts = [];
    for (let i = 0; i <= n; i++) {
      const a = (i / n) * Math.PI * 2;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    return pts;
  }
  function polygonPoly(cx, cy, r, sides, rot) {
    const pts = [];
    for (let i = 0; i <= sides; i++) {
      const a = (rot || 0) + (i % sides) / sides * Math.PI * 2 + Math.PI / 2;
      pts.push([cx + Math.cos(a) * r, cy + Math.sin(a) * r]);
    }
    return pts;
  }
  function starPoly(cx, cy, r, points, ratio) {
    const pts = [];
    const n = points * 2;
    for (let i = 0; i <= n; i++) {
      const rr = i % 2 === 0 ? r : r * (ratio || 0.45);
      const a = (i % n) / n * Math.PI * 2 + Math.PI / 2;
      pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
    }
    return pts;
  }
  function heartPoly(cx, cy, size) {
    const pts = [];
    const n = 120;
    for (let i = 0; i <= n; i++) {
      const t = (i / n) * Math.PI * 2;
      const x = 16 * Math.pow(Math.sin(t), 3);
      const y = 13 * Math.cos(t) - 5 * Math.cos(2 * t) - 2 * Math.cos(3 * t) - Math.cos(4 * t);
      pts.push([cx + x * size / 34, cy + y * size / 34]);
    }
    return pts;
  }
  function gearPoly(cx, cy, r, teeth) {
    const pts = [];
    const n = teeth * 4;
    const rin = r * 0.85;
    for (let i = 0; i <= n; i++) {
      const k = i % 4;
      const rr = k === 1 || k === 2 ? r : rin;
      const a = (i % n) / n * Math.PI * 2;
      pts.push([cx + Math.cos(a) * rr, cy + Math.sin(a) * rr]);
    }
    return pts;
  }

  function isClosed(p) {
    if (p.length < 3) return false;
    const a = p[0], b = p[p.length - 1];
    return Math.hypot(a[0] - b[0], a[1] - b[1]) < 1e-6;
  }
  function signedArea(p) {
    let s = 0;
    for (let i = 0; i < p.length - 1; i++) s += p[i][0] * p[i + 1][1] - p[i + 1][0] * p[i][1];
    return s / 2;
  }

  // Simple polygon offset (miter, clamped). Good for convex-ish shapes.
  function offsetPoly(p, d) {
    if (!isClosed(p) || Math.abs(d) < 1e-9) return p.map((q) => q.slice());
    const pts = p.slice(0, -1);
    const ccw = signedArea(p) > 0;
    const s = ccw ? -d : d; // positive d = outward
    const n = pts.length;
    const out = [];
    for (let i = 0; i < n; i++) {
      const a = pts[(i - 1 + n) % n], b = pts[i], c = pts[(i + 1) % n];
      let n1 = [b[1] - a[1], -(b[0] - a[0])], n2 = [c[1] - b[1], -(c[0] - b[0])];
      const l1 = Math.hypot(n1[0], n1[1]) || 1, l2 = Math.hypot(n2[0], n2[1]) || 1;
      n1 = [n1[0] / l1, n1[1] / l1]; n2 = [n2[0] / l2, n2[1] / l2];
      let m = [n1[0] + n2[0], n1[1] + n2[1]];
      const lm = Math.hypot(m[0], m[1]);
      if (lm < 1e-9) m = n1; else m = [m[0] / lm, m[1] / lm];
      const cos = m[0] * n1[0] + m[1] * n1[1];
      const k = Math.min(4, 1 / Math.max(0.25, cos));
      out.push([b[0] - m[0] * s * k, b[1] - m[1] * s * k]);
    }
    out.push(out[0].slice());
    return out;
  }

  // Scanline hatch fill (even-odd) for a set of closed polylines.
  function hatch(polys, spacing, angleDeg) {
    const closed = polys.filter(isClosed);
    if (!closed.length || !(spacing > 0)) return [];
    const a = (angleDeg || 0) * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
    const rot = (p, s) => [p[0] * ca + p[1] * sa * s, -p[0] * sa * s + p[1] * ca];
    const rp = closed.map((poly) => poly.map((p) => rot(p, 1)));
    let minY = Infinity, maxY = -Infinity;
    rp.forEach((poly) => poly.forEach((p) => { minY = Math.min(minY, p[1]); maxY = Math.max(maxY, p[1]); }));
    const lines = [];
    let flip = false;
    for (let y = minY + spacing / 2; y < maxY; y += spacing) {
      const xs = [];
      for (const poly of rp) {
        for (let i = 0; i < poly.length - 1; i++) {
          const p = poly[i], q = poly[i + 1];
          if ((p[1] <= y && q[1] > y) || (q[1] <= y && p[1] > y)) {
            xs.push(p[0] + (y - p[1]) / (q[1] - p[1]) * (q[0] - p[0]));
          }
        }
      }
      xs.sort((u, v) => u - v);
      const segs = [];
      for (let i = 0; i + 1 < xs.length; i += 2) segs.push([xs[i], xs[i + 1]]);
      if (flip) segs.reverse();
      for (const sg of segs) {
        const p0 = flip ? [sg[1], y] : [sg[0], y], p1 = flip ? [sg[0], y] : [sg[1], y];
        // rotate back
        const back = (p) => [p[0] * ca - p[1] * sa, p[0] * sa + p[1] * ca];
        lines.push([back(p0), back(p1)]);
      }
      flip = !flip;
    }
    return lines;
  }

  // Order polylines greedily by nearest start (reduces travel)
  function orderPaths(paths) {
    const left = paths.slice(), out = [];
    let cx = 0, cy = 0;
    while (left.length) {
      let best = 0, bd = Infinity, rev = false;
      for (let i = 0; i < left.length; i++) {
        const p = left[i];
        const d0 = Math.hypot(p[0][0] - cx, p[0][1] - cy);
        if (d0 < bd) { bd = d0; best = i; rev = false; }
        if (!isClosed(p)) {
          const l = p[p.length - 1];
          const d1 = Math.hypot(l[0] - cx, l[1] - cy);
          if (d1 < bd) { bd = d1; best = i; rev = true; }
        }
      }
      let p = left.splice(best, 1)[0];
      if (rev) p = p.slice().reverse();
      out.push(p);
      const l = p[p.length - 1]; cx = l[0]; cy = l[1];
    }
    return out;
  }

  // Inner paths (holes, details) first, outer outline last: classic laser rule
  function insideFirst(paths) {
    const withArea = paths.map((p) => {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      p.forEach((q) => { minX = Math.min(minX, q[0]); maxX = Math.max(maxX, q[0]); minY = Math.min(minY, q[1]); maxY = Math.max(maxY, q[1]); });
      return { p, a: (maxX - minX) * (maxY - minY) };
    });
    withArea.sort((u, v) => u.a - v.a);
    return withArea.map((o) => o.p);
  }

  // ---- G-code writers ------------------------------------------------------
  function laserGcode(job) {
    // job: {cuts:[poly], fills:[[p0,p1]], power, fillPower, speed, fillSpeed, passes, maxS, dynamic, air, name, zStep}
    const S = (pct) => f3(Math.round(job.maxS * pct / 100));
    const L = [];
    L.push('; ' + (job.name || 'Laser job') + ' – สร้างโดย CNC & Laser Simulator');
    L.push('; โหมดเลเซอร์ (GRBL $32=1) ' + (job.dynamic ? 'M4 ปรับกำลังตามความเร็ว' : 'M3 กำลังคงที่'));
    L.push('G21 G90 G17');
    L.push('G0 X0 Y0');
    if (job.air) L.push('M8 ; เปิดลมช่วยตัด');
    const on = job.dynamic ? 'M4' : 'M3';
    if (job.fills && job.fills.length) {
      L.push('; --- แกะสลัก (เติมพื้นที่) ---');
      L.push(on + ' S0');
      for (const seg of job.fills) {
        L.push('G0 X' + f3(seg[0][0]) + ' Y' + f3(seg[0][1]) + ' S0');
        L.push('G1 X' + f3(seg[1][0]) + ' Y' + f3(seg[1][1]) + ' S' + S(job.fillPower) + ' F' + f3(job.fillSpeed));
      }
      L.push('M5');
    }
    const passes = Math.max(1, job.passes | 0);
    if (job.cuts && job.cuts.length) {
      for (let p = 0; p < passes; p++) {
        L.push('; --- ตัด รอบที่ ' + (p + 1) + '/' + passes + ' ---');
        if (job.zStep && p > 0) L.push('G0 Z' + f3(-job.zStep * p));
        for (const poly of job.cuts) {
          L.push('G0 X' + f3(poly[0][0]) + ' Y' + f3(poly[0][1]));
          L.push(on + ' S' + S(job.power));
          for (let i = 1; i < poly.length; i++) {
            L.push('G1 X' + f3(poly[i][0]) + ' Y' + f3(poly[i][1]) + (i === 1 ? ' F' + f3(job.speed) : ''));
          }
          L.push('M5');
        }
      }
      if (job.zStep && passes > 1) L.push('G0 Z0');
    }
    if (job.air) L.push('M9');
    L.push('M5');
    L.push('G0 X0 Y0');
    L.push('M30');
    return L.join('\n');
  }

  function cncGcode(job) {
    // job: {profiles:[poly], pockets:[{polys:[poly]}], depth, stepDown, feed, plunge, rpm, safeZ, toolDia, tabs, name}
    const L = [];
    L.push('(' + (job.name || 'CNC job') + ' – สร้างโดย CNC & Laser Simulator)');
    L.push('(ทูล D' + f3(job.toolDia) + ' mm, ลึก ' + f3(job.depth) + ' mm, ลงทีละ ' + f3(job.stepDown) + ' mm)');
    L.push('G21 G90 G17 G94');
    L.push('T1 M6');
    L.push('S' + f3(job.rpm) + ' M3');
    L.push('G0 Z' + f3(job.safeZ));
    const steps = [];
    const sd = Math.max(0.05, job.stepDown);
    for (let z = -sd; z > -job.depth - 1e-9; z -= sd) steps.push(z);
    if (!steps.length || Math.abs(steps[steps.length - 1] + job.depth) > 1e-6) steps.push(-job.depth);
    const cutPoly = (poly, z, tabsZ) => {
      L.push('G0 X' + f3(poly[0][0]) + ' Y' + f3(poly[0][1]));
      L.push('G0 Z' + f3(Math.min(job.safeZ, 1)));
      L.push('G1 Z' + f3(z) + ' F' + f3(job.plunge));
      let first = true;
      const lineTo = (p) => { L.push('G1 X' + f3(p[0]) + ' Y' + f3(p[1]) + (first ? ' F' + f3(job.feed) : '')); first = false; };
      // tabs: evenly spaced along the whole contour; the tool lifts over each one
      const tabs = [];
      if (tabsZ !== undefined && z < tabsZ) {
        let per = 0;
        for (let i = 1; i < poly.length; i++) per += Math.hypot(poly[i][0] - poly[i - 1][0], poly[i][1] - poly[i - 1][1]);
        const n = per > 120 ? 4 : per > 40 ? 3 : 2;
        const half = (job.tabWidth || Math.max(3, job.toolDia)) / 2 + job.toolDia / 2;
        for (let k = 0; k < n; k++) { const c = per * (k + 0.5) / n; tabs.push([c - half, c + half]); }
      }
      let dist = 0, raised = false;
      for (let i = 1; i < poly.length; i++) {
        const a = poly[i - 1], b = poly[i];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        // split this segment where it enters or leaves a tab
        const cuts = [];
        for (const t of tabs) for (const e of t) if (e > dist && e < dist + len) cuts.push(e);
        cuts.sort((u, v) => u - v);
        for (const e of cuts) {
          const f = (e - dist) / len;
          lineTo([a[0] + (b[0] - a[0]) * f, a[1] + (b[1] - a[1]) * f]);
          const inTab = tabs.some((t) => e >= t[0] - 1e-9 && e < t[1] - 1e-9);
          if (inTab && !raised) { L.push('G1 Z' + f3(tabsZ) + ' (แท็บ)'); raised = true; }
          else if (!inTab && raised) { L.push('G1 Z' + f3(z)); raised = false; }
        }
        lineTo(b);
        dist += len;
      }
      if (raised) L.push('G1 Z' + f3(z));
      L.push('G0 Z' + f3(job.safeZ));
    };
    for (const pk of job.pockets || []) {
      L.push('(--- ช่อง/Pocket ---)');
      for (const z of steps) for (const poly of pk.polys) cutPoly(poly, z);
    }
    for (const poly of job.profiles || []) {
      L.push('(--- ตัดเส้นรอบรูป/Profile ---)');
      const tabZ = job.tabs ? -job.depth + Math.min(job.tabHeight || 1.5, job.depth / 2) : undefined;
      for (const z of steps) cutPoly(poly, z, tabZ);
    }
    L.push('M5');
    L.push('G0 Z' + f3(job.safeZ));
    L.push('G0 X0 Y0');
    L.push('M30');
    return L.join('\n');
  }

  function isConvex(p) {
    if (!isClosed(p) || p.length < 4) return false;
    let sign = 0;
    const n = p.length - 1;
    for (let i = 0; i < n; i++) {
      const a = p[i], b = p[(i + 1) % n], c = p[(i + 2) % n];
      const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
      if (Math.abs(cr) < 1e-9) continue;
      const sg = cr > 0 ? 1 : -1;
      if (sign && sg !== sign) return false;
      sign = sg;
    }
    return true;
  }

  // x-interval on line y where a disc of radius r touches segment a-b (or null)
  function capsuleSpan(a, b, r, y) {
    let lo = Infinity, hi = -Infinity;
    for (const c of [a, b]) {
      const dy = y - c[1];
      if (Math.abs(dy) < r) { const w = Math.sqrt(r * r - dy * dy); lo = Math.min(lo, c[0] - w); hi = Math.max(hi, c[0] + w); }
    }
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
    if (L > 1e-12) {
      const nx = -dy / L * r, ny = dx / L * r;
      const q = [[a[0] + nx, a[1] + ny], [b[0] + nx, b[1] + ny], [b[0] - nx, b[1] - ny], [a[0] - nx, a[1] - ny]];
      for (let i = 0; i < 4; i++) {
        const p0 = q[i], p1 = q[(i + 1) % 4];
        if ((p0[1] <= y && p1[1] >= y) || (p1[1] <= y && p0[1] >= y)) {
          if (Math.abs(p1[1] - p0[1]) < 1e-12) { lo = Math.min(lo, p0[0], p1[0]); hi = Math.max(hi, p0[0], p1[0]); }
          else { const x = p0[0] + (y - p0[1]) / (p1[1] - p0[1]) * (p1[0] - p0[0]); lo = Math.min(lo, x); hi = Math.max(hi, x); }
        }
      }
    }
    return lo < hi ? [lo, hi] : null;
  }

  // Zigzag (raster) pocket: tool centre stays at least r from every edge.
  // Returns polylines; consecutive rows are joined when the link is short.
  function zigzagPocket(polys, toolDia, stepover) {
    const r = toolDia / 2;
    const step = Math.max(0.05, toolDia * stepover);
    const closed = polys.filter(isClosed);
    let minY = Infinity, maxY = -Infinity;
    closed.forEach((p) => p.forEach((q) => { minY = Math.min(minY, q[1]); maxY = Math.max(maxY, q[1]); }));
    const rows = [];
    for (let y = minY + r; y <= maxY - r + 1e-9; y += step) {
      const xs = [];
      const blocks = [];
      for (const p of closed) {
        for (let i = 0; i < p.length - 1; i++) {
          const a = p[i], b = p[i + 1];
          if ((a[1] <= y && b[1] > y) || (b[1] <= y && a[1] > y)) xs.push(a[0] + (y - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
          const sp = capsuleSpan(a, b, r, y);
          if (sp) blocks.push(sp);
        }
      }
      xs.sort((u, v) => u - v);
      blocks.sort((u, v) => u[0] - v[0]);
      const segs = [];
      for (let i = 0; i + 1 < xs.length; i += 2) {
        let free = [[xs[i], xs[i + 1]]];
        for (const bl of blocks) {
          const next = [];
          for (const f of free) {
            if (bl[1] <= f[0] || bl[0] >= f[1]) { next.push(f); continue; }
            if (bl[0] > f[0]) next.push([f[0], bl[0]]);
            if (bl[1] < f[1]) next.push([bl[1], f[1]]);
          }
          free = next;
        }
        free.forEach((f) => { if (f[1] - f[0] > 1e-3) segs.push(f); else if (f[1] - f[0] >= 0) segs.push([(f[0] + f[1]) / 2, (f[0] + f[1]) / 2 + 1e-3]); });
      }
      rows.push({ y, segs });
    }
    const edgeDist = (x, y) => {
      let m = Infinity;
      for (const p of closed) for (let i = 0; i < p.length - 1; i++) {
        const a = p[i], b = p[i + 1], dx = b[0] - a[0], dy = b[1] - a[1];
        const L2 = dx * dx + dy * dy;
        let t = L2 > 0 ? ((x - a[0]) * dx + (y - a[1]) * dy) / L2 : 0;
        t = Math.max(0, Math.min(1, t));
        m = Math.min(m, Math.hypot(a[0] + t * dx - x, a[1] + t * dy - y));
      }
      return m;
    };
    const linkClear = (p, q) => {
      for (let k = 1; k < 12; k++) {
        const f = k / 12;
        if (edgeDist(p[0] + (q[0] - p[0]) * f, p[1] + (q[1] - p[1]) * f) < r * 0.999) return false;
      }
      return true;
    };
    // chain rows into zigzag polylines
    const out = [];
    let flip = false;
    let cur = null;
    for (let k = 0; k < rows.length; k++) {
      const row = rows[k];
      const segs = flip ? row.segs.slice().reverse() : row.segs;
      for (const sg of segs) {
        const a = flip ? [sg[1], row.y] : [sg[0], row.y];
        const b = flip ? [sg[0], row.y] : [sg[1], row.y];
        if (cur) {
          const l = cur[cur.length - 1];
          if (Math.abs(a[1] - l[1]) <= step * 1.01 && Math.abs(a[0] - l[0]) <= step * 1.5 && a[1] !== l[1] && linkClear(l, a)) { cur.push(a, b); continue; }
          out.push(cur);
        }
        cur = [a, b];
      }
      flip = !flip;
    }
    if (cur) out.push(cur);
    return out;
  }

  // concentric pocket polylines for a closed convex-ish shape
  function pocketPolys(poly, toolDia, stepover) {
    if (!isConvex(poly)) return zigzagPocket([poly], toolDia, stepover);
    const r = toolDia / 2;
    const step = Math.max(0.05, toolDia * stepover);
    const out = [];
    let d = r;
    for (let k = 0; k < 500; k++) {
      const p = offsetPoly(poly, -d);
      if (!validInner(poly, p)) break;
      out.push(p);
      d += step;
    }
    return out.reverse(); // from center outward
  }
  function validInner(orig, p) {
    const a0 = signedArea(orig), a1 = signedArea(p);
    return Math.sign(a0) === Math.sign(a1) && Math.abs(a1) > 1e-3 && Math.abs(a1) < Math.abs(a0);
  }

  // ---- SVG import ------------------------------------------------------------
  function svgToPolys(svgText, opts) {
    opts = opts || {};
    const doc = new DOMParser().parseFromString(svgText, 'image/svg+xml');
    const root = doc.documentElement;
    if (!root || root.nodeName.toLowerCase() !== 'svg') throw new Error('ไฟล์ SVG ไม่ถูกต้อง');
    const host = document.createElement('div');
    host.style.cssText = 'position:absolute;left:-10000px;top:0;width:10px;height:10px;overflow:hidden;visibility:hidden';
    const svg = document.importNode(root, true);
    host.appendChild(svg);
    document.body.appendChild(host);
    try {
      const vb = svg.viewBox && svg.viewBox.baseVal && svg.viewBox.baseVal.width ? svg.viewBox.baseVal : null;
      const unitToMm = (attr, fallbackPx) => {
        const v = svg.getAttribute(attr);
        if (!v) return fallbackPx * 25.4 / 96;
        const m = /^\s*([\d.]+)\s*(mm|cm|in|pt|px)?\s*$/.exec(v);
        if (!m) return fallbackPx * 25.4 / 96;
        const n = parseFloat(m[1]);
        return n * ({ mm: 1, cm: 10, in: 25.4, pt: 25.4 / 72, px: 25.4 / 96 }[m[2] || 'px']);
      };
      const vbW = vb ? vb.width : parseFloat(svg.getAttribute('width')) || 100;
      const widthMm = unitToMm('width', vbW);
      const scale = widthMm / vbW; // mm per user unit
      const els = svg.querySelectorAll('path,rect,circle,ellipse,line,polyline,polygon');
      const polys = [];
      const stepUser = Math.max(0.05, (opts.resolution || 0.25) / scale);
      const rootCTM = svg.getScreenCTM();
      const inv = rootCTM ? rootCTM.inverse() : null;
      els.forEach((el) => {
        if (el.closest('defs,clipPath,mask,symbol')) return;
        let total = 0;
        try { total = el.getTotalLength(); } catch (e) { return; }
        if (!(total > 0)) return;
        const ctm = el.getScreenCTM();
        const m = inv && ctm ? inv.multiply(ctm) : null;
        const n = Math.max(2, Math.min(20000, Math.ceil(total / stepUser)));
        let cur = [];
        let prev = null;
        for (let i = 0; i <= n; i++) {
          const pt = el.getPointAtLength((i / n) * total);
          let x = pt.x, y = pt.y;
          if (m) { const tx = m.a * x + m.c * y + m.e; y = m.b * x + m.d * y + m.f; x = tx; }
          if (prev && Math.hypot(x - prev[0], y - prev[1]) > stepUser * 3) {
            if (cur.length > 1) polys.push(cur);
            cur = [];
          }
          cur.push([x, y]); prev = [x, y];
        }
        if (cur.length > 1) polys.push(cur);
      });
      // to mm, flip Y
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const mm = polys.map((p) => p.map(([x, y]) => {
        const X = x * scale, Y = -y * scale;
        minX = Math.min(minX, X); maxX = Math.max(maxX, X); minY = Math.min(minY, Y); maxY = Math.max(maxY, Y);
        return [X, Y];
      }));
      if (!mm.length) throw new Error('ไม่พบเส้นใน SVG (รองรับ path, rect, circle, ellipse, line, polyline, polygon)');
      // close nearly-closed paths, move to origin, optional target width
      let k = 1;
      if (opts.targetWidth > 0) k = opts.targetWidth / Math.max(1e-6, maxX - minX);
      const ox = opts.originX || 0, oy = opts.originY || 0;
      const out = mm.map((p) => {
        const q = p.map(([x, y]) => [(x - minX) * k + ox, (y - minY) * k + oy]);
        const a = q[0], b = q[q.length - 1];
        if (q.length > 2 && Math.hypot(a[0] - b[0], a[1] - b[1]) < 0.05) q[q.length - 1] = a.slice();
        return simplify(q, 0.02);
      });
      return { polys: out, width: (maxX - minX) * k, height: (maxY - minY) * k };
    } finally {
      document.body.removeChild(host);
    }
  }

  // Ramer–Douglas–Peucker
  function simplify(pts, tol) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      let md = 0, mi = -1;
      const [x1, y1] = pts[a], [x2, y2] = pts[b];
      const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy) || 1e-12;
      for (let i = a + 1; i < b; i++) {
        const d = Math.abs(dy * pts[i][0] - dx * pts[i][1] + x2 * y1 - y2 * x1) / L;
        const dd = L < 1e-9 ? Math.hypot(pts[i][0] - x1, pts[i][1] - y1) : d;
        if (dd > md) { md = dd; mi = i; }
      }
      if (md > tol && mi > 0) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  // ---- built-in examples -----------------------------------------------------
  function exampleCncPocket() {
    return [
      '(ตัวอย่าง CNC: ช่องสี่เหลี่ยม + วงกลม + เส้นรอบรูป)',
      '(ชิ้นงาน 80 x 60 x 10 mm, ดอกเอ็นมิล 6 mm)',
      'G21 G90 G17 G94',
      'T1 M6',
      'S12000 M3',
      'G0 Z5',
      '(--- ช่องสี่เหลี่ยม ลึก 3 mm ---)',
      'G0 X15 Y15',
      'G1 Z-1.5 F200',
      'G1 X45 F800', 'G1 Y45', 'G1 X15', 'G1 Y15',
      'G1 X19 Y19', 'G1 X41', 'G1 Y41', 'G1 X19', 'G1 Y19',
      'G1 X23 Y23', 'G1 X37', 'G1 Y37', 'G1 X23', 'G1 Y23',
      'G1 X27 Y27', 'G1 X33', 'G1 Y33', 'G1 X27', 'G1 Y27',
      'G1 Z-3 F200',
      'G1 X15 Y15 F800', 'G1 X45', 'G1 Y45', 'G1 X15', 'G1 Y15',
      'G1 X19 Y19', 'G1 X41', 'G1 Y41', 'G1 X19', 'G1 Y19',
      'G1 X23 Y23', 'G1 X37', 'G1 Y37', 'G1 X23', 'G1 Y23',
      'G1 X27 Y27', 'G1 X33', 'G1 Y33', 'G1 X27', 'G1 Y27',
      'G0 Z5',
      '(--- รูวงกลม D20 ลึก 5 mm ด้วย G2 แบบเกลียว ---)',
      'G0 X67 Y30',
      'G1 Z0 F200',
      'G2 X67 Y30 I-7 J0 Z-1 F600',
      'G2 X67 Y30 I-7 J0 Z-2',
      'G2 X67 Y30 I-7 J0 Z-3',
      'G2 X67 Y30 I-7 J0 Z-4',
      'G2 X67 Y30 I-7 J0 Z-5',
      'G2 X67 Y30 I-7 J0',
      'G0 Z5',
      '(--- ร่องโค้ง G3 แบบใช้ R ---)',
      'G0 X5 Y55',
      'G1 Z-1 F200',
      'G3 X25 Y55 R10 F700',
      'G2 X45 Y55 R10',
      'G3 X65 Y55 R10',
      'G0 Z5',
      '(--- ตัดเส้นรอบรูปให้ขาด 3 รอบ: ลึกถึง Z-10.5 ทะลุชิ้นงานหนา 10 mm ---)',
      'G0 X-3 Y-3',
      'G1 Z-3.5 F200', 'G1 X83 F900', 'G1 Y63', 'G1 X-3', 'G1 Y-3',
      'G1 Z-7 F200', 'G1 X83 F900', 'G1 Y63', 'G1 X-3', 'G1 Y-3',
      'G1 Z-10.5 F200', 'G1 X83 F900', 'G1 Y63', 'G1 X-3', 'G1 Y-3',
      'G0 Z20',
      'M5',
      'G0 X0 Y0',
      'M30'
    ].join('\n');
  }

  function exampleCncDrill() {
    return [
      '(ตัวอย่าง CNC: รอบเจาะ G81 / G83)',
      'G21 G90 G17',
      'T2 M6 (ดอกสว่าน 5 mm)',
      'S3000 M3',
      'G0 Z10',
      'G98 G81 X10 Y10 Z-8 R2 F150',
      'X30', 'X50', 'X70',
      'G80',
      'G0 Z10',
      '(เจาะลึกแบบถอยเศษ G83 Q2)',
      'G99 G83 X10 Y40 Z-15 R2 Q2 F120',
      'X30', 'X50', 'X70',
      'G80',
      'G0 Z20',
      'M5',
      'M30'
    ].join('\n');
  }

  function exampleCncWave() {
    const L = ['(ตัวอย่าง CNC 3D: ผิวคลื่น ด้วยดอกหัวบอล)', 'G21 G90', 'S16000 M3', 'G0 Z5'];
    let dir = 1;
    for (let y = 0; y <= 50; y += 1.5) {
      const xs = [];
      for (let x = 0; x <= 70; x += 1) xs.push(x);
      if (dir < 0) xs.reverse();
      const zf = (x) => -3 - 2 * Math.sin(x / 70 * Math.PI * 2) * Math.cos(y / 50 * Math.PI);
      if (y === 0) { L.push('G0 X' + f3(xs[0]) + ' Y' + f3(y)); L.push('G1 Z' + f3(zf(xs[0])) + ' F300'); }
      else L.push('G1 Y' + f3(y) + ' Z' + f3(zf(xs[0])));
      for (let i = 1; i < xs.length; i++) L.push('G1 X' + f3(xs[i]) + ' Z' + f3(zf(xs[i])) + (i === 1 && y === 0 ? ' F1500' : ''));
      dir = -dir;
    }
    L.push('G0 Z10', 'M5', 'M30');
    return L.join('\n');
  }

  function exampleLaserBox() {
    // name tag: rounded rect outline with heart + star engraving
    const star = starPoly(30, 20, 10, 5, 0.45);
    const cuts = insideFirst([circlePoly(8, 20, 2.5), heartPoly(55, 21, 18), rectPoly(0, 0, 70, 40, 6)]);
    const fills = hatch([star], 0.4, 0);
    return laserGcode({
      name: 'ป้ายห้อยกุญแจ (แกะสลักดาว + ตัดรูปหัวใจ + ตัดขอบ)',
      cuts, fills,
      power: 90, fillPower: 35, speed: 400, fillSpeed: 2500, passes: 2, maxS: 1000, dynamic: true, air: true
    });
  }

  function exampleLaserTest() {
    // power / speed test matrix
    const L = ['; ตารางทดสอบกำลังเลเซอร์ (แถว = ความเร็ว, คอลัมน์ = กำลัง)', 'G21 G90', 'M4 S0'];
    const powers = [20, 40, 60, 80, 100];
    const speeds = [3000, 2000, 1200, 600];
    const sz = 8, gap = 3;
    speeds.forEach((sp, r) => {
      powers.forEach((pw, c) => {
        const x = c * (sz + gap), y = r * (sz + gap);
        L.push('; P' + pw + '% F' + sp);
        for (let k = 0; k <= sz / 0.5; k++) {
          const yy = y + k * 0.5;
          L.push('G0 X' + f3(k % 2 ? x + sz : x) + ' Y' + f3(yy) + ' S0');
          L.push('G1 X' + f3(k % 2 ? x : x + sz) + ' S' + pw * 10 + ' F' + sp);
        }
      });
    });
    L.push('M5', 'G0 X0 Y0', 'M30');
    return L.join('\n');
  }

  function exampleLaserGear() {
    const outer = gearPoly(30, 30, 28, 16);
    const hole = circlePoly(30, 30, 5);
    const holes = [0, 1, 2, 3, 4, 5].map((i) => circlePoly(30 + Math.cos(i * Math.PI / 3) * 15, 30 + Math.sin(i * Math.PI / 3) * 15, 4));
    return laserGcode({
      name: 'เฟืองไม้อัด 3 mm', cuts: insideFirst([hole].concat(holes, [outer])), fills: [],
      power: 100, speed: 350, passes: 3, maxS: 1000, dynamic: false, air: true
    });
  }

  global.Gen = {
    rectPoly, circlePoly, polygonPoly, starPoly, heartPoly, gearPoly,
    offsetPoly, hatch, orderPaths, insideFirst, pocketPolys, zigzagPocket, isConvex, isClosed,
    laserGcode, cncGcode, svgToPolys,
    examples: {
      cnc: [
        { name: 'ช่อง + วงกลมเกลียว + ตัดขาด', make: exampleCncPocket },
        { name: 'รอบเจาะ G81 / G83', make: exampleCncDrill },
        { name: 'ผิว 3D คลื่น (ดอกหัวบอล)', make: exampleCncWave, tool: { toolType: 'ball', toolDia: 3 } }
      ],
      laser: [
        { name: 'ป้ายห้อยกุญแจ (แกะ+ตัด)', make: exampleLaserBox },
        { name: 'ตารางทดสอบกำลัง/ความเร็ว', make: exampleLaserTest },
        { name: 'เฟืองไม้อัด (ตัดหลายรอบ)', make: exampleLaserGear }
      ]
    }
  };
})(window);
