/* CNC lathe (turning) support.
 *  - LatheGCode.parse: Fanuc-style lathe G-code (default) or LinuxCNC/GRBL style.
 *    Output uses the same move structure as the mill parser, with display
 *    coordinates: x = Z axis (horizontal), y = X radius (vertical), z = 0.
 *  - LatheSim: material removal on a turned profile (outer and inner radius
 *    per Z cell), shown in 2D as a section and in 3D as a revolved solid.
 */
(function (global) {
  'use strict';

  const WORD_RE = /([A-Za-z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;

  function defaultOptions() {
    return {
      dialect: 'fanuc',        // 'fanuc' | 'linuxcnc'
      diameter: true,          // X words are diameters
      rapidRate: 4000,
      maxRpm: 3000,
      defaultFeedRev: 0.2,
      defaultFeedMin: 100,
      homeX: 150,              // diameter
      homeZ: 100
    };
  }

  // Parse "1:turn, 2:turn, 3:groove:3, 4:drill:10" into {1:{type,size}}
  function parseToolTable(text) {
    const t = {};
    String(text || '').split(/[,;\n]+/).forEach((part) => {
      const m = /^\s*T?(\d+)\s*[:=]\s*([a-z]+)\s*(?::\s*([\d.]+))?/i.exec(part);
      if (m) t[+m[1]] = { type: m[2].toLowerCase(), size: m[3] ? parseFloat(m[3]) : 0 };
    });
    return t;
  }

  function parse(text, opts) {
    opts = Object.assign(defaultOptions(), opts || {});
    const fanuc = opts.dialect !== 'linuxcnc';
    const lines = text.split(/\r?\n/);
    const warnings = [], events = [], moves = [];
    const unknown = new Map();
    const warned = {};
    const warnOnce = (key, line, msg) => { if (!warned[key]) { warned[key] = 1; warnings.push({ line, msg }); } };

    // ---- pre-parse blocks
    const blocks = [];
    const nMap = new Map();
    for (let li = 0; li < lines.length; li++) {
      const { code } = GCode.stripComments(lines[li]);
      const c = code.replace(/^\s*\//, '').trim();
      if (!c || c === '%') continue;
      const b = { line: li + 1, w: {}, dot: {}, g: [], m: [], n: null };
      WORD_RE.lastIndex = 0;
      let mm;
      while ((mm = WORD_RE.exec(c)) !== null) {
        const L = mm[1].toUpperCase(), v = parseFloat(mm[2]);
        if (L === 'G') b.g.push(Math.round(v * 10) / 10);
        else if (L === 'M') b.m.push(Math.round(v));
        else if (L === 'N') b.n = v;
        else if (L === 'O') { /* program number */ }
        else { b.w[L] = v; b.dot[L] = mm[2].indexOf('.') >= 0; }
      }
      if (b.n !== null) nMap.set(b.n, blocks.length);
      blocks.push(b);
    }

    // ---- state
    const st = {
      x: opts.homeX / 2, z: opts.homeZ,       // x = radius
      abs: true, diam: opts.diameter, unit: 1,
      perRev: fanuc, feed: 0,
      css: false, vc: 0, rpm: 0, maxRpm: opts.maxRpm,
      spindle: 5, tool: 0, offX: 0, offZ: 0,
      motion: 0, cycle: null, ended: false
    };
    let t = 0;
    let collect = null; // when set, moves are collected as contour points
    const stats = {
      lines: lines.length, rapidDist: 0, cutDist: 0, threadDist: 0, threadPasses: 0, arcs: 0, dwell: 0,
      tools: new Set(), toolChanges: 0, pauses: 0, maxRpmUsed: 0, minF: Infinity, maxF: 0,
      bounds: { min: [Infinity, Infinity, 0], max: [-Infinity, -Infinity, 0] },
      cutBounds: { min: [Infinity, Infinity, 0], max: [-Infinity, -Infinity, 0] },
      units: 'mm', laserDist: 0, laserTime: 0, maxS: 0, lathe: true
    };
    const ext = (b, x, y) => {
      if (x < b.min[0]) b.min[0] = x; if (x > b.max[0]) b.max[0] = x;
      if (y < b.min[1]) b.min[1] = y; if (y > b.max[1]) b.max[1] = y;
    };

    function rpmAt(r) {
      if (st.spindle === 5) return 0;
      if (st.css) {
        const d = Math.max(0.5, 2 * Math.abs(r));
        return Math.min(st.maxRpm || opts.maxRpm, 1000 * st.vc / (Math.PI * d));
      }
      return st.rpm;
    }

    // core move in (radius, z). kind: 'rapid' | 'feed' | 'thread'
    function move(r1, z1, kind, line, isArc, threadLead) {
      if (collect) { collect.push([z1, r1]); st.x = r1; st.z = z1; return; }
      const r0 = st.x, z0 = st.z;
      const len = Math.hypot(r1 - r0, z1 - z0);
      if (len < 1e-9) return;
      const rapid = kind === 'rapid';
      let rpm = rpmAt((r0 + r1) / 2);
      let feed;
      if (rapid) feed = opts.rapidRate;
      else if (kind === 'thread') {
        if (!(rpm > 0)) { warnOnce('rpm0t', line, 'ตัดเกลียวขณะสปินเดิลไม่หมุน – สมมติ 500 rpm'); rpm = 500; }
        feed = threadLead * rpm;
      } else if (st.perRev) {
        if (!(rpm > 0)) { warnOnce('rpm0', line, 'กลึงด้วยฟีดต่อรอบ (G99/G95) ขณะสปินเดิลไม่หมุน – สมมติ 500 rpm'); rpm = 500; }
        let f = st.feed;
        if (!(f > 0)) { warnOnce('f0', line, 'ไม่มีค่า F – ใช้ ' + opts.defaultFeedRev + ' mm/rev'); f = opts.defaultFeedRev; }
        feed = f * rpm;
      } else {
        let f = st.feed;
        if (!(f > 0)) { warnOnce('f0m', line, 'ไม่มีค่า F – ใช้ ' + opts.defaultFeedMin + ' mm/min'); f = opts.defaultFeedMin; }
        feed = f;
      }
      feed = Math.max(feed, 0.01);
      const dur = len / feed * 60;
      const m = {
        x0: z0, y0: r0, z0: 0, x1: z1, y1: r1, z1: 0,
        rapid, arc: !!isArc, thread: kind === 'thread', line, feed,
        fRaw: kind === 'thread' ? threadLead : st.feed, perRev: kind === 'thread' ? true : st.perRev,
        rpm, css: st.css, vc: st.vc, s: st.css ? st.vc : st.rpm, spindle: st.spindle,
        laser: false, power: 0, len, t0: t, dur, tool: st.tool
      };
      moves.push(m);
      t += dur;
      if (rapid) stats.rapidDist += len;
      else {
        stats.cutDist += len;
        if (kind === 'thread') stats.threadDist += len;
        if (rpm > stats.maxRpmUsed) stats.maxRpmUsed = rpm;
        if (feed < stats.minF) stats.minF = feed;
        if (feed > stats.maxF) stats.maxF = feed;
        ext(stats.cutBounds, z0, r0); ext(stats.cutBounds, z1, r1);
      }
      ext(stats.bounds, z0, r0); ext(stats.bounds, z1, r1);
      st.x = r1; st.z = z1;
    }

    function dwell(sec, line) {
      if (collect || !(sec > 0)) return;
      moves.push({ x0: st.z, y0: st.x, z0: 0, x1: st.z, y1: st.x, z1: 0, rapid: true, arc: false, line, feed: 0, fRaw: 0,
        rpm: rpmAt(st.x), s: st.rpm, spindle: st.spindle, laser: false, power: 0, len: 0, t0: t, dur: sec, tool: st.tool, dwell: true });
      events.push({ line, t, text: 'หน่วงเวลา ' + sec.toFixed(2) + ' s' });
      t += sec; stats.dwell += sec;
    }

    // arc in Z(horizontal)–X(vertical, radius) plane; CW as seen in that view
    function arc(cw, r1, z1, w, line) {
      const r0 = st.x, z0 = st.z;
      let cz, cr;
      if (w.R !== undefined) {
        const R = w.R * st.unit;
        const dz = z1 - z0, dr = r1 - r0, d2 = dz * dz + dr * dr;
        if (d2 < 1e-12) { warnings.push({ line, msg: 'อาร์คแบบ R ใช้วงกลมเต็มวงไม่ได้' }); return; }
        let h2 = R * R - d2 / 4;
        if (h2 < -1e-3 * R * R) warnings.push({ line, msg: 'ค่า R เล็กเกินไปสำหรับระยะของอาร์ค' });
        h2 = Math.max(0, h2);
        let h = Math.sqrt(h2) / Math.sqrt(d2);
        if (!cw) h = -h;
        if (R < 0) h = -h;
        cz = z0 + dz / 2 + h * dr;
        cr = r0 + dr / 2 - h * dz;
      } else if (w.I !== undefined || w.K !== undefined) {
        // I is radius-valued (Fanuc and LinuxCNC), K along Z
        cr = r0 + (w.I || 0) * st.unit;
        cz = z0 + (w.K || 0) * st.unit;
      } else {
        warnings.push({ line, msg: 'อาร์คไม่มีค่า R หรือ I/K' });
        move(r1, z1, 'feed', line);
        return;
      }
      const rad0 = Math.hypot(z0 - cz, r0 - cr), rad1 = Math.hypot(z1 - cz, r1 - cr);
      if (Math.abs(rad0 - rad1) > 0.01 + 0.001 * rad0) warnings.push({ line, msg: 'รัศมีอาร์คต้น/ปลายไม่เท่ากัน (' + rad0.toFixed(3) + ' / ' + rad1.toFixed(3) + ')' });
      const a0 = Math.atan2(r0 - cr, z0 - cz), a1 = Math.atan2(r1 - cr, z1 - cz);
      let sw = a1 - a0;
      if (cw) { if (sw >= -1e-9) sw -= 2 * Math.PI; } else if (sw <= 1e-9) sw += 2 * Math.PI;
      const rr = (rad0 + rad1) / 2;
      const n = Math.max(4, Math.min(1000, Math.ceil(Math.abs(sw) * rr / Math.max(0.05, Math.min(0.4, rr * 0.2)))));
      if (!collect) stats.arcs++;
      for (let i = 1; i <= n; i++) {
        const f = i / n, a = a0 + sw * f, rad = rad0 + (rad1 - rad0) * f;
        const pz = i === n ? z1 : cz + Math.cos(a) * rad;
        const pr = i === n ? r1 : cr + Math.sin(a) * rad;
        move(pr, pz, 'feed', line, true);
      }
    }

    // target from a block: returns [radius, z, hasX, hasZ]
    function target(b) {
      const w = b.w, u = st.unit, dm = st.diam ? 0.5 : 1;
      let r = st.x, z = st.z, hx = false, hz = false;
      const absMode = fanuc ? true : st.abs;
      if (w.X !== undefined) { hx = true; r = absMode ? w.X * u * dm + st.offX : st.x + w.X * u * dm; }
      if (w.Z !== undefined) { hz = true; z = absMode ? w.Z * u + st.offZ : st.z + w.Z * u; }
      if (fanuc) {
        if (w.U !== undefined) { hx = true; r = st.x + w.U * u * dm; }
        if (w.W !== undefined) { hz = true; z = st.z + w.W * u; }
      }
      return [r, z, hx, hz];
    }
    // micron-or-mm for Fanuc cycle words written without a decimal point
    const um = (b, k) => (b.w[k] === undefined ? undefined : (b.dot[k] ? b.w[k] : b.w[k] / 1000) * st.unit);

    // ---- contour from blocks ns..nf (for G70-G73)
    function contour(ns, nf, line) {
      const i0 = nMap.get(ns), i1 = nMap.get(nf);
      if (i0 === undefined || i1 === undefined || i1 < i0) {
        warnings.push({ line, msg: 'ไม่พบบล็อก N' + ns + ' ถึง N' + nf + ' สำหรับรอบกลึง' });
        return null;
      }
      const saved = JSON.stringify(st);
      collect = [];
      for (let i = i0; i <= i1; i++) execBlock(blocks[i], i, true);
      const pts = collect;
      collect = null;
      Object.assign(st, JSON.parse(saved));
      return { pts, i0, i1 };
    }

    // Rough turning (G71) / facing (G72) on contour pts [[z,r]...] from start A.
    // swap=true runs the algorithm with axes exchanged (G72).
    function rough(A, pts, depth, retract, allowX, allowZ, swap, line) {
      const P = (p) => (swap ? [p[1], p[0]] : p);         // to algorithm space (z', r')
      const E = (q) => (swap ? [q[1], q[0]] : q);         // back to [z, r]
      const emit = (q, kind) => { const p = E(q); move(p[1], p[0], kind, line); };
      const a = P([A.z, A.x]);
      // finishing allowance in real coordinates (allowX signed: negative for boring)
      const c = pts.map((p) => P([p[0] + allowZ, p[1] + allowX]));
      if (!c.length) return;
      const s = c[0][1] < a[1] ? 1 : -1;                    // 1 = outside (OD), -1 = inside (ID)
      let target = c[0][1];
      c.forEach((p) => { target = s > 0 ? Math.min(target, p[1]) : Math.max(target, p[1]); });
      const zEnd = (L) => {
        for (let i = 0; i < c.length; i++) {
          const q = c[i];
          if (s > 0 ? q[1] >= L - 1e-9 : q[1] <= L + 1e-9) {
            if (i === 0) return q[0];
            const p = c[i - 1];
            const f = (L - p[1]) / (q[1] - p[1]);
            return p[0] + (q[0] - p[0]) * Math.max(0, Math.min(1, f));
          }
        }
        return c[c.length - 1][0];
      };
      const dirZ = c[c.length - 1][0] < a[0] ? -1 : 1;      // cutting direction along z'
      for (let k = 1; k < 1000; k++) {
        const L = a[1] - s * depth * k;
        if (s * (L - target) <= 1e-9) break;
        const ze = zEnd(L);
        if (dirZ * (ze - a[0]) <= 1e-6) continue;
        emit([a[0], L], 'rapid');
        emit([ze, L], 'feed');
        emit([ze - dirZ * retract, L + s * retract], 'feed');
        emit([a[0], L + s * retract], 'rapid');
      }
      // semi-finish pass along the allowance contour
      emit([a[0], c[0][1]], 'rapid');
      for (let i = 0; i < c.length; i++) emit(c[i], 'feed');
      emit([c[c.length - 1][0], a[1]], 'rapid');
      emit(a, 'rapid');
    }

    function threadPass(rp, zT, rA, zA, lead, line) {
      move(rp, zA, 'rapid', line);
      move(rp, zT, 'thread', line, false, lead);
      move(rA, zT, 'rapid', line);
      move(rA, zA, 'rapid', line);
      if (!collect) stats.threadPasses++;
    }

    let g71first = null, g72first = null, g73first = null, g74e = 0, g75e = 0, g76first = null;

    // returns index to continue from (or undefined)
    function execBlock(b, bi, inContour) {
      const w = b.w, line = b.line;
      let motion = null, nonModal = null, cycleCode = null;
      for (const g of b.g) {
        switch (g) {
          case 0: case 1: case 2: case 3: motion = g; st.cycle = null; break;
          case 4: nonModal = 4; break;
          case 7: st.diam = true; break;
          case 8: st.diam = false; break;
          case 10: case 17: case 18: case 19: case 40: case 41: case 42: case 43: case 49: case 80: break;
          case 54: case 55: case 56: case 57: case 58: case 59: case 61: case 64: break;
          case 20: st.unit = 25.4; stats.units = 'inch'; break;
          case 21: st.unit = 1; break;
          case 28: case 30: nonModal = 28; break;
          case 32: case 33: motion = 32; st.cycle = null; break;
          case 50: if (fanuc) nonModal = 50; break;
          case 53: break;
          case 70: case 71: case 72: case 73: case 74: case 75: case 76: cycleCode = g; break;
          case 90: if (fanuc) { cycleCode = 90; } else st.abs = true; break;
          case 91: if (!fanuc) st.abs = false; break;
          case 92: if (fanuc) cycleCode = 92; else nonModal = 50; break;
          case 94: if (fanuc) cycleCode = 94; else st.perRev = false; break;
          case 95: if (!fanuc) st.perRev = true; break;
          case 96: st.css = true; break;
          case 97: st.css = false; break;
          case 98: if (fanuc) st.perRev = false; break;
          case 99: if (fanuc) st.perRev = true; break;
          case 90.1: case 91.1: break;
          default: unknown.set('G' + g, unknown.get('G' + g) || line);
        }
      }
      if (w.F !== undefined && cycleCode !== 92 && cycleCode !== 76 && motion !== 32) st.feed = w.F * st.unit;
      if (w.S !== undefined && nonModal !== 50) {
        if (st.css) st.vc = w.S; else st.rpm = w.S;
        if (w.S > stats.maxS) stats.maxS = w.S;
      }
      if (nonModal === 50 && w.S !== undefined) st.maxRpm = w.S;
      if (w.T !== undefined && !inContour) {
        const tv = Math.round(w.T);
        const tool = tv >= 100 ? Math.floor(tv / 100) : tv;
        if (tool !== st.tool || !stats.tools.has(tool)) {
          st.tool = tool; stats.tools.add(tool); stats.toolChanges++;
          events.push({ line, t, text: 'เปลี่ยนทูล T' + tool });
        }
      }
      for (const mc of b.m) {
        switch (mc) {
          case 0: case 1: if (!inContour) { stats.pauses++; events.push({ line, t, text: 'หยุดชั่วคราว M' + mc }); } break;
          case 2: case 30: if (!inContour) st.ended = true; break;
          case 3: st.spindle = 3; break;
          case 4: st.spindle = 4; break;
          case 5: st.spindle = 5; break;
          case 6: case 7: case 8: case 9: case 98: case 99: break;
          default: unknown.set('M' + mc, unknown.get('M' + mc) || line);
        }
      }

      if (nonModal === 4) {
        let sec = 0;
        if (w.X !== undefined) sec = w.X; else if (w.U !== undefined) sec = w.U;
        else if (w.P !== undefined) sec = b.dot.P ? w.P : (fanuc ? w.P / 1000 : w.P);
        dwell(sec, line);
        return;
      }
      if (nonModal === 50) {
        if (w.X !== undefined) st.offX = st.x - w.X * st.unit * (st.diam ? 0.5 : 1);
        if (w.Z !== undefined) st.offZ = st.z - w.Z * st.unit;
        return;
      }
      if (nonModal === 28) {
        const [r, z, hx, hz] = target(b);
        if (hx || hz) move(r, z, 'rapid', line);
        const all = !hx && !hz;
        move(all || hx ? opts.homeX / 2 : st.x, all || hz ? opts.homeZ : st.z, 'rapid', line);
        return;
      }

      // ---- two-block and canned cycles
      if (cycleCode === 71 || cycleCode === 72 || cycleCode === 73) {
        if (w.P === undefined || w.Q === undefined) {
          const rec = { d: (w.U !== undefined ? w.U : 1) * st.unit, e: (w.R !== undefined ? w.R : 0.5) * st.unit, w: (w.W !== undefined ? w.W : 1) * st.unit, u: (w.U || 0) * st.unit };
          if (cycleCode === 71) g71first = rec; else if (cycleCode === 72) g72first = rec; else g73first = { i: (w.U || 0) * st.unit, k: (w.W || 0) * st.unit, n: Math.max(1, Math.round(w.R || 1)) };
          return;
        }
        const C = contour(w.P, w.Q, line);
        if (!C) return;
        const A = { x: st.x, z: st.z };
        const ax = (w.U || 0) * st.unit * (st.diam ? 0.5 : 1), az = (w.W || 0) * st.unit;
        if (inContour) return;
        if (cycleCode === 71) {
          const f = g71first || { d: 1, e: 0.5 };
          rough(A, C.pts, f.d, f.e, ax, az, false, line);
        } else if (cycleCode === 72) {
          const f = g72first || { w: 1, e: 0.5 };
          rough(A, C.pts, f.w, f.e, ax, az, true, line);
        } else {
          const f = g73first || { i: 2, k: 0, n: 3 };
          for (let k = 1; k <= f.n; k++) {
            const sh = f.n > 1 ? (f.n - k) / (f.n - 1) : 0;
            const dx = f.i * sh + ax, dz = f.k * sh + az;
            move(C.pts[0][1] + dx, C.pts[0][0] + dz, 'rapid', line);
            for (const p of C.pts) move(p[1] + dx, p[0] + dz, 'feed', line);
            move(A.x, A.z, 'rapid', line);
          }
        }
        return C.i1; // continue after nf
      }
      if (cycleCode === 70) {
        if (inContour) return;
        const C = contour(w.P, w.Q, line);
        if (!C) return;
        const A = { x: st.x, z: st.z };
        for (let i = C.i0; i <= C.i1; i++) execBlock(blocks[i], i, false);
        move(A.x, A.z, 'rapid', line);
        return;
      }
      if (cycleCode === 74 || cycleCode === 75) {
        const [rT, zT, hx, hz] = target(b);
        if (!hx && !hz) { if (cycleCode === 74) g74e = (w.R || 0.5) * st.unit; else g75e = (w.R || 0.5) * st.unit; return; }
        const A = { x: st.x, z: st.z };
        if (cycleCode === 74) { // face (Z) peck drilling at current X
          const q = um(b, 'Q') || Math.abs(zT - A.z);
          const e = g74e || 0.5;
          let z = A.z;
          const dir = zT < A.z ? -1 : 1;
          while (dir * (zT - z) > 1e-9) {
            const nz = dir < 0 ? Math.max(zT, z - q) : Math.min(zT, z + q);
            move(A.x, nz, 'feed', line);
            z = nz;
            if (dir * (zT - z) > 1e-9) { move(A.x, z - dir * e, 'rapid', line); move(A.x, z, 'feed', line); }
          }
          move(A.x, A.z, 'rapid', line);
        } else { // groove peck in X
          const p = um(b, 'P') || Math.abs(rT - A.x) * 2;
          const step = p;
          const e = g75e || 0.5;
          let r = A.x;
          const dir = rT < A.x ? -1 : 1;
          while (dir * (rT - r) > 1e-9) {
            const nr = dir < 0 ? Math.max(rT, r - step) : Math.min(rT, r + step);
            move(nr, hz ? zT : A.z, 'feed', line);
            r = nr;
            if (dir * (rT - r) > 1e-9) { move(r - dir * e, hz ? zT : A.z, 'rapid', line); move(r, hz ? zT : A.z, 'feed', line); }
          }
          move(A.x, hz ? zT : A.z, 'rapid', line);
          if (hz) move(A.x, A.z, 'rapid', line);
        }
        return;
      }
      if (cycleCode === 76) {
        if (fanuc) {
          if (w.X === undefined && w.U === undefined && w.Z === undefined && w.W === undefined) {
            const P = w.P !== undefined ? Math.round(w.P) : 10060;
            g76first = { m: Math.max(1, Math.floor(P / 10000)), dmin: um(b, 'Q') || 0.05, fin: (w.R !== undefined ? (b.dot.R ? w.R : w.R / 1000) : 0.05) * st.unit };
            return;
          }
          const f = g76first || { m: 1, dmin: 0.05, fin: 0.05 };
          const [rT, zT] = target(b);
          const k = um(b, 'P') || 1, d1 = um(b, 'Q') || k / 3;
          const lead = (w.F || 1) * st.unit;
          const A = { x: st.x, z: st.z };
          const s = rT < A.x ? 1 : -1;
          let depth = 0;
          for (let n = 1; n < 200; n++) {
            let dn = d1 * Math.sqrt(n);
            if (dn - depth < f.dmin) dn = depth + f.dmin;
            if (dn >= k - f.fin) break;
            depth = dn;
            threadPass(rT + s * (k - depth), zT, A.x, A.z, lead, line);
          }
          for (let n = 0; n < f.m; n++) threadPass(rT, zT, A.x, A.z, lead, line);
        } else {
          // LinuxCNC: G76 P(pitch) Z I(peak offset) J(first depth) K(full depth)
          const pitch = (w.P || 1) * st.unit;
          const A = { x: st.x, z: st.z };
          const [, zT] = target(b);
          const I = (w.I || 0) * st.unit, J = Math.abs(w.J || 0.1) * st.unit, K = Math.abs(w.K || 1) * st.unit;
          const peak = A.x + I;
          const s = I <= 0 ? 1 : -1;
          let depth = 0;
          for (let n = 1; n < 200 && depth < K - 1e-9; n++) {
            depth = Math.min(K, J * Math.sqrt(n));
            threadPass(peak - s * depth, zT, A.x, A.z, pitch, line);
          }
        }
        return;
      }
      if (cycleCode === 90 || cycleCode === 92 || cycleCode === 94) {
        st.cycle = { code: cycleCode, R: (w.R || 0) * st.unit, F: w.F };
        if (cycleCode === 92 && w.F !== undefined) st.cycle.lead = w.F * st.unit;
        if (cycleCode === 92 && w.F === undefined && w.E !== undefined) st.cycle.lead = 25.4 / w.E;
      }
      const [r, z, hx, hz] = target(b);
      if (st.cycle && (hx || hz) && motion === null && !inContour) {
        const c = st.cycle;
        if (w.R !== undefined) c.R = w.R * st.unit * (c.code === 94 ? 1 : 1);
        if (c.code === 92 && w.F !== undefined) c.lead = w.F * st.unit;
        const A = { x: st.x, z: st.z };
        const rT = hx ? r : (c.lastR !== undefined ? c.lastR : A.x);
        const zT = hz ? z : (c.lastZ !== undefined ? c.lastZ : A.z);
        c.lastR = rT; c.lastZ = zT;
        if (c.code === 90) {
          move(rT + c.R, A.z, 'rapid', line);
          move(rT, zT, 'feed', line);
          move(A.x, zT, 'feed', line);
          move(A.x, A.z, 'rapid', line);
        } else if (c.code === 94) {
          move(A.x, zT + c.R, 'rapid', line);
          move(rT, zT, 'feed', line);
          move(rT, A.z, 'feed', line);
          move(A.x, A.z, 'rapid', line);
        } else {
          move(rT + c.R, A.z, 'rapid', line);
          move(rT, zT, 'thread', line, false, c.lead || 1);
          move(A.x, zT, 'rapid', line);
          move(A.x, A.z, 'rapid', line);
          if (!collect) stats.threadPasses++;
        }
        return;
      }

      if (motion !== null) st.motion = motion;
      if (!hx && !hz) return;
      switch (st.motion) {
        case 0: move(r, z, 'rapid', line); break;
        case 1: move(r, z, 'feed', line); break;
        case 2: case 3: arc(st.motion === 2, r, z, w, line); break;
        case 32: {
          const lead = (w.F !== undefined ? w.F : (w.K !== undefined ? w.K : 1)) * st.unit;
          move(r, z, 'thread', line, false, lead);
          if (!collect) stats.threadPasses++;
          break;
        }
      }
    }

    for (let bi = 0; bi < blocks.length && !st.ended; bi++) {
      const next = execBlock(blocks[bi], bi, false);
      if (typeof next === 'number') bi = next;
    }

    unknown.forEach((ln, k) => warnings.push({ line: ln, msg: 'ไม่รองรับคำสั่ง ' + k + ' (ข้ามไป)' }));
    warnings.sort((a, b) => a.line - b.line);
    if (!isFinite(stats.bounds.min[0])) stats.bounds = { min: [0, 0, 0], max: [0, 0, 0] };
    if (!isFinite(stats.cutBounds.min[0])) stats.cutBounds = JSON.parse(JSON.stringify(stats.bounds));
    if (!isFinite(stats.minF)) stats.minF = 0;
    stats.totalTime = t;
    stats.moves = moves.length;
    stats.tools = Array.from(stats.tools);
    const lineToMove = new Int32Array(lines.length + 2).fill(-1);
    for (let i = moves.length - 1; i >= 0; i--) lineToMove[moves[i].line] = i;
    return { moves, stats, warnings, events, totalTime: t, lineToMove, options: opts, lathe: true };
  }

  // ---------------------------------------------------------------------------
  function simplifyPolyline(pts, tol) {
    if (pts.length < 3) return pts;
    const keep = new Uint8Array(pts.length);
    keep[0] = keep[pts.length - 1] = 1;
    const stack = [[0, pts.length - 1]];
    while (stack.length) {
      const [a, b] = stack.pop();
      const [x1, y1] = pts[a], [x2, y2] = pts[b];
      const dx = x2 - x1, dy = y2 - y1, L = Math.hypot(dx, dy);
      let md = 0, mi = -1;
      for (let i = a + 1; i < b; i++) {
        const d = L < 1e-12 ? Math.hypot(pts[i][0] - x1, pts[i][1] - y1) : Math.abs(dy * pts[i][0] - dx * pts[i][1] + x2 * y1 - y2 * x1) / L;
        if (d > md) { md = d; mi = i; }
      }
      if (md > tol && mi > 0) { keep[mi] = 1; stack.push([a, mi], [mi, b]); }
    }
    return pts.filter((_, i) => keep[i]);
  }

  class LatheSim {
    // stock: {D, L, face, bore}; tools: table from parseToolTable; nose, edge, drillD defaults
    constructor(stock, cfg) {
      this.R = stock.D / 2;
      this.face = stock.face;
      this.zMin = stock.face - stock.L;
      this.L = stock.L;
      this.n = Math.max(50, Math.min(3000, Math.ceil(stock.L / 0.04)));
      this.dz = stock.L / this.n;
      this.rOut = new Float32Array(this.n).fill(this.R);
      this.rIn = new Float32Array(this.n).fill(Math.max(0, (stock.bore || 0) / 2));
      // lead of the thread cut into each cell (0 = none), outside and inside; the 3D view
      // draws those stretches as a real helix
      this.thrOut = new Float32Array(this.n);
      this.thrIn = new Float32Array(this.n);
      this.cfg = cfg;
      this.carvedIndex = 0;
      this.version = 0;
    }
    zc(i) { return this.zMin + (i + 0.5) * this.dz; }
    toolOf(t) {
      const tt = this.cfg.tools[t];
      return tt || { type: 'turn', size: 0 };
    }
    cell(z) { return Math.floor((z - this.zMin) / this.dz); }

    // apply the tool at tip position (z, r)
    stamp(z, r, tool, thread) {
      const rn = this.cfg.nose, edge = this.cfg.edge;
      let changed = false;
      const type = tool.type;
      const range = (a, b) => [Math.max(0, this.cell(a)), Math.min(this.n - 1, this.cell(b))];
      if (thread) {
        const lead = thread.lead, tan30 = Math.tan(Math.PI / 6);
        const half = lead / 2;
        const [i0, i1] = range(z - half, z + half);
        for (let i = i0; i <= i1; i++) {
          const d = Math.abs(this.zc(i) - z);
          const low = r + d / tan30;
          if (this.rIn[i] > 0 && r < (this.rIn[i] + this.rOut[i]) / 2) {
            const high = r - d / tan30;
            if (high > this.rIn[i]) { this.rIn[i] = Math.min(high, this.rOut[i]); changed = true; }
          } else if (low < this.rOut[i]) { this.rOut[i] = Math.max(low, this.rIn[i]); changed = true; }
        }
        return changed;
      }
      if (type === 'drill') {
        if (Math.abs(r) > 0.3) return false;
        const rd = (tool.size || this.cfg.drillD) / 2;
        const [i0, i1] = range(z, this.face + 1);
        for (let i = i0; i <= i1; i++) if (this.rIn[i] < rd && this.rOut[i] > 0) { this.rIn[i] = Math.min(rd, this.rOut[i]); changed = true; }
        return changed;
      }
      let lo, hi;
      if (type === 'groove' || type === 'part') { lo = z; hi = z + Math.max(0.1, tool.size || 3); }
      else if (type === 'bore') { lo = z - rn; hi = z + edge; }
      else { lo = z - rn; hi = z + edge; }
      const [i0, i1] = range(lo, hi);
      for (let i = i0; i <= i1; i++) {
        const zc = this.zc(i);
        let off = 0;
        if (type !== 'groove' && type !== 'part' && zc < z) { const d = z - zc; off = rn - Math.sqrt(Math.max(0, rn * rn - d * d)); }
        const rin = this.rIn[i], rout = this.rOut[i];
        if (rout <= 0) continue;
        if (type === 'bore' || (rin > 0 && r < (rin + rout) / 2)) {
          if (r <= rin) continue;           // inside the hole: air
          const high = r - off;
          if (high > rin) { this.rIn[i] = Math.min(high, rout); changed = true; }
          if (this.rIn[i] >= this.rOut[i]) { this.rIn[i] = 0; this.rOut[i] = 0; }
        } else {
          const low = r + off;
          if (low < rout) {
            this.rOut[i] = Math.max(low, 0);
            if (this.rOut[i] <= rin + 1e-6) { this.rOut[i] = 0; this.rIn[i] = 0; }
            changed = true;
          }
        }
      }
      return changed;
    }

    carveMove(m, toPos) {
      const z0 = m.x0, r0 = m.y0, z1 = toPos ? toPos.x : m.x1, r1 = toPos ? toPos.y : m.y1;
      if (Math.min(r0, r1) >= this.R + 0.01 && !(m.thread)) return false;
      if (Math.max(z0, z1) < this.zMin - 5) return false;
      let tool = this.toolOf(m.tool);
      if (tool.type === 'turn' && Math.max(Math.abs(r0), Math.abs(r1)) < 0.3 && Math.abs(z1 - z0) > Math.abs(r1 - r0)) tool = { type: 'drill', size: 0 };
      const thread = m.thread ? { lead: m.fRaw || 1 } : null;
      if (thread && Math.abs(z1 - z0) > 1e-6) { // (also while the pass is still shorter than one lead)
        // one V every lead from the start of the pass, so every pass lands in the same grooves
        const lz = Math.abs(z1 - z0), k1 = Math.floor(lz / thread.lead + 1e-6);
        let tch = false;
        const zm = (z0 + z1) / 2, im = Math.max(0, Math.min(this.n - 1, this.cell(zm)));
        const inner = this.rIn[im] > 0 && (r0 + r1) / 2 < (this.rIn[im] + this.rOut[im]) / 2;
        for (let k = 0; k <= k1; k++) {
          const f = (k * thread.lead) / lz;
          if (this.stamp(z0 + (z1 - z0) * f, r0 + (r1 - r0) * f, tool, thread)) tch = true;
        }
        if (tch) { // remember the threaded length (crests included) for the 3D helix
          const zEnd = z0 + (z1 - z0) * (k1 * thread.lead) / lz, h = thread.lead / 2;
          const a = Math.max(0, this.cell(Math.min(z0, zEnd) - h)), b = Math.min(this.n - 1, this.cell(Math.max(z0, zEnd) + h));
          const arr = inner ? this.thrIn : this.thrOut;
          for (let i = a; i <= b; i++) if (this.rOut[i] > 0) arr[i] = thread.lead;
        }
        return tch;
      }
      const len = Math.hypot(z1 - z0, r1 - r0);
      const step = thread ? Math.max(this.dz, m.fRaw || 1) : this.dz * 0.5;
      const n = Math.max(1, Math.ceil(len / step));
      let ch = false;
      for (let s = 0; s <= n; s++) {
        const f = s / n;
        if (this.stamp(z0 + (z1 - z0) * f, r0 + (r1 - r0) * f, tool, thread)) ch = true;
      }
      return ch;
    }

    carveTo(moves, to, pos, budgetMs) {
      if (to < this.carvedIndex) { this.rOut.fill(this.R); this.rIn.fill(this.bore0); this.thrOut.fill(0); this.thrIn.fill(0); this.carvedIndex = 0; this.version++; }
      const t0 = performance.now();
      let ch = false;
      while (this.carvedIndex < to) {
        const m = moves[this.carvedIndex];
        if (m.len > 0 && this.carveMove(m)) ch = true;
        this.carvedIndex++;
        if (budgetMs && performance.now() - t0 > budgetMs) break;
      }
      if (pos && this.carvedIndex === to && pos.i >= 0) {
        const m = moves[pos.i];
        if (m && m.len > 0 && this.carveMove(m, pos)) ch = true;
      }
      if (ch) this.version++;
      return this.carvedIndex >= to;
    }

    // simplified outline for drawing: arrays of [z, r]
    // Outer and inner profile as [z, r] polylines. Cell values are joined at cell centres
    // and simplified (Ramer-Douglas-Peucker, 0.02 mm), so a taper is one smooth line instead
    // of thousands of tiny steps (which showed as stripes), while shoulders, grooves and
    // threads stay sharp.
    outline(tol) {
      tol = tol === undefined ? 0.02 : tol;
      const mk = (arr) => {
        const pts = [[this.zMin, arr[0]]];
        for (let i = 0; i < this.n; i++) pts.push([this.zMin + (i + 0.5) * this.dz, arr[i]]);
        pts.push([this.zMin + this.n * this.dz, arr[this.n - 1]]);
        return simplifyPolyline(pts, tol);
      };
      return { outer: mk(this.rOut), inner: mk(this.rIn) };
    }

    // The part split into solid pieces (cells with material: rOut > rIn). A faced-off end or a
    // parted-off gap is left out, so an end face only spans the ring between bore and outside
    // instead of being drawn as a full disc over the hole. [{ outer, inner, z0, z1 }]
    parts(tol) {
      tol = tol === undefined ? 0.02 : tol;
      const out = [], solid = (k) => this.rOut[k] > this.rIn[k] + 1e-4;
      let i = 0;
      while (i < this.n) {
        if (!solid(i)) { i++; continue; }
        let j = i;
        while (j + 1 < this.n && solid(j + 1)) j++;
        const z0 = this.zMin + i * this.dz, z1 = this.zMin + (j + 1) * this.dz;
        const mk = (arr) => {
          const pts = [[z0, arr[i]]];
          for (let k = i; k <= j; k++) pts.push([this.zMin + (k + 0.5) * this.dz, arr[k]]);
          pts.push([z1, arr[j]]);
          return simplifyPolyline(pts, tol);
        };
        out.push({ outer: mk(this.rOut), inner: mk(this.rIn), z0, z1 });
        i = j + 1;
      }
      return out;
    }

    // threaded stretches: [{ z0, z1, lead, inner }] (only those at least one lead long)
    threadRuns() {
      const runs = [];
      for (const [arr, inner] of [[this.thrOut, false], [this.thrIn, true]]) {
        let i = 0;
        while (i < this.n) {
          if (!arr[i]) { i++; continue; }
          const lead = arr[i]; let j = i;
          while (j + 1 < this.n && arr[j + 1] === lead) j++;
          const z0 = this.zMin + i * this.dz, z1 = this.zMin + (j + 1) * this.dz;
          if (z1 - z0 >= lead) runs.push({ z0, z1, lead, inner, i0: i, i1: j });
          i = j + 1;
        }
      }
      return runs;
    }

    volumeRemoved() {
      let v = 0;
      const full = this.R * this.R - (this.bore0 * this.bore0);
      for (let i = 0; i < this.n; i++) v += (full - (this.rOut[i] * this.rOut[i] - this.rIn[i] * this.rIn[i])) * Math.PI * this.dz;
      return v;
    }
  }
  // remember original bore for resets
  const _ctor = LatheSim;
  function makeSim(stock, cfg) { const s = new _ctor(stock, cfg); s.bore0 = Math.max(0, (stock.bore || 0) / 2); return s; }

  // ---------------------------------------------------------------------------
  // Example programs (Fanuc, diameter mode)
  function exampleShaft() {
    return [
      'O0001 (เพลาขั้นบันได: ปาดหน้า + G71 กลึงหยาบ + G70 กลึงละเอียด)',
      '(ชิ้นงาน Ø50 x 80 mm  วัสดุ: เหล็ก S45C)',
      'G21 G40 G99',
      'G28 U0 W0',
      'T0101 (มีดกลึงหยาบ R0.8)',
      'G50 S2500',
      'G96 S180 M03',
      'G00 X54 Z2 M08',
      '(--- ปาดหน้า ---)',
      'G94 X-1.6 Z0.5 F0.15',
      'Z0',
      '(--- กลึงหยาบ ---)',
      'G00 X52 Z2',
      'G71 U1.5 R0.5',
      'G71 P10 Q20 U0.4 W0.1 F0.25',
      'N10 G00 X16',
      'G01 Z0 F0.1',
      'X20 Z-2',
      'Z-15',
      'X26',
      'X30 Z-17',
      'Z-35',
      'X40 Z-50',
      'G02 X46 Z-53 R3',
      'G01 Z-65',
      'N20 X52',
      'G00 X100 Z100',
      '(--- กลึงละเอียด ---)',
      'T0202 (มีดกลึงละเอียด R0.4)',
      'G96 S220 M03',
      'G00 X52 Z2',
      'G70 P10 Q20',
      'G00 X100 Z100 M09',
      'M05',
      'M30'
    ].join('\n');
  }

  function exampleThread() {
    return [
      'O0002 (กลึงร่อง + ตัดเกลียว M20x1.5 + ตัดขาด)',
      '(ชิ้นงาน Ø30 x 60 mm)',
      'G21 G99',
      'G28 U0 W0',
      'T0101 (มีดกลึง)',
      'G50 S2500',
      'G96 S160 M03',
      'G00 X32 Z2 M08',
      'G94 X-1.6 Z0 F0.12',
      '(--- G90 กลึงปอกลงทีละขั้น ---)',
      'G00 X32 Z2',
      'G90 X27 Z-40 F0.25',
      'X24',
      'X21',
      'X20',
      'G00 X100 Z100',
      '(--- กลึงร่องหลบเกลียว กว้าง 3 ---)',
      'T0303 (มีดกลึงร่อง กว้าง 3)',
      'G97 S600 M03',
      'G00 X24 Z-23',
      'G75 R0.3',
      'G75 X16.5 P1000 F0.05',
      'G00 X100 Z100',
      '(--- ตัดเกลียว M20x1.5 ด้วย G76 ---)',
      'T0606 (มีดกลึงเกลียว 60 องศา)',
      'G97 S700 M03',
      'G00 X22 Z5',
      'G76 P020060 Q50 R0.03',
      'G76 X18.16 Z-21 P920 Q350 F1.5',
      'G00 X100 Z100',
      '(--- ตัดขาด ---)',
      'T0303',
      'G97 S500 M03',
      'G00 X32 Z-48',
      'G01 X-0.5 F0.05',
      'G00 X100',
      'Z100 M09',
      'M05',
      'M30'
    ].join('\n');
  }

  function exampleBore() {
    return [
      'O0003 (บูชคว้านรู: เจาะนำ G74 + คว้านรู G71 แบบใน)',
      '(ชิ้นงาน Ø60 x 50 mm)',
      'G21 G99',
      'G28 U0 W0',
      'T0101 (มีดกลึงนอก)',
      'G50 S2000',
      'G96 S170 M03',
      'G00 X64 Z2 M08',
      'G94 X-1.6 Z0 F0.15',
      'G00 X62 Z2',
      'G71 U2 R0.5',
      'G71 P30 Q40 U0.3 W0.05 F0.25',
      'N30 G00 X52',
      'G01 Z0 F0.12',
      'X56 Z-2',
      'Z-40',
      'N40 X62',
      'G70 P30 Q40',
      'G00 X100 Z100',
      '(--- เจาะรูนำ Ø20 แบบถอยเศษ ---)',
      'T0404 (ดอกสว่าน Ø20)',
      'G97 S500 M03',
      'G00 X0 Z5',
      'G74 R1',
      'G74 Z-45 Q8000 F0.12',
      'G00 Z100',
      '(--- คว้านรู Ø32 ลึก 25 และ Ø26 ทะลุ ---)',
      'T0505 (มีดคว้านรู)',
      'G96 S150 M03',
      'G00 X18 Z2',
      'G71 U1 R0.3',
      'G71 P50 Q60 U-0.3 W0.05 F0.15',
      'N50 G00 X36',
      'G01 Z0 F0.08',
      'X32 Z-2',
      'Z-25',
      'X26',
      'Z-45',
      'N60 X18',
      'G70 P50 Q60',
      'G00 Z100',
      'X100 M09',
      'M05',
      'M30'
    ].join('\n');
  }

  // Step-shaft program generator: segs = [[dia, len], ...] from the face toward the chuck
  function shaftProgram(o) {
    const f3 = (v) => String(Math.round(v * 1000) / 1000);
    const L = [];
    const D = o.stockD;
    L.push('O1000 (เพลาขั้นบันได – สร้างโดย G-code Sim 3D)');
    L.push('(ชิ้นงาน Ø' + f3(D) + ', ส่วน: ' + o.segs.map((s) => 'Ø' + s[0] + 'x' + s[1]).join(' / ') + ')');
    L.push('G21 G40 G99', 'G28 U0 W0', 'T0101 (มีดกลึงหยาบ)', 'G50 S' + f3(o.maxRpm), 'G96 S' + f3(o.css) + ' M03');
    L.push('G00 X' + f3(D + 4) + ' Z2 M08');
    if (o.face) { L.push('G94 X-1.6 Z' + f3(o.faceStock) + ' F' + f3(o.finFeed), 'Z0'); }
    L.push('G00 X' + f3(D + 2) + ' Z2');
    L.push('G71 U' + f3(o.doc) + ' R0.5');
    L.push('G71 P100 Q200 U' + f3(o.allowX) + ' W' + f3(o.allowZ) + ' F' + f3(o.roughFeed));
    const c = o.chamfer;
    let z = 0;
    const totalLen = o.segs.reduce((a, sg) => a + sg[1], 0);
    const segs = o.segs.map((sg) => sg.slice());
    const first = segs[0][0];
    L.push('N100 G00 X' + f3(Math.max(0, first - 2 * c)));
    L.push('G01 Z0 F' + f3(o.finFeed));
    if (c > 0) L.push('X' + f3(first) + ' Z' + f3(-c));
    for (let i = 0; i < segs.length; i++) {
      const [d, len] = segs[i];
      z -= len;
      L.push('G01 Z' + f3(z));
      const nd = i + 1 < segs.length ? segs[i + 1][0] : D + 2;
      if (i + 1 < segs.length && c > 0 && nd > d) { L.push('X' + f3(nd - 2 * c)); L.push('X' + f3(nd) + ' Z' + f3(z - c)); z -= c; segs[i + 1] = [nd, Math.max(0, segs[i + 1][1] - c)]; }
      else L.push('X' + f3(nd));
    }
    L[L.length - 1] = 'N200 ' + L[L.length - 1];
    L.push('G00 X100 Z100', 'T0202 (มีดกลึงละเอียด)', 'G96 S' + f3(o.css * 1.2) + ' M03', 'G00 X' + f3(D + 2) + ' Z2', 'G70 P100 Q200', 'G00 X100 Z100');
    if (o.part) {
      L.push('T0303 (มีดตัดขาด กว้าง ' + f3(o.partW) + ', อ้างอิงมุมซ้าย)', 'G97 S500 M03', 'G00 X' + f3(D + 2) + ' Z' + f3(-totalLen - o.partW), 'G01 X-0.5 F0.05', 'G00 X100', 'Z100');
    }
    L.push('M09', 'M05', 'M30');
    return L.join('\n');
  }

  // 3-jaw power chuck proportions for a bar of radius R (mm), shared by the 2D and 3D views.
  // Stepped top jaws sit on master jaws that slide in guideways cut in the chuck face;
  // the gripping step closes onto the bar's surface.
  // The chuck is a standard size (smallest one whose jaws can open to the bar); the chuck
  // itself does not change with the bar: its jaws slide in for small bars and out for big ones.
  const CHUCK_SIZES = [130, 160, 200, 250, 315, 400, 500, 630];
  function chuckDims(R) {
    let Dc = CHUCK_SIZES.find((D) => R <= D * 0.25);  // jaws open to half the chuck diameter
    if (!Dc) Dc = Math.ceil(R / 0.25);
    const Rc = Dc / 2;                               // chuck body radius
    const Lc = Math.max(30, Rc * 0.7);               // body length
    const w = Rc * 0.25;                             // jaw width
    const ws = w + 0.8;                              // guideway width
    const rb = Rc * 0.28;                            // through bore
    const Lj = Rc * 0.42;                            // top jaw radial length
    const s1 = Lj * 0.24, s2 = Lj * 0.24, s3 = Lj - s1 - s2; // radial steps
    const grip = Math.min(30, Math.max(8, Rc * 0.16));
    const H1 = grip, H2 = grip * 0.66, H3 = Math.max(4, grip * 0.4); // axial step heights
    const Dp = Math.min(7, Math.max(2.5, Lc * 0.1)); // guideway depth
    const lift = 0.8;                                // master jaw stands this far out of the face
    return { Dc, Rc, Lc, grip, w, ws, rb, Lj, s1, s2, s3, H1, H2, H3, Dp, lift,
      open: Math.max(4, Rc * 0.06),                  // how far the jaws open to load a bar
      Lb: Math.min(30, Math.max(8, Lc * 0.28)),      // back plate
      Ls: Lc * 0.6 };                                // spindle nose
  }

  global.LatheGCode = { parse, chuckDims, parseToolTable, defaultOptions, makeSim, shaftProgram,
    examples: [
      { name: 'เพลาขั้นบันได (G71 + G70)', make: exampleShaft },
      { name: 'ร่อง + เกลียว M20 (G90/G75/G76)', make: exampleThread },
      { name: 'บูชคว้านรู (G74 เจาะ + G71 ใน)', make: exampleBore }
    ] };
})(window);
