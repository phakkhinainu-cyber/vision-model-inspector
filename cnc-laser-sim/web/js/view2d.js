/* 2D top view (XY) on a canvas: grid, stock/sheet, toolpath, tool marker.
 * The full path is drawn into a cached layer, the executed part into a
 * second layer that grows incrementally while playing.
 */
(function (global) {
  'use strict';

  function lerp(a, b, t) { return a + (b - a) * t; }
  function depthColor(t) {
    // t: 0 = top (shallow) .. 1 = deepest   cyan -> blue -> magenta
    t = Math.max(0, Math.min(1, t));
    const h = 190 + t * 120;
    return 'hsl(' + h.toFixed(0) + ',85%,' + (62 - t * 12).toFixed(0) + '%)';
  }

  class View2D {
    constructor(canvas, app) {
      this.canvas = canvas;
      this.app = app;
      this.ctx = canvas.getContext('2d');
      this.scale = 4; // px per mm
      this.ox = 0; this.oy = 0; // screen offset of world origin (css px)
      this.base = document.createElement('canvas');
      this.prog = document.createElement('canvas');
      this.progIndex = 0;
      this.dirtyBase = true;
      this.pointers = new Map();
      this.result = null;
      this.cursor = null;
      this.showRapids = true;
      this.showToolWidth = false;
      this.bindEvents();
      this.resize();
    }

    resize() {
      const r = this.canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
      this.dpr = dpr;
      const wasHidden = !(this.w > 10 && this.h > 10);
      this.w = Math.max(1, r.width); this.h = Math.max(1, r.height);
      for (const c of [this.canvas, this.base, this.prog]) {
        c.width = Math.round(this.w * dpr); c.height = Math.round(this.h * dpr);
      }
      if (wasHidden && this.w > 10 && this.h > 10 && this.result) { this.fit(); return; }
      this.invalidate();
    }

    invalidate() { this.dirtyBase = true; this.progIndex = 0; this.needsDraw = true; if (this.app.requestRedraw) this.app.requestRedraw(); }

    setResult(result, fit) {
      this.result = result;
      if (fit && this.w > 10 && this.h > 10) this.fit(); else this.invalidate();
    }

    worldToScreen(x, y) { return [this.ox + x * this.scale, this.oy - y * this.scale]; }
    screenToWorld(sx, sy) { return [(sx - this.ox) / this.scale, (this.oy - sy) / this.scale]; }

    fit() {
      const s = this.app.getStockBox();
      let minX = s.min[0], minY = s.min[1], maxX = s.max[0], maxY = s.max[1];
      if (this.app.settings.mode === 'lathe') {
        const b = this.result ? this.result.stats.cutBounds : null;
        if (b && isFinite(b.min[0])) { minX = Math.min(minX, b.min[0]); maxX = Math.max(maxX, b.max[0] + 5); }
        minX -= (maxY - minY) * 0.35; // chuck
      } else if (this.result && this.result.moves.length) {
        const b = this.result.stats.bounds;
        minX = Math.min(minX, b.min[0]); minY = Math.min(minY, b.min[1]);
        maxX = Math.max(maxX, b.max[0]); maxY = Math.max(maxY, b.max[1]);
      }
      const w = Math.max(1, maxX - minX), h = Math.max(1, maxY - minY);
      const pad = 36;
      this.scale = Math.max(0.01, Math.min((this.w - pad * 2) / w, (this.h - pad * 2) / h));
      this.ox = this.w / 2 - (minX + w / 2) * this.scale;
      this.oy = this.h / 2 + (minY + h / 2) * this.scale;
      this.invalidate();
    }

    zoomAt(sx, sy, k) {
      const [wx, wy] = this.screenToWorld(sx, sy);
      this.scale = Math.max(0.005, Math.min(5000, this.scale * k));
      this.ox = sx - wx * this.scale;
      this.oy = sy + wy * this.scale;
      this.invalidate();
    }

    bindEvents() {
      const c = this.canvas;
      c.addEventListener('wheel', (e) => {
        e.preventDefault();
        const r = c.getBoundingClientRect();
        this.zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * 0.0015));
      }, { passive: false });
      c.addEventListener('dblclick', () => this.fit());
      const down = (id, x, y) => { this.pointers.set(id, { x, y }); this.pinch = null; };
      const up = (id) => { this.pointers.delete(id); this.pinch = null; };
      const move = (id, x, y) => {
        const r = c.getBoundingClientRect();
        this.cursor = this.screenToWorld(x - r.left, y - r.top);
        this.app.onCursor2D(this.cursor);
        const p = this.pointers.get(id);
        if (!p) return;
        if (this.pointers.size === 1) {
          this.ox += x - p.x; this.oy += y - p.y;
          p.x = x; p.y = y;
          this.invalidate();
        } else if (this.pointers.size === 2) {
          p.x = x; p.y = y;
          const pts = Array.from(this.pointers.values());
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          const cx = (pts[0].x + pts[1].x) / 2 - r.left, cy = (pts[0].y + pts[1].y) / 2 - r.top;
          if (this.pinch) {
            this.ox += cx - this.pinch.cx; this.oy += cy - this.pinch.cy;
            this.zoomAt(cx, cy, d / Math.max(1, this.pinch.d));
          }
          this.pinch = { d, cx, cy };
        }
      };
      if (window.PointerEvent) {
        c.addEventListener('pointerdown', (e) => { try { c.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ } down(e.pointerId, e.clientX, e.clientY); });
        c.addEventListener('pointermove', (e) => move(e.pointerId, e.clientX, e.clientY));
        c.addEventListener('pointerup', (e) => up(e.pointerId));
        c.addEventListener('pointercancel', (e) => up(e.pointerId));
      } else {
        const opt = { passive: false };
        c.addEventListener('touchstart', (e) => { e.preventDefault(); for (const t of e.changedTouches) down('t' + t.identifier, t.clientX, t.clientY); }, opt);
        c.addEventListener('touchmove', (e) => { e.preventDefault(); for (const t of e.changedTouches) move('t' + t.identifier, t.clientX, t.clientY); }, opt);
        const tend = (e) => { for (const t of e.changedTouches) up('t' + t.identifier); };
        c.addEventListener('touchend', tend); c.addEventListener('touchcancel', tend);
        c.addEventListener('mousedown', (e) => down('m', e.clientX, e.clientY));
        window.addEventListener('mousemove', (e) => move('m', e.clientX, e.clientY));
        window.addEventListener('mouseup', () => up('m'));
      }
    }

    // --- drawing -------------------------------------------------------
    drawGrid(ctx) {
      const s = this.scale;
      // choose grid step so that lines are >= ~40px apart
      const steps = [0.1, 0.5, 1, 5, 10, 50, 100, 500, 1000];
      let step = 1000;
      for (const st of steps) if (st * s >= 40) { step = st; break; }
      const minor = step / (step >= 5 && String(step)[0] === '5' ? 5 : 10);
      const [x0, y1] = this.screenToWorld(0, 0);
      const [x1, y0] = this.screenToWorld(this.w, this.h);
      const th = this.app.theme;
      if ((x1 - x0) / step > 400 || (y1 - y0) / step > 400) return;
      ctx.lineWidth = 1;
      if (minor * s >= 6) {
        ctx.strokeStyle = th.gridMinor;
        ctx.beginPath();
        for (let x = Math.floor(x0 / minor) * minor; x <= x1; x += minor) {
          const sx = Math.round(this.ox + x * s) + 0.5; ctx.moveTo(sx, 0); ctx.lineTo(sx, this.h);
        }
        for (let y = Math.floor(y0 / minor) * minor; y <= y1; y += minor) {
          const sy = Math.round(this.oy - y * s) + 0.5; ctx.moveTo(0, sy); ctx.lineTo(this.w, sy);
        }
        ctx.stroke();
      }
      ctx.strokeStyle = th.gridMajor;
      ctx.fillStyle = th.gridText;
      ctx.font = '10px system-ui, sans-serif';
      ctx.beginPath();
      for (let x = Math.floor(x0 / step) * step; x <= x1; x += step) {
        const sx = Math.round(this.ox + x * s) + 0.5; ctx.moveTo(sx, 0); ctx.lineTo(sx, this.h);
      }
      for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) {
        const sy = Math.round(this.oy - y * s) + 0.5; ctx.moveTo(0, sy); ctx.lineTo(this.w, sy);
      }
      ctx.stroke();
      const fmt = (v) => (Math.abs(v) < 1e-9 ? '0' : +v.toFixed(2));
      for (let x = Math.floor(x0 / step) * step; x <= x1; x += step) {
        ctx.fillText(fmt(x), this.ox + x * s + 3, this.h - 4);
      }
      const lathe = this.app.settings.mode === 'lathe';
      for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) {
        ctx.fillText(lathe ? (Math.abs(y) < 1e-9 ? '0' : 'Ø' + fmt(Math.abs(y) * 2)) : fmt(y), 3, this.oy - y * s - 3);
      }
      // axes
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(239,68,68,.8)';
      ctx.beginPath(); ctx.moveTo(this.ox, this.oy); ctx.lineTo(this.ox + 40, this.oy); ctx.stroke();
      ctx.strokeStyle = 'rgba(34,197,94,.8)';
      ctx.beginPath(); ctx.moveTo(this.ox, this.oy); ctx.lineTo(this.ox, this.oy - 40); ctx.stroke();
      ctx.fillStyle = 'rgba(239,68,68,.9)'; ctx.fillText(lathe ? 'Z' : 'X', this.ox + 43, this.oy + 4);
      ctx.fillStyle = 'rgba(34,197,94,.9)'; ctx.fillText(lathe ? 'X' : 'Y', this.ox - 3, this.oy - 44);
      if (lathe) {
        ctx.strokeStyle = 'rgba(148,163,184,0.6)'; ctx.lineWidth = 1; ctx.setLineDash([14, 4, 3, 4]);
        ctx.beginPath(); ctx.moveTo(0, this.oy + 0.5); ctx.lineTo(this.w, this.oy + 0.5); ctx.stroke(); ctx.setLineDash([]);
      }
    }

    drawStock(ctx) {
      const st = this.app.getStockBox();
      const [ax, ay] = this.worldToScreen(st.min[0], st.max[1]);
      const w = (st.max[0] - st.min[0]) * this.scale, h = (st.max[1] - st.min[1]) * this.scale;
      const laser = this.app.settings.mode === 'laser';
      ctx.fillStyle = laser ? this.app.theme.sheet : this.app.theme.stock;
      ctx.fillRect(ax, ay, w, h);
      ctx.strokeStyle = this.app.theme.stockEdge;
      ctx.lineWidth = 1;
      ctx.strokeRect(ax + 0.5, ay + 0.5, w, h);
    }

    // style key of a move for batching
    styleOf(m, done) {
      const app = this.app;
      const laser = app.settings.mode === 'laser';
      if (m.rapid) return done ? 'rapidDone' : 'rapid';
      if (app.settings.mode === 'lathe') return m.thread ? (done ? 'TH' : 'th') : (done ? 'LT' : 'lt');
      if (laser) {
        if (!m.laser) return done ? 'travelDone' : 'travel';
        const p = Math.round(m.power * 10);
        return (done ? 'L' : 'l') + p;
      }
      const zr = this.zRange;
      const t = zr[1] - zr[0] > 1e-6 ? (zr[1] - Math.min(m.z0, m.z1)) / (zr[1] - zr[0]) : 0.5;
      return (done ? 'C' : 'c') + Math.round(t * 8);
    }

    applyStyle(ctx, key) {
      const th = this.app.theme;
      const s = this.scale;
      const kerf = this.app.settings.mode === 'laser' ? this.app.settings.kerf : this.app.settings.toolDia;
      const wide = this.showToolWidth ? Math.max(1, kerf * s) : 0;
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
      if (key === 'rapid' || key === 'rapidDone') {
        ctx.strokeStyle = key === 'rapid' ? th.rapid : th.rapidDone;
        ctx.lineWidth = 1;
        ctx.setLineDash([4, 4]);
        return;
      }
      if (key === 'travel' || key === 'travelDone') {
        ctx.strokeStyle = key === 'travel' ? th.rapid : th.rapidDone;
        ctx.lineWidth = 1; ctx.setLineDash([2, 3]); return;
      }
      if (key === 'TH' || key === 'th') { ctx.strokeStyle = key === 'TH' ? '#e879f9' : 'rgba(232,121,249,0.35)'; ctx.lineWidth = key === 'TH' ? 1.6 : 1; return; }
      if (key === 'LT' || key === 'lt') { ctx.strokeStyle = key === 'LT' ? '#22d3ee' : 'rgba(34,211,238,0.3)'; ctx.lineWidth = key === 'LT' ? 1.6 : 1; return; }
      const kind = key[0];
      const v = parseInt(key.slice(1), 10);
      if (kind === 'l' || kind === 'L') {
        const p = v / 10;
        const done = kind === 'L';
        if (this.app.laserSim) {
          ctx.strokeStyle = done ? 'rgba(255,90,50,0.35)' : 'rgba(255,120,80,0.12)';
          ctx.lineWidth = 1;
          return;
        }
        if (this.app.settings.burnPreview) {
          // burn look: dark brown with alpha by power
          ctx.strokeStyle = 'rgba(40,20,5,' + (0.25 + 0.75 * p).toFixed(2) + ')';
          if (!done) ctx.globalAlpha = 0.35;
        } else {
          ctx.strokeStyle = done ? 'hsl(' + (50 - p * 50) + ',100%,' + (60 - p * 12) + '%)' : 'rgba(255,120,80,' + (0.15 + p * 0.3).toFixed(2) + ')';
        }
        ctx.lineWidth = wide || (done ? 1.6 : 1.2);
        return;
      }
      const t = v / 8;
      const done = kind === 'C';
      ctx.strokeStyle = done ? depthColor(t) : 'rgba(120,160,200,0.35)';
      ctx.lineWidth = wide || (done ? 1.5 : 1);
      if (wide && done) ctx.globalAlpha = 0.55;
    }

    drawMoves(ctx, from, to, done) {
      const moves = this.result.moves;
      ctx.lineCap = 'round'; ctx.lineJoin = 'round';
      let key = null;
      let open = false;
      let lastX = NaN, lastY = NaN;
      for (let i = from; i < to; i++) {
        const m = moves[i];
        if (m.len === 0) continue;
        if (m.rapid && !this.showRapids) continue;
        if (this.app.settings.mode === 'laser' && !m.laser && !m.rapid && !this.showRapids) continue;
        const k = this.styleOf(m, done);
        const sx0 = this.ox + m.x0 * this.scale, sy0 = this.oy - m.y0 * this.scale;
        const sx1 = this.ox + m.x1 * this.scale, sy1 = this.oy - m.y1 * this.scale;
        if (k !== key) {
          if (open) ctx.stroke();
          key = k; this.applyStyle(ctx, k);
          ctx.beginPath(); open = true;
          ctx.moveTo(sx0, sy0);
        } else if (sx0 !== lastX || sy0 !== lastY) {
          ctx.moveTo(sx0, sy0);
        }
        ctx.lineTo(sx1, sy1);
        lastX = sx1; lastY = sy1;
      }
      if (open) ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 1;
    }

    renderBase() {
      const ctx = this.base.getContext('2d');
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      ctx.fillStyle = this.app.theme.bg2d;
      ctx.fillRect(0, 0, this.w, this.h);
      this.drawGrid(ctx);
      if (this.app.settings.mode !== 'lathe' && !this.app.laserSim && !this.app.heightmap) this.drawStock(ctx);
      if (this.result && !this.app.settings.partOnly) {
        const b = this.result.stats.cutBounds;
        this.zRange = [b.min[2], b.max[2]];
        this.drawMoves(ctx, 0, this.result.moves.length, false);
      }
      this.dirtyBase = false;
      const p = this.prog.getContext('2d');
      p.setTransform(1, 0, 0, 1, 0, 0);
      p.clearRect(0, 0, this.prog.width, this.prog.height);
      this.progIndex = 0;
    }

    draw(pos) {
      if (this.dirtyBase) this.renderBase();
      const ctx = this.ctx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(this.base, 0, 0);
      if (this.app.settings.mode === 'lathe') { ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); this.drawLatheProfile(ctx); ctx.setTransform(1, 0, 0, 1, 0, 0); }
      else if (this.app.heightmap) { ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0); this.drawHeightmap(ctx); ctx.setTransform(1, 0, 0, 1, 0, 0); }
      else if (this.app.laserSim) {
        const sim = this.app.laserSim;
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        const cv = sim.getCanvas(this.app.laserSeparated === 'only' ? 'piece' : 'all');
        const [x0, y1] = this.worldToScreen(sim.box.min[0], sim.box.min[1] + sim.ny * sim.cell);
        ctx.imageSmoothingEnabled = this.scale * sim.cell < 2;
        ctx.drawImage(cv, x0, y1, sim.nx * sim.cell * this.scale, sim.ny * sim.cell * this.scale);
        ctx.imageSmoothingEnabled = true;
        ctx.setTransform(1, 0, 0, 1, 0, 0);
      }
      if (this.result && pos && !this.app.settings.partOnly) {
        const target = pos.i < 0 ? 0 : pos.i;
        const pctx = this.prog.getContext('2d');
        pctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        if (target < this.progIndex) {
          pctx.setTransform(1, 0, 0, 1, 0, 0);
          pctx.clearRect(0, 0, this.prog.width, this.prog.height);
          pctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
          this.progIndex = 0;
        }
        if (target > this.progIndex) {
          this.drawMoves(pctx, this.progIndex, target, true);
          this.progIndex = target;
        }
        ctx.drawImage(this.prog, 0, 0);
        ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
        // partial current move
        const m = this.result.moves[pos.i];
        if (m && m.len > 0 && pos.f > 0) {
          const partial = Object.assign({}, m, { x1: pos.x, y1: pos.y, z1: pos.z });
          const saved = this.result.moves;
          this.result.moves = [partial];
          this.drawMoves(ctx, 0, 1, true);
          this.result.moves = saved;
        }
        this.drawTool(ctx, pos, m);
      }
      ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
      this.drawSection(ctx);
      this.needsDraw = false;
    }

    // machined depth of the CNC stock as a shaded top-view image (updated only where it changed)
    drawHeightmap(ctx) {
      const hm = this.app.heightmap;
      if (!this.hmCanvas || this.hmRef !== hm) {
        this.hmCanvas = document.createElement('canvas');
        this.hmCanvas.width = hm.nx; this.hmCanvas.height = hm.ny;
        this.hmCtx = this.hmCanvas.getContext('2d');
        this.hmImg = this.hmCtx.createImageData(hm.nx, hm.ny);
        this.hmRef = hm;
        hm.dirty.d2 = 'all';
      }
      const pm = this.app.getMaterial();
      const only = this.app.cncSeparated === 'only';
      if (this.hmMat !== pm.color || this.hmOnly !== only) { this.hmMat = pm.color; this.hmOnly = only; hm.dirty.d2 = 'all'; }
      const d = hm.takeDirty('d2');
      if (d) {
        const nx = hm.nx, ny = hm.ny;
        const i0 = d === 'all' ? 0 : Math.max(0, d[0]), j0 = d === 'all' ? 0 : Math.max(0, d[1]);
        const i1 = d === 'all' ? nx - 1 : Math.min(nx - 1, d[2]), j1 = d === 'all' ? ny - 1 : Math.min(ny - 1, d[3]);
        if (i1 >= i0 && j1 >= j0) {
          const data = this.hmImg.data;
          const range = Math.max(1e-6, hm.top - hm.bottom);
          const B = pm.rgb.map((v) => v * 255), C = pm.cutRgb.map((v) => v * 255);
          for (let j = j0; j <= j1; j++) {
            for (let i = i0; i <= i1; i++) {
              const t = (hm.top - hm.h[j * nx + i]) / range;
              const o = ((ny - 1 - j) * nx + i) * 4;
              const g = pm.grain ? 1 + Materials.grain(hm.box.min[0] + (i + 0.5) * hm.cell, hm.box.min[1] + (j + 0.5) * hm.cell) * pm.grain : 1;
              data[o + 3] = 255;
              if (only && hm.kindOf(j * nx + i) !== 'piece') { data[o + 3] = 0; continue; }
              if (t < 0.0005) { data[o] = B[0] * g; data[o + 1] = B[1] * g; data[o + 2] = B[2] * g; continue; }
              if (t >= 0.999) { data[o] = 20; data[o + 1] = 20; data[o + 2] = 26; continue; }
              const sh = (1 - 0.55 * t) * g;
              data[o] = C[0] * sh; data[o + 1] = C[1] * sh; data[o + 2] = C[2] * sh;
            }
          }
          this.hmCtx.putImageData(this.hmImg, 0, 0, i0, ny - 1 - j1, i1 - i0 + 1, j1 - j0 + 1);
        }
      }
      const [x0, y1] = this.worldToScreen(hm.box.min[0], hm.box.min[1] + hm.ny * hm.cell);
      ctx.imageSmoothingEnabled = this.scale * hm.cell < 3;
      ctx.drawImage(this.hmCanvas, x0, y1, hm.nx * hm.cell * this.scale, hm.ny * hm.cell * this.scale);
      ctx.imageSmoothingEnabled = true;
    }

    // section lines on the 2D view + small cross-section insets
    drawSection(ctx) {
      const sec = this.app.section;
      if (!sec || !sec.on) return;
      const mode = this.app.settings.mode;
      const lathe = mode === 'lathe';
      const box = this.app.getStockBox();
      const insets = [];
      ctx.save();
      ctx.lineWidth = 1.5;
      ctx.font = '11px system-ui, sans-serif';
      const vline = (x, color, label) => {
        const sx = this.ox + x * this.scale;
        ctx.strokeStyle = color; ctx.setLineDash([8, 4]);
        ctx.beginPath(); ctx.moveTo(sx, 0); ctx.lineTo(sx, this.h); ctx.stroke();
        ctx.setLineDash([]); ctx.fillStyle = color; ctx.fillText(label, sx + 4, 14);
      };
      const hline = (y, color, label) => {
        const sy = this.oy - y * this.scale;
        ctx.strokeStyle = color; ctx.setLineDash([8, 4]);
        ctx.beginPath(); ctx.moveTo(0, sy); ctx.lineTo(this.w, sy); ctx.stroke();
        ctx.setLineDash([]); ctx.fillStyle = color; ctx.fillText(label, this.w - ctx.measureText(label).width - 6, sy - 4);
      };
      if (sec.x.on) { vline(sec.x.v, '#ef4444', (lathe ? 'Z = ' : 'X = ') + sec.x.v.toFixed(2)); if (mode !== 'laser') insets.push('x'); }
      if (sec.y.on && !lathe) { hline(sec.y.v, '#22c55e', 'Y = ' + sec.y.v.toFixed(2)); if (mode !== 'laser') insets.push('y'); }
      if (sec.z.on && lathe) { hline(sec.z.v, '#3b82f6', 'X = Ø' + (sec.z.v * 2).toFixed(2)); }
      const ih = Math.max(90, Math.min(170, this.h * 0.32));
      const iw = Math.max(140, Math.min(300, (this.w - 30) / Math.max(1, insets.length)));
      let ix = 10;
      const light = this.app.settings.theme === 'light';
      // keep insets clear of the section panel when it overlaps this canvas
      let lift = 0;
      const panel = document.getElementById('secPanel');
      if (panel && !panel.classList.contains('hidden')) {
        const pr = panel.getBoundingClientRect(), cr = this.canvas.getBoundingClientRect();
        if (pr.left < cr.left + 10 + insets.length * (iw + 10) && pr.right > cr.left && pr.top < cr.bottom) lift = cr.bottom - pr.top + 4;
      }
      for (const ax of insets) {
        const iy = Math.max(30, this.h - ih - 26 - lift);
        ctx.fillStyle = light ? 'rgba(255,255,255,0.93)' : 'rgba(15,23,42,0.92)';
        ctx.strokeStyle = ax === 'x' ? '#ef4444' : '#22c55e';
        ctx.lineWidth = 1;
        ctx.fillRect(ix, iy, iw, ih); ctx.strokeRect(ix + 0.5, iy + 0.5, iw, ih);
        ctx.fillStyle = light ? '#0f172a' : '#e2e8f0';
        if (lathe) this.insetLathe(ctx, ix, iy, iw, ih, sec.x.v);
        else this.insetMill(ctx, ix, iy, iw, ih, ax, ax === 'x' ? sec.x.v : sec.y.v, box);
        ix += iw + 10;
      }
      ctx.restore();
    }

    insetMill(ctx, x, y, w, h, ax, v, box) {
      const hm = this.app.heightmap;
      const along = ax === 'x' ? 1 : 0; // profile runs along Y for an X cut
      const a0 = box.min[along], a1 = box.max[along];
      const top = box.max[2], bot = box.min[2];
      const pad = 14, tw = w - pad * 2, th = h - pad * 2 - 12;
      const s = Math.min(tw / Math.max(1e-6, a1 - a0), th / Math.max(1e-6, top - bot));
      const sz = Math.min(th / Math.max(1e-6, top - bot), s * 4);
      const ex = sz / s;
      const px = (a) => x + pad + (a - a0) * s, py = (z) => y + pad + 12 + (top - z) * sz;
      const pts = [];
      if (hm) {
        if (ax === 'x') {
          const i = Math.max(0, Math.min(hm.nx - 1, Math.floor((v - hm.box.min[0]) / hm.cell)));
          for (let j = 0; j < hm.ny; j++) pts.push([hm.box.min[1] + (j + 0.5) * hm.cell, hm.h[j * hm.nx + i]]);
        } else {
          const j = Math.max(0, Math.min(hm.ny - 1, Math.floor((v - hm.box.min[1]) / hm.cell)));
          for (let i = 0; i < hm.nx; i++) pts.push([hm.box.min[0] + (i + 0.5) * hm.cell, hm.h[j * hm.nx + i]]);
        }
      } else pts.push([a0, top], [a1, top]);
      ctx.beginPath();
      ctx.moveTo(px(a0), py(bot));
      ctx.lineTo(px(a0), py(pts[0][1]));
      for (const p of pts) ctx.lineTo(px(Math.min(a1, Math.max(a0, p[0]))), py(p[1]));
      ctx.lineTo(px(a1), py(pts[pts.length - 1][1]));
      ctx.lineTo(px(a1), py(bot));
      ctx.closePath();
      ctx.fillStyle = this.app.getMaterial().cut; ctx.fill();
      ctx.strokeStyle = this.app.getMaterial().color; ctx.stroke();
      ctx.fillStyle = this.app.settings.theme === 'light' ? '#0f172a' : '#e2e8f0';
      let minZ = top;
      pts.forEach((p) => { minZ = Math.min(minZ, p[1]); });
      let title = 'ภาพตัด ' + (ax === 'x' ? 'X' : 'Y') + ' = ' + v.toFixed(2) + '   ลึกสุด ' + (minZ - top).toFixed(2) + ' mm' + (ex > 1.05 ? '   (แนวตั้ง ×' + ex.toFixed(1) + ')' : '');
      if (ctx.measureText(title).width > w - 14) title = (ax === 'x' ? 'X' : 'Y') + '=' + v.toFixed(1) + '  ลึก ' + (minZ - top).toFixed(2);
      ctx.fillText(title, x + 8, y + 15);
    }

    insetLathe(ctx, x, y, w, h, z) {
      const sim = this.app.latheSim;
      const ls = this.app.getLatheStock();
      let ro = ls.D / 2, ri = (ls.bore || 0) / 2;
      if (sim) {
        const i = Math.floor((z - sim.zMin) / sim.dz);
        if (i >= 0 && i < sim.n) { ro = sim.rOut[i]; ri = sim.rIn[i]; } else { ro = 0; ri = 0; }
      }
      const R = ls.D / 2;
      const cx = x + w / 2, cy = y + 14 + (h - 14) / 2;
      const s = ((Math.min(w, h - 14) / 2) - 10) / Math.max(1e-6, R);
      ctx.strokeStyle = 'rgba(148,163,184,0.6)'; ctx.setLineDash([3, 3]);
      ctx.beginPath(); ctx.arc(cx, cy, R * s, 0, Math.PI * 2); ctx.stroke(); ctx.setLineDash([]);
      if (ro > 0) {
        ctx.beginPath();
        ctx.arc(cx, cy, ro * s, 0, Math.PI * 2);
        if (ri > 0) { ctx.moveTo(cx + ri * s, cy); ctx.arc(cx, cy, ri * s, 0, Math.PI * 2, true); }
        ctx.fillStyle = this.app.getMaterial().cut; ctx.fill('evenodd');
        ctx.strokeStyle = this.app.getMaterial().color; ctx.stroke();
      }
      ctx.strokeStyle = 'rgba(148,163,184,0.8)';
      ctx.beginPath(); ctx.moveTo(cx - R * s - 6, cy); ctx.lineTo(cx + R * s + 6, cy); ctx.moveTo(cx, cy - R * s - 6); ctx.lineTo(cx, cy + R * s + 6); ctx.stroke();
      ctx.fillStyle = this.app.settings.theme === 'light' ? '#0f172a' : '#e2e8f0';
      ctx.fillText('ภาพตัด Z = ' + z.toFixed(2) + '   Ø' + (ro * 2).toFixed(2) + (ri > 0 ? '  รู Ø' + (ri * 2).toFixed(2) : ''), x + 8, y + 15);
    }

    drawLatheProfile(ctx) {
      const sim = this.app.latheSim;
      const box = this.app.getStockBox();
      let parts;
      if (sim) parts = sim.parts();
      else {
        const ls = this.app.getLatheStock();
        parts = [{ outer: [[box.min[0], box.max[1]], [box.max[0], box.max[1]]], inner: [[box.min[0], (ls.bore || 0) / 2], [box.max[0], (ls.bore || 0) / 2]] }];
      }
      const th = this.app.theme;
      const light = this.app.settings.theme === 'light';
      for (const { outer, inner } of parts) for (const sgn of [1, -1]) {
        ctx.beginPath();
        outer.forEach((p, i) => { const sx = this.ox + p[0] * this.scale, sy = this.oy - sgn * p[1] * this.scale; i ? ctx.lineTo(sx, sy) : ctx.moveTo(sx, sy); });
        for (let i = inner.length - 1; i >= 0; i--) { const p = inner[i]; ctx.lineTo(this.ox + p[0] * this.scale, this.oy - sgn * p[1] * this.scale); }
        ctx.closePath();
        const mc = this.app.getMaterial().rgb.map((v) => Math.round(v * 255)).join(',');
        ctx.fillStyle = 'rgba(' + mc + ',' + (sgn > 0 ? 0.85 : 0.5) + ')';
        ctx.fill();
        ctx.strokeStyle = light ? 'rgba(51,65,85,0.9)' : 'rgba(203,213,225,0.85)';
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      // 3-jaw chuck: body behind the bar end, stepped jaws on the bar's surface (top and bottom)
      const d = LatheGCode.chuckDims(box.max[1]);
      const R = box.max[1], x0 = box.min[0] - 0.5, xj = x0 + d.lift;
      const X = (z) => this.ox + z * this.scale, Y = (r) => this.oy - r * this.scale;
      const rect = (xa, xb, r) => ctx.fillRect(X(xa), Y(r), (xb - xa) * this.scale, 2 * r * this.scale);
      // spindle nose, back plate, chuck body
      ctx.fillStyle = light ? 'rgba(71,85,105,0.5)' : 'rgba(30,41,59,0.85)';
      rect(x0 - d.Lc - d.Lb - d.Ls, x0 - d.Lc - d.Lb, d.Rc * 0.62);
      ctx.fillStyle = light ? 'rgba(100,116,139,0.5)' : 'rgba(51,65,85,0.85)';
      rect(x0 - d.Lc - d.Lb, x0 - d.Lc, d.Rc * 0.9);
      ctx.fillStyle = light ? 'rgba(100,116,139,0.55)' : 'rgba(71,85,105,0.75)';
      rect(x0 - d.Lc, x0, d.Rc);
      ctx.strokeStyle = light ? '#334155' : '#1e293b'; ctx.lineWidth = 1;
      const poly = (pts, sgn) => {
        ctx.beginPath();
        pts.forEach((p, k) => { const px = X(p[0]), py = Y(sgn * p[1]); k ? ctx.lineTo(px, py) : ctx.moveTo(px, py); });
        ctx.closePath(); ctx.fill(); ctx.stroke();
      };
      const m0 = Math.max(R + d.s1, d.rb + 0.6), m1 = Math.min(R + d.Lj - 1, d.Rc - 0.6);
      const r1 = R + d.s1, r2 = r1 + d.s2, r3 = R + d.Lj;
      for (const sgn of [1, -1]) {
        ctx.fillStyle = light ? 'rgba(100,116,139,0.9)' : 'rgba(89,97,108,0.95)'; // master jaw
        poly([[x0, m0], [xj, m0], [xj, m1], [x0, m1]], sgn);
        ctx.fillStyle = light ? 'rgba(148,163,184,0.95)' : 'rgba(194,200,207,0.95)'; // stepped top jaw
        poly([[xj, R], [xj + d.H1, R], [xj + d.H1, r1], [xj + d.H2, r1], [xj + d.H2, r2], [xj + d.H3, r2], [xj + d.H3, r3], [xj, r3]], sgn);
      }
      void th;
    }

    drawTool(ctx, pos, m) {
      const [sx, sy] = this.worldToScreen(pos.x, pos.y);
      if (this.app.settings.mode === 'lathe') {
        const tool = this.app.latheSim ? this.app.latheSim.toolOf(m ? m.tool : 0) : { type: 'turn' };
        const k = Math.max(6, Math.min(40, 6 * this.scale));
        ctx.save();
        ctx.translate(sx, sy);
        ctx.fillStyle = 'rgba(250,204,21,0.85)'; ctx.strokeStyle = '#78350f'; ctx.lineWidth = 1;
        ctx.beginPath();
        if (tool.type === 'drill' || (Math.abs(pos.y) < 0.3 && m && Math.abs(m.x1 - m.x0) > Math.abs(m.y1 - m.y0))) {
          const r = Math.max(3, ((tool.size || this.app.settings.latheDrill) / 2) * this.scale);
          ctx.moveTo(0, 0); ctx.lineTo(r * 0.6, -r); ctx.lineTo(k * 4, -r); ctx.lineTo(k * 4, r); ctx.lineTo(r * 0.6, r); ctx.closePath();
        } else if (tool.type === 'groove' || tool.type === 'part') {
          const w = Math.max(3, (tool.size || 3) * this.scale);
          ctx.rect(0, -k * 2.5, w, k * 2.5);
        } else if (tool.type === 'bore') {
          ctx.moveTo(0, 0); ctx.lineTo(k * 0.8, k * 0.6); ctx.lineTo(k * 4, k * 0.6); ctx.lineTo(k * 4, -k * 0.3); ctx.lineTo(k * 0.5, -k * 0.3); ctx.closePath();
        } else if (m && m.thread) {
          ctx.moveTo(0, 0); ctx.lineTo(-k * 0.35, -k * 0.6); ctx.lineTo(-k * 0.35, -k * 2.5); ctx.lineTo(k * 0.35, -k * 2.5); ctx.lineTo(k * 0.35, -k * 0.6); ctx.closePath();
        } else {
          ctx.moveTo(0, 0); ctx.lineTo(k * 0.35, -k * 1.0); ctx.lineTo(k * 1.4, -k * 1.2); ctx.lineTo(k * 1.0, -k * 0.2); ctx.closePath();
          ctx.moveTo(k * 0.6, -k * 1.1); ctx.lineTo(k * 1.6, -k * 3); ctx.lineTo(k * 2.6, -k * 3); ctx.lineTo(k * 1.4, -k * 1.2);
        }
        ctx.fill(); ctx.stroke();
        ctx.fillStyle = '#ef4444'; ctx.beginPath(); ctx.arc(0, 0, 2.5, 0, Math.PI * 2); ctx.fill();
        ctx.restore();
        return;
      }
      const laser = this.app.settings.mode === 'laser';
      if (laser) {
        const on = m && m.laser && pos.f < 1;
        if (on) {
          const g = ctx.createRadialGradient(sx, sy, 0, sx, sy, 14);
          g.addColorStop(0, 'rgba(255,255,255,1)');
          g.addColorStop(0.25, 'rgba(255,60,40,0.9)');
          g.addColorStop(1, 'rgba(255,0,0,0)');
          ctx.fillStyle = g;
          ctx.beginPath(); ctx.arc(sx, sy, 14, 0, Math.PI * 2); ctx.fill();
        }
        ctx.strokeStyle = on ? '#fff' : '#f87171';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(sx, sy, 6, 0, Math.PI * 2); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(sx - 10, sy); ctx.lineTo(sx + 10, sy); ctx.moveTo(sx, sy - 10); ctx.lineTo(sx, sy + 10); ctx.stroke();
      } else {
        const r = Math.max(3, this.app.settings.toolDia / 2 * this.scale);
        const cutting = m && !m.rapid && pos.z <= this.app.getStockBox().max[2];
        ctx.fillStyle = cutting ? 'rgba(250,204,21,0.35)' : 'rgba(148,163,184,0.3)';
        ctx.strokeStyle = cutting ? '#facc15' : '#e2e8f0';
        ctx.lineWidth = 1.5;
        ctx.beginPath(); ctx.arc(sx, sy, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        ctx.beginPath(); ctx.moveTo(sx - r - 4, sy); ctx.lineTo(sx + r + 4, sy); ctx.moveTo(sx, sy - r - 4); ctx.lineTo(sx, sy + r + 4); ctx.stroke();
      }
    }

    toPNG() { return this.canvas.toDataURL('image/png'); }
  }

  global.View2D = View2D;
})(window);
