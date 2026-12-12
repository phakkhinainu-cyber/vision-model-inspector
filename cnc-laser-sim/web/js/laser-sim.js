/* Laser material simulation on a raster of the sheet.
 * Every laser-on move adds its line energy L = P * 60 / F (J/mm) to the cells
 * under the beam (kerf width). Energy darkens the surface (engraving) and,
 * once it reaches cutE * thickness, the cell is cut through.
 * classify() finds the pieces that have been cut free.
 */
(function (global) {
  'use strict';

  class LaserSim {
    // box: stock box {min,max}; cfg: {kerf, watt, maxS, thickness, mat (Materials.resolve result)}
    constructor(box, cfg) {
      this.box = box;
      this.cfg = cfg;
      const w = box.max[0] - box.min[0], h = box.max[1] - box.min[1];
      this.cell = Math.max(Math.max(w, h) / (cfg.gridMax || 560), 0.08);
      this.nx = Math.max(2, Math.ceil(w / this.cell));
      this.ny = Math.max(2, Math.ceil(h / this.cell));
      this.E = new Float32Array(this.nx * this.ny);
      this.stampId = new Int32Array(this.nx * this.ny).fill(-1);
      this.cutLimit = Math.max(0.01, cfg.mat.cutE * cfg.thickness);
      const r = Math.max(cfg.kerf / 2, this.cell * 0.55);
      const rc = Math.ceil(r / this.cell);
      const k = [];
      for (let j = -rc; j <= rc; j++) for (let i = -rc; i <= rc; i++) if (Math.hypot(i, j) * this.cell <= r + 1e-9) k.push(i, j);
      this.kernel = new Int16Array(k);
      this.carvedIndex = 0;
      this.version = 0;
      this.classified = -1;
      this.parts = null;
      this.dirty = 'all';
      this.rc = rc;
    }

    reset() { this.E.fill(0); this.stampId.fill(-1); this.carvedIndex = 0; this.version++; this.dirty = 'all'; }
    markDirty(i0, j0, i1, j1) {
      const d = this.dirty;
      if (d === 'all') return;
      this.dirty = d ? [Math.min(d[0], i0), Math.min(d[1], j0), Math.max(d[2], i1), Math.max(d[3], j1)] : [i0, j0, i1, j1];
    }

    lineEnergy(m) {
      return this.cfg.watt * m.power * 60 / Math.max(1, m.feed);
    }

    stampSegment(x0, y0, x1, y1, L, id) {
      const len = Math.hypot(x1 - x0, y1 - y0);
      const n = Math.max(1, Math.ceil(len / (this.cell * 0.5)));
      const k = this.kernel, nx = this.nx, ny = this.ny;
      const bx = this.box.min[0], by = this.box.min[1];
      let ch = false;
      const ci0 = Math.floor((Math.min(x0, x1) - bx) / this.cell), ci1 = Math.floor((Math.max(x0, x1) - bx) / this.cell);
      const cj0 = Math.floor((Math.min(y0, y1) - by) / this.cell), cj1 = Math.floor((Math.max(y0, y1) - by) / this.cell);
      for (let s = 0; s <= n; s++) {
        const f = s / n;
        const ci = Math.floor((x0 + (x1 - x0) * f - bx) / this.cell);
        const cj = Math.floor((y0 + (y1 - y0) * f - by) / this.cell);
        for (let q = 0; q < k.length; q += 2) {
          const i = ci + k[q], j = cj + k[q + 1];
          if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
          const idx = j * nx + i;
          if (this.stampId[idx] === id) continue;
          this.stampId[idx] = id;
          this.E[idx] += L;
          ch = true;
        }
      }
      if (ch) this.markDirty(ci0 - this.rc, cj0 - this.rc, ci1 + this.rc, cj1 + this.rc);
      return ch;
    }

    carveTo(moves, to, pos, budgetMs) {
      if (to < this.carvedIndex) this.reset();
      const t0 = performance.now();
      let ch = false;
      while (this.carvedIndex < to) {
        const i = this.carvedIndex, m = moves[i];
        if (m.laser && m.len > 0 && this.stampSegment(m.x0, m.y0, m.x1, m.y1, this.lineEnergy(m), i)) ch = true;
        this.carvedIndex++;
        if (budgetMs && performance.now() - t0 > budgetMs) break;
      }
      if (pos && this.carvedIndex === to && pos.i >= 0) {
        const m = moves[pos.i];
        if (m && m.laser && m.len > 0 && this.stampSegment(m.x0, m.y0, pos.x, pos.y, this.lineEnergy(m), pos.i)) ch = true;
      }
      if (ch) this.version++;
      return this.carvedIndex >= to;
    }

    isThrough(idx) { return this.E[idx] >= this.cutLimit; }

    // Label the regions left between cut lines. Regions reached from the sheet
    // edge across an odd number of cut lines are pieces; even ones are scrap.
    classify() {
      if (this.classified === this.version) return this.parts;
      this.classified = this.version;
      const nx = this.nx, ny = this.ny, N = nx * ny;
      const lab = new Int32Array(N).fill(-1);
      const lim = this.cutLimit, E = this.E;
      let count = 0;
      const sizes = [];
      const stack = new Int32Array(N);
      for (let s = 0; s < N; s++) {
        if (lab[s] >= 0 || E[s] >= lim) continue;
        let sp = 0; stack[sp++] = s; lab[s] = count; let size = 0;
        while (sp) {
          const c = stack[--sp]; size++;
          const i = c % nx, j = (c - i) / nx;
          if (i > 0 && lab[c - 1] < 0 && E[c - 1] < lim) { lab[c - 1] = count; stack[sp++] = c - 1; }
          if (i < nx - 1 && lab[c + 1] < 0 && E[c + 1] < lim) { lab[c + 1] = count; stack[sp++] = c + 1; }
          if (j > 0 && lab[c - nx] < 0 && E[c - nx] < lim) { lab[c - nx] = count; stack[sp++] = c - nx; }
          if (j < ny - 1 && lab[c + nx] < 0 && E[c + nx] < lim) { lab[c + nx] = count; stack[sp++] = c + nx; }
        }
        sizes.push(size);
        count++;
      }
      // count cut-line crossings from a cell of each region to the edge (3 rays, majority)
      const level = new Int8Array(count).fill(-1);
      const seen = new Uint8Array(count);
      const minCells = Math.max(4, Math.round(0.5 / (this.cell * this.cell))); // ignore specks < 0.5 mm^2
      const crossings = (i, j, di, dj) => {
        let n = 0, inCut = false;
        for (let x = i, y = j; x >= 0 && y >= 0 && x < nx && y < ny; x += di, y += dj) {
          const cut = E[y * nx + x] >= lim;
          if (cut && !inCut) n++;
          inCut = cut;
        }
        return n;
      };
      for (let c = 0; c < N; c++) {
        const L = lab[c];
        if (L < 0 || seen[L]) continue;
        seen[L] = 1;
        if (sizes[L] < minCells) continue;
        const i = c % nx, j = (c - i) / nx;
        const cr = [crossings(i, j, 1, 0), crossings(i, j, 0, 1), crossings(i, j, -1, 0)].sort((a, b) => a - b);
        level[L] = Math.min(100, cr[1]); // median of three rays
      }
      let parts = 0, slugs = 0;
      for (let L = 0; L < count; L++) { if (level[L] > 0 && level[L] % 2 === 1) parts++; else if (level[L] >= 2) slugs++; }
      this.labels = lab;
      this.level = level;
      this.parts = { count: parts, slugs };
      return this.parts;
    }

    // Canvases shared by the 2D and 3D views. kind: 'all' (whole sheet),
    // 'sheet' (scrap frame), 'piece' (cut-free pieces), 'slug' (fall-out from holes).
    // 'all' is repainted only where something changed.
    getCanvas(kind) {
      kind = kind || 'all';
      this.cvs = this.cvs || {};
      let c = this.cvs[kind];
      if (!c) {
        const cv = document.createElement('canvas');
        cv.width = this.nx; cv.height = this.ny;
        const cx = cv.getContext('2d');
        c = this.cvs[kind] = { cv, cx, img: cx.createImageData(this.nx, this.ny), painted: null, count: 0 };
      }
      this.paintCount = this.paintCount || 0;
      if (kind === 'all') {
        const d = c.painted === null ? 'all' : this.dirty;
        if (d) {
          const r = d === 'all' ? null : [Math.max(0, d[0] - 1), Math.max(0, d[1] - 1), Math.min(this.nx - 1, d[2] + 1), Math.min(this.ny - 1, d[3] + 1)];
          if (!r || (r[2] >= r[0] && r[3] >= r[1])) {
            this.paint(c.img, null, r);
            if (r) c.cx.putImageData(c.img, 0, 0, r[0], this.ny - 1 - r[3], r[2] - r[0] + 1, r[3] - r[1] + 1);
            else c.cx.putImageData(c.img, 0, 0);
            c.count++; this.paintCount++;
          }
          this.dirty = null;
          c.painted = this.version;
        }
      } else if (c.painted !== this.version) {
        this.classify();
        const want = kind === 'sheet' ? (lv) => !(lv > 0) : kind === 'piece' ? (lv) => lv > 0 && lv % 2 === 1 : (lv) => lv >= 2 && lv % 2 === 0;
        this.paint(c.img, want, null);
        c.cx.putImageData(c.img, 0, 0);
        c.painted = this.version; c.count++; this.paintCount++;
      }
      return c.cv;
    }
    canvasCount(kind) { return this.cvs && this.cvs[kind || 'all'] ? this.cvs[kind || 'all'].count : -1; }

    // RGBA image (rows top->bottom = +Y down) for 2D/3D display
    // filter(level) decides which regions are drawn (null = everything); rect = [i0,j0,i1,j1] or null
    paint(img, filter, rect) {
      const nx = this.nx, ny = this.ny, d = img.data, mat = this.cfg.mat;
      const base = mat.rgb, burn = mat.burnRgb, E0 = mat.engE, lim = this.cutLimit;
      const bx = this.box.min[0], by = this.box.min[1], c = this.cell;
      const alphaBase = mat.opacity < 1 ? Math.round(mat.opacity * 255) : 255;
      const i0 = rect ? rect[0] : 0, j0 = rect ? rect[1] : 0, i1 = rect ? rect[2] : nx - 1, j1 = rect ? rect[3] : ny - 1;
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const idx = j * nx + i;
          const o = ((ny - 1 - j) * nx + i) * 4;
          const e0 = this.E[idx];
          // heat spreads a little: darkness uses a light 3x3 blur of the energy
          let e = e0;
          if (i > 0 && j > 0 && i < nx - 1 && j < ny - 1) {
            const E = this.E;
            e = e0 * 0.4 + (E[idx - 1] + E[idx + 1] + E[idx - nx] + E[idx + nx]) * 0.1 + (E[idx - nx - 1] + E[idx - nx + 1] + E[idx + nx - 1] + E[idx + nx + 1]) * 0.05;
            if (e0 > e) e = (e + e0) / 2;
          }
          if (e0 >= lim || (filter && !filter(this.labels[idx] >= 0 ? this.level[this.labels[idx]] : 0))) { d[o + 3] = 0; continue; }
          const g = mat.grain ? 1 + Materials.grain(bx + (i + 0.5) * c, by + (j + 0.5) * c) * mat.grain : 1;
          const k = 1 - Math.exp(-e / E0);               // 0 = untouched, 1 = fully charred
          d[o] = Math.round(255 * Math.min(1, base[0] * g + (burn[0] - base[0] * g) * k));
          d[o + 1] = Math.round(255 * Math.min(1, base[1] * g + (burn[1] - base[1] * g) * k));
          d[o + 2] = Math.round(255 * Math.min(1, base[2] * g + (burn[2] - base[2] * g) * k));
          d[o + 3] = k > 0.02 && alphaBase < 255 ? Math.min(255, alphaBase + Math.round(k * 120)) : alphaBase;
        }
      }
    }
  }

  global.LaserSim = LaserSim;
})(window);
