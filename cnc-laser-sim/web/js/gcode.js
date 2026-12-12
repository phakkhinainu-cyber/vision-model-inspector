/* G-code parser / interpreter
 * Turns G-code text into a flat list of linear moves (arcs and canned cycles
 * are expanded) with timing, so the viewers and the player can work on one
 * simple structure.
 */
(function (global) {
  'use strict';

  const DEG = Math.PI / 180;

  function defaultOptions() {
    return {
      rapidRate: 3000,      // mm/min used for G0 time estimate
      defaultFeed: 500,     // mm/min when no F was given
      laserMaxS: 1000,      // S value meaning 100% laser power
      homeX: 0, homeY: 0, homeZ: 50,
      arcSegLen: 0.5,       // max chord length (mm) when flattening arcs
      mode: 'cnc'           // 'cnc' | 'laser'
    };
  }

  // Strip comments: (...) and ; to end of line. Return {code, comment}
  function stripComments(line) {
    let out = '', comment = '', depth = 0;
    for (let i = 0; i < line.length; i++) {
      const c = line[i];
      if (depth === 0 && c === ';') { comment += line.slice(i + 1); break; }
      if (c === '(') { depth++; continue; }
      if (c === ')') { if (depth > 0) depth--; continue; }
      if (depth > 0) comment += c; else out += c;
    }
    return { code: out, comment: comment.trim() };
  }

  const WORD_RE = /([A-Za-z])\s*([-+]?(?:\d+\.?\d*|\.\d+))/g;

  function parse(text, opts) {
    opts = Object.assign(defaultOptions(), opts || {});
    const lines = text.split(/\r?\n/);
    const moves = [];      // {x0,y0,z0,x1,y1,z1,type,line,feed,s,laser,power,t0,dur,tool}
    const warnings = [];
    const unknown = new Map();

    // Modal state
    const st = {
      x: 0, y: 0, z: 0,
      motion: 0,           // 0,1,2,3, 81,82,83,73, 80
      abs: true,
      arcAbs: false,       // G90.1 => IJK absolute
      plane: 17,
      unit: 1,             // 1 = mm, 25.4 = inch
      feed: 0,
      s: 0,
      spindle: 5,          // 3,4,5
      coolant: false,
      tool: 0,
      offX: 0, offY: 0, offZ: 0, // G92 offsets
      retract: 98,         // G98 / G99
      cycleZ: null, cycleR: null, cycleQ: null, cycleP: 0,
      cycleInitZ: 0,
      ended: false
    };

    let t = 0;
    const stats = {
      lines: lines.length, rapidDist: 0, cutDist: 0, laserDist: 0,
      laserTime: 0, arcs: 0, dwell: 0, tools: new Set(),
      maxS: 0, minF: Infinity, maxF: 0, toolChanges: 0, pauses: 0,
      bounds: { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] },
      cutBounds: { min: [Infinity, Infinity, Infinity], max: [-Infinity, -Infinity, -Infinity] },
      units: 'mm'
    };
    const events = []; // {line, t, text} for tool change, pause, dwell, etc.

    function extend(b, x, y, z) {
      if (x < b.min[0]) b.min[0] = x; if (x > b.max[0]) b.max[0] = x;
      if (y < b.min[1]) b.min[1] = y; if (y > b.max[1]) b.max[1] = y;
      if (z < b.min[2]) b.min[2] = z; if (z > b.max[2]) b.max[2] = z;
    }

    function laserOn(rapid) {
      return !rapid && (st.spindle === 3 || st.spindle === 4) && st.s > 0;
    }

    function pushMove(x1, y1, z1, rapid, lineNo, isArc) {
      const x0 = st.x, y0 = st.y, z0 = st.z;
      const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
      const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
      if (len < 1e-9) { st.x = x1; st.y = y1; st.z = z1; return; }
      let feed = rapid ? opts.rapidRate : st.feed;
      if (!rapid && !(feed > 0)) {
        feed = opts.defaultFeed;
        if (!st._warnedFeed) {
          warnings.push({ line: lineNo, msg: 'ไม่มีค่า F (ฟีด) – ใช้ค่าเริ่มต้น ' + opts.defaultFeed + ' mm/min' });
          st._warnedFeed = true;
        }
      }
      const dur = len / feed * 60;
      const isLaser = opts.mode === 'laser';
      const lon = isLaser && laserOn(rapid);
      const power = lon ? Math.min(1, st.s / opts.laserMaxS) : 0;
      const m = {
        x0, y0, z0, x1, y1, z1,
        rapid, arc: !!isArc, line: lineNo, feed, s: st.s,
        spindle: st.spindle, laser: lon, power, len,
        t0: t, dur, tool: st.tool
      };
      moves.push(m);
      t += dur;
      if (rapid) stats.rapidDist += len;
      else {
        stats.cutDist += len;
        if (feed < stats.minF) stats.minF = feed;
        if (feed > stats.maxF) stats.maxF = feed;
        extend(stats.cutBounds, x0, y0, z0); extend(stats.cutBounds, x1, y1, z1);
      }
      if (lon) { stats.laserDist += len; stats.laserTime += dur; }
      extend(stats.bounds, x0, y0, z0); extend(stats.bounds, x1, y1, z1);
      st.x = x1; st.y = y1; st.z = z1;
    }

    function addDwell(sec, lineNo) {
      if (!(sec > 0)) return;
      events.push({ line: lineNo, t, text: 'หน่วงเวลา ' + sec.toFixed(2) + ' s' });
      // represent dwell as a zero-length move so playback time is correct
      moves.push({
        x0: st.x, y0: st.y, z0: st.z, x1: st.x, y1: st.y, z1: st.z,
        rapid: true, arc: false, line: lineNo, feed: 0, s: st.s, spindle: st.spindle,
        laser: false, power: 0, len: 0, t0: t, dur: sec, tool: st.tool, dwell: true
      });
      t += sec; stats.dwell += sec;
    }

    // Arc in the active plane. a/b = in-plane axes, c = linear axis
    function arc(cw, target, words, lineNo) {
      const pl = st.plane;
      const ax = pl === 17 ? [0, 1, 2] : pl === 18 ? [2, 0, 1] : [1, 2, 0];
      // map xyz arrays
      const cur = [st.x, st.y, st.z];
      const end = target;
      const a0 = cur[ax[0]], b0 = cur[ax[1]], c0 = cur[ax[2]];
      const a1 = end[ax[0]], b1 = end[ax[1]], c1 = end[ax[2]];
      let ca, cb;
      const u = st.unit;
      if (words.R !== undefined) {
        let r = words.R * u;
        const dx = a1 - a0, dy = b1 - b0;
        const d2 = dx * dx + dy * dy;
        if (d2 < 1e-12) { warnings.push({ line: lineNo, msg: 'อาร์คแบบ R ใช้วงกลมเต็มวงไม่ได้' }); return; }
        let h2 = r * r - d2 / 4;
        if (h2 < 0) {
          if (h2 < -1e-3 * r * r) warnings.push({ line: lineNo, msg: 'ค่า R เล็กเกินไปสำหรับระยะของอาร์ค' });
          h2 = 0;
        }
        let h = Math.sqrt(h2) / Math.sqrt(d2);
        // choose side: for CW with positive R center on right
        if (!cw) h = -h;
        if (r < 0) h = -h; // negative R => >180°
        ca = a0 + dx / 2 + h * dy;
        cb = b0 + dy / 2 - h * dx;
      } else {
        const ijk = [words.I, words.J, words.K];
        const oa = ijk[ax[0]], ob = ijk[ax[1]];
        if (oa === undefined && ob === undefined) {
          warnings.push({ line: lineNo, msg: 'อาร์คไม่มีค่า I/J/K หรือ R' });
          pushMove(end[0], end[1], end[2], false, lineNo);
          return;
        }
        if (st.arcAbs) {
          ca = oa !== undefined ? oa * u + [st.offX, st.offY, st.offZ][ax[0]] : a0;
          cb = ob !== undefined ? ob * u + [st.offX, st.offY, st.offZ][ax[1]] : b0;
        } else {
          ca = a0 + (oa || 0) * u;
          cb = b0 + (ob || 0) * u;
        }
      }
      const r0 = Math.hypot(a0 - ca, b0 - cb);
      const r1 = Math.hypot(a1 - ca, b1 - cb);
      if (Math.abs(r0 - r1) > 0.01 + 0.001 * r0) {
        warnings.push({ line: lineNo, msg: 'รัศมีอาร์คต้น/ปลายไม่เท่ากัน (' + r0.toFixed(3) + ' / ' + r1.toFixed(3) + ')' });
      }
      let s0 = Math.atan2(b0 - cb, a0 - ca);
      let s1 = Math.atan2(b1 - cb, a1 - ca);
      let sweep = s1 - s0;
      // axis order (G18 = Z,X) already gives the standard orientation
      const cwEff = cw;
      if (cwEff) { if (sweep >= -1e-9) sweep -= 2 * Math.PI; }
      else { if (sweep <= 1e-9) sweep += 2 * Math.PI; }
      // P word: number of extra turns
      if (words.P !== undefined && words.P > 1) {
        sweep += (cwEff ? -1 : 1) * 2 * Math.PI * (Math.round(words.P) - 1);
      }
      const rr = (r0 + r1) / 2;
      const arcLen = Math.abs(sweep) * rr;
      let n = Math.ceil(arcLen / Math.max(0.05, Math.min(opts.arcSegLen, rr * 0.25 + 0.05)));
      n = Math.max(4, Math.min(2000, n));
      stats.arcs++;
      for (let i = 1; i <= n; i++) {
        const f = i / n;
        const ang = s0 + sweep * f;
        const rad = r0 + (r1 - r0) * f;
        const p = [0, 0, 0];
        p[ax[0]] = ca + Math.cos(ang) * rad;
        p[ax[1]] = cb + Math.sin(ang) * rad;
        p[ax[2]] = c0 + (c1 - c0) * f;
        if (i === n) { p[ax[0]] = a1; p[ax[1]] = b1; }
        pushMove(p[0], p[1], p[2], false, lineNo, true);
      }
    }

    function cannedCycle(code, words, target, lineNo) {
      const u = st.unit;
      if (words.Z !== undefined) st.cycleZ = target[2];
      if (words.R !== undefined) st.cycleR = st.abs ? words.R * u + st.offZ : st.z + words.R * u;
      if (words.Q !== undefined) st.cycleQ = Math.abs(words.Q * u);
      if (words.P !== undefined) st.cycleP = words.P;
      if (st.cycleZ === null || st.cycleR === null) {
        warnings.push({ line: lineNo, msg: 'รอบเจาะ G' + code + ' ขาดค่า Z หรือ R' });
        return;
      }
      const L = Math.max(1, Math.round(words.L || 1));
      for (let k = 0; k < L; k++) {
        let tx = target[0], ty = target[1];
        if (!st.abs && k > 0) { tx = st.x + (target[0] - st.x0cycle); ty = st.y + (target[1] - st.y0cycle); }
        const clearZ = Math.max(st.z, st.cycleR);
        pushMove(st.x, st.y, clearZ, true, lineNo);
        pushMove(tx, ty, clearZ, true, lineNo);
        pushMove(tx, ty, st.cycleR, true, lineNo);
        const zb = st.cycleZ, zr = st.cycleR;
        if ((code === 83 || code === 73) && st.cycleQ > 0) {
          let depth = zr;
          while (depth > zb + 1e-9) {
            const next = Math.max(zb, depth - st.cycleQ);
            pushMove(tx, ty, next, false, lineNo);
            depth = next;
            if (depth > zb + 1e-9) {
              if (code === 83) {
                pushMove(tx, ty, zr, true, lineNo);
                pushMove(tx, ty, Math.min(zr, depth + 0.5), true, lineNo);
              } else {
                pushMove(tx, ty, Math.min(zr, depth + 0.3), true, lineNo);
              }
            }
          }
        } else {
          pushMove(tx, ty, zb, false, lineNo);
        }
        if (code === 82 || code === 83) addDwell(st.cycleP > 50 ? st.cycleP / 1000 : st.cycleP, lineNo);
        const rz = st.retract === 98 ? Math.max(st.cycleInitZ, zr) : zr;
        pushMove(tx, ty, rz, true, lineNo);
      }
    }

    for (let li = 0; li < lines.length && !st.ended; li++) {
      const raw = lines[li];
      const lineNo = li + 1;
      let { code } = stripComments(raw);
      code = code.replace(/^\s*\//, '').trim(); // block delete
      if (!code || code === '%') continue;

      const words = {};
      const gCodes = [];
      const mCodes = [];
      WORD_RE.lastIndex = 0;
      let m;
      while ((m = WORD_RE.exec(code)) !== null) {
        const L = m[1].toUpperCase();
        const v = parseFloat(m[2]);
        if (L === 'G') gCodes.push(v);
        else if (L === 'M') mCodes.push(v);
        else words[L] = v;
      }

      let motionThisLine = null;
      let nonModal = null;
      for (const g of gCodes) {
        const gi = Math.round(g * 10) / 10;
        switch (gi) {
          case 0: case 1: case 2: case 3: motionThisLine = gi; break;
          case 4: nonModal = 4; break;
          case 10: break;
          case 17: case 18: case 19: st.plane = gi; break;
          case 20: st.unit = 25.4; stats.units = 'inch'; break;
          case 21: st.unit = 1; break;
          case 28: nonModal = 28; break;
          case 28.1: case 30: case 30.1: nonModal = 28; break;
          case 38.2: case 38.3: case 38.4: case 38.5: motionThisLine = 1; break;
          case 40: case 41: case 42: case 43: case 43.1: case 49: break;
          case 53: break;
          case 54: case 55: case 56: case 57: case 58: case 59: case 59.1: case 59.2: case 59.3: break;
          case 61: case 61.1: case 64: break;
          case 73: case 81: case 82: case 83: case 85: case 86: case 89:
            motionThisLine = gi === 85 || gi === 86 || gi === 89 ? 81 : gi;
            st.cycleInitZ = st.z;
            break;
          case 80: st.motion = 80; motionThisLine = null; break;
          case 90: st.abs = true; break;
          case 91: st.abs = false; break;
          case 90.1: st.arcAbs = true; break;
          case 91.1: st.arcAbs = false; break;
          case 92: nonModal = 92; break;
          case 92.1: st.offX = st.offY = st.offZ = 0; break;
          case 93: case 94: case 95: break;
          case 98: st.retract = 98; break;
          case 99: st.retract = 99; break;
          default:
            unknown.set('G' + gi, (unknown.get('G' + gi) || lineNo));
        }
      }

      if (words.F !== undefined) st.feed = words.F * st.unit;
      if (words.S !== undefined) { st.s = words.S; if (st.s > stats.maxS) stats.maxS = st.s; }
      if (words.T !== undefined) st.pendingTool = words.T;

      for (const mc of mCodes) {
        switch (Math.round(mc)) {
          case 0: case 1: stats.pauses++; events.push({ line: lineNo, t, text: 'หยุดชั่วคราว M' + mc }); break;
          case 2: case 30: st.ended = true; break;
          case 3: st.spindle = 3; break;
          case 4: st.spindle = 4; break;
          case 5: st.spindle = 5; break;
          case 6:
            if (st.pendingTool !== undefined) st.tool = st.pendingTool;
            stats.toolChanges++; stats.tools.add(st.tool);
            events.push({ line: lineNo, t, text: 'เปลี่ยนทูล T' + st.tool });
            break;
          case 7: case 8: st.coolant = true; break;
          case 9: st.coolant = false; break;
          case 106: case 107: break; // fan
          case 82: case 83: case 84: case 104: case 109: case 140: case 190: break;
          default: unknown.set('M' + mc, unknown.get('M' + mc) || lineNo);
        }
      }
      if (st.pendingTool !== undefined && !mCodes.includes(6) && st.tool === 0) { st.tool = st.pendingTool; }

      // Compute target
      const u = st.unit;
      const has = (k) => words[k] !== undefined;
      const hasAxis = has('X') || has('Y') || has('Z');

      if (nonModal === 4) { addDwell(words.P !== undefined ? (words.P > 100 && !String(code).includes('.') ? words.P / 1000 : words.P) : (words.S || 0), lineNo); continue; }
      if (nonModal === 92) {
        if (has('X')) { st.offX = st.x - words.X * u; }
        if (has('Y')) { st.offY = st.y - words.Y * u; }
        if (has('Z')) { st.offZ = st.z - words.Z * u; }
        if (!hasAxis) { st.offX = st.offY = st.offZ = 0; }
        continue;
      }
      let target;
      if (st.abs) {
        target = [
          has('X') ? words.X * u + st.offX : st.x,
          has('Y') ? words.Y * u + st.offY : st.y,
          has('Z') ? words.Z * u + st.offZ : st.z
        ];
      } else {
        target = [
          st.x + (has('X') ? words.X * u : 0),
          st.y + (has('Y') ? words.Y * u : 0),
          st.z + (has('Z') ? words.Z * u : 0)
        ];
      }
      if (nonModal === 28) {
        if (hasAxis) pushMove(target[0], target[1], target[2], true, lineNo);
        const all = !hasAxis;
        pushMove(all || has('X') ? opts.homeX : st.x, all || has('Y') ? opts.homeY : st.y, all || has('Z') ? opts.homeZ : st.z, true, lineNo);
        continue;
      }

      if (motionThisLine !== null) st.motion = motionThisLine;
      // Marlin style: G0/G1 with E (extrusion) still a move. A,B,C axes ignored.
      if (!hasAxis && motionThisLine === null) continue;
      if (!hasAxis && !(st.motion === 2 || st.motion === 3)) continue;

      switch (st.motion) {
        case 0: pushMove(target[0], target[1], target[2], true, lineNo); break;
        case 1: pushMove(target[0], target[1], target[2], false, lineNo); break;
        case 2: case 3: arc(st.motion === 2, target, words, lineNo); break;
        case 73: case 81: case 82: case 83:
          st.x0cycle = st.x; st.y0cycle = st.y;
          // Z of target is bottom of hole (in abs mode), keep XY from target
          if (words.Z !== undefined) st.cycleZ = target[2];
          cannedCycle(st.motion, words, [target[0], target[1], st.cycleZ !== null ? st.cycleZ : st.z], lineNo);
          break;
        case 80: default:
          if (hasAxis) pushMove(target[0], target[1], target[2], true, lineNo);
      }
    }

    unknown.forEach((ln, k) => warnings.push({ line: ln, msg: 'ไม่รองรับคำสั่ง ' + k + ' (ข้ามไป)' }));
    if (!isFinite(stats.bounds.min[0])) {
      stats.bounds = { min: [0, 0, 0], max: [0, 0, 0] };
    }
    if (!isFinite(stats.cutBounds.min[0])) stats.cutBounds = JSON.parse(JSON.stringify(stats.bounds));
    if (!isFinite(stats.minF)) stats.minF = 0;
    stats.totalTime = t;
    stats.moves = moves.length;
    stats.tools = Array.from(stats.tools);

    // line -> first move index (for seeking from editor)
    const lineToMove = new Int32Array(lines.length + 2).fill(-1);
    for (let i = moves.length - 1; i >= 0; i--) lineToMove[moves[i].line] = i;

    return { moves, stats, warnings, events, totalTime: t, lineToMove, options: opts };
  }

  // Find the move index active at time t (binary search on t0)
  function moveAtTime(moves, t) {
    let lo = 0, hi = moves.length - 1;
    if (hi < 0) return -1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (moves[mid].t0 <= t) lo = mid; else hi = mid - 1;
    }
    return lo;
  }

  function positionAtTime(moves, t) {
    const i = moveAtTime(moves, t);
    if (i < 0) return { i: -1, x: 0, y: 0, z: 0, f: 1 };
    const m = moves[i];
    let f = m.dur > 0 ? (t - m.t0) / m.dur : 1;
    f = Math.max(0, Math.min(1, f));
    return {
      i, f,
      x: m.x0 + (m.x1 - m.x0) * f,
      y: m.y0 + (m.y1 - m.y0) * f,
      z: m.z0 + (m.z1 - m.z0) * f
    };
  }

  function formatTime(sec) {
    if (!isFinite(sec)) return '-';
    sec = Math.max(0, sec);
    const h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = Math.floor(sec % 60);
    const pad = (n) => (n < 10 ? '0' : '') + n;
    return (h > 0 ? h + ':' + pad(m) : m) + ':' + pad(s);
  }

  global.GCode = { parse, moveAtTime, positionAtTime, formatTime, defaultOptions, stripComments };
})(typeof window !== 'undefined' ? window : globalThis);
