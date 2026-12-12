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

    invalidate() { this.dirtyBase = true; this.progIndex = 0; this.needsDraw = true; }

    setResult(result, fit) {
      this.result = result;
      if (fit && this.w > 10 && this.h > 10) this.fit(); else this.invalidate();
    }

    worldToScreen(x, y) { return [this.ox + x * this.scale, this.oy - y * this.scale]; }
    screenToWorld(sx, sy) { return [(sx - this.ox) / this.scale, (this.oy - sy) / this.scale]; }

    fit() {
      const s = this.app.getStockBox();
      let minX = s.min[0], minY = s.min[1], maxX = s.max[0], maxY = s.max[1];
      if (this.result && this.result.moves.length) {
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
      c.addEventListener('pointerdown', (e) => {
        c.setPointerCapture(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      });
      const end = (e) => { this.pointers.delete(e.pointerId); this.pinch = null; };
      c.addEventListener('pointerup', end);
      c.addEventListener('pointercancel', end);
      c.addEventListener('pointermove', (e) => {
        const r = c.getBoundingClientRect();
        const sx = e.clientX - r.left, sy = e.clientY - r.top;
        this.cursor = this.screenToWorld(sx, sy);
        this.app.onCursor2D(this.cursor);
        const p = this.pointers.get(e.pointerId);
        if (!p) return;
        if (this.pointers.size === 1) {
          this.ox += e.clientX - p.x; this.oy += e.clientY - p.y;
          p.x = e.clientX; p.y = e.clientY;
          this.invalidate();
        } else if (this.pointers.size === 2) {
          p.x = e.clientX; p.y = e.clientY;
          const pts = Array.from(this.pointers.values());
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          const cx = (pts[0].x + pts[1].x) / 2 - r.left, cy = (pts[0].y + pts[1].y) / 2 - r.top;
          if (this.pinch) {
            this.ox += cx - this.pinch.cx; this.oy += cy - this.pinch.cy;
            this.zoomAt(cx, cy, d / this.pinch.d);
          }
          this.pinch = { d, cx, cy };
        }
      });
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
      for (let y = Math.floor(y0 / step) * step; y <= y1; y += step) {
        ctx.fillText(fmt(y), 3, this.oy - y * s - 3);
      }
      // axes
      ctx.lineWidth = 1.5;
      ctx.strokeStyle = 'rgba(239,68,68,.8)';
      ctx.beginPath(); ctx.moveTo(this.ox, this.oy); ctx.lineTo(this.ox + 40, this.oy); ctx.stroke();
      ctx.strokeStyle = 'rgba(34,197,94,.8)';
      ctx.beginPath(); ctx.moveTo(this.ox, this.oy); ctx.lineTo(this.ox, this.oy - 40); ctx.stroke();
      ctx.fillStyle = 'rgba(239,68,68,.9)'; ctx.fillText('X', this.ox + 43, this.oy + 4);
      ctx.fillStyle = 'rgba(34,197,94,.9)'; ctx.fillText('Y', this.ox - 3, this.oy - 44);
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
      const kind = key[0];
      const v = parseInt(key.slice(1), 10);
      if (kind === 'l' || kind === 'L') {
        const p = v / 10;
        const done = kind === 'L';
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
      this.drawStock(ctx);
      if (this.result) {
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
      if (this.result && pos) {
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
      this.needsDraw = false;
    }

    drawTool(ctx, pos, m) {
      const [sx, sy] = this.worldToScreen(pos.x, pos.y);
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
