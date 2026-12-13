/* Material removal simulation on a height field (Z-map).
 * Each cell stores the top surface height of the stock. Moving the tool
 * along a segment stamps the tool shape (flat / ball / V-bit) into it.
 */
(function (global) {
  'use strict';

  class Heightmap {
    constructor(box, resolution, tool) {
      this.box = box;
      const w = box.max[0] - box.min[0], h = box.max[1] - box.min[1];
      const res = Math.max(20, Math.min(600, resolution | 0));
      this.cell = Math.max(w, h) / res;
      this.nx = Math.max(2, Math.ceil(w / this.cell));
      this.ny = Math.max(2, Math.ceil(h / this.cell));
      this.top = box.max[2];
      this.bottom = box.min[2];
      this.h = new Float32Array(this.nx * this.ny).fill(this.top);
      this.setTool(tool);
      this.carvedIndex = 0;
      this.version = 0;
      this.dirty = { d3: 'all', d2: 'all' };
    }

    // consumers ('d3', 'd2') take the area changed since they last looked: 'all', null or [i0,j0,i1,j1]
    takeDirty(key) { const d = this.dirty[key]; this.dirty[key] = null; return d; }
    markDirty(i0, j0, i1, j1) {
      for (const k in this.dirty) {
        const d = this.dirty[k];
        if (d === 'all') continue;
        this.dirty[k] = d ? [Math.min(d[0], i0), Math.min(d[1], j0), Math.max(d[2], i1), Math.max(d[3], j1)] : [i0, j0, i1, j1];
      }
    }

    setTool(tool) {
      this.tool = tool; // {dia, type:'flat'|'ball'|'vbit', angle}
      const r = tool.dia / 2;
      const rc = Math.ceil(r / this.cell) + 1;
      const kernel = [];
      const tanHalf = Math.tan((tool.angle || 90) * Math.PI / 360);
      for (let j = -rc; j <= rc; j++) {
        for (let i = -rc; i <= rc; i++) {
          const d = Math.hypot(i * this.cell, j * this.cell);
          if (d > r + this.cell * 0.35) continue;
          const dd = Math.min(d, r);
          let off = 0;
          if (tool.type === 'ball') off = r - Math.sqrt(Math.max(0, r * r - dd * dd));
          else if (tool.type === 'vbit') off = dd / tanHalf;
          kernel.push(i, j, off);
        }
      }
      if (kernel.length === 0) kernel.push(0, 0, 0);
      this.kernel = new Float32Array(kernel);
      this.kernelR = rc;
    }

    reset() { this.h.fill(this.top); this.carvedIndex = 0; this.version++; this.dirty = { d3: 'all', d2: 'all' }; }

    stamp(x, y, z) {
      const ci = Math.floor((x - this.box.min[0]) / this.cell);
      const cj = Math.floor((y - this.box.min[1]) / this.cell);
      const k = this.kernel, nx = this.nx, ny = this.ny, h = this.h;
      let changed = false;
      for (let n = 0; n < k.length; n += 3) {
        const i = ci + k[n], j = cj + k[n + 1];
        if (i < 0 || j < 0 || i >= nx || j >= ny) continue;
        const v = z + k[n + 2];
        const idx = j * nx + i;
        if (v < h[idx]) { h[idx] = Math.max(this.bottom, v); changed = true; }
      }
      if (changed) { const R = this.kernelR || 0; this.markDirty(ci - R, cj - R, ci + R, cj + R); }
      return changed;
    }

    carveSegment(x0, y0, z0, x1, y1, z1) {
      if (Math.min(z0, z1) >= this.top) return false;
      const len = Math.hypot(x1 - x0, y1 - y0, z1 - z0);
      const step = this.cell * 0.5;
      const n = Math.max(1, Math.ceil(len / step));
      let changed = false;
      for (let s = 0; s <= n; s++) {
        const f = s / n;
        const z = z0 + (z1 - z0) * f;
        if (z >= this.top) continue;
        if (this.stamp(x0 + (x1 - x0) * f, y0 + (y1 - y0) * f, z)) changed = true;
      }
      return changed;
    }

    // Carve all moves up to index `to` (exclusive) plus a partial move.
    // Returns true if the surface changed. Limited work per call (budget ms).
    carveTo(moves, to, pos, budgetMs) {
      if (to < this.carvedIndex) this.reset();
      const t0 = performance.now();
      let changed = false;
      while (this.carvedIndex < to) {
        const m = moves[this.carvedIndex];
        if (m.len > 0 && this.carveSegment(m.x0, m.y0, m.z0, m.x1, m.y1, m.z1)) changed = true;
        this.carvedIndex++;
        if (budgetMs && performance.now() - t0 > budgetMs) break;
      }
      if (pos && this.carvedIndex === to && pos.i >= 0) {
        const m = moves[pos.i];
        if (m && m.len > 0 && this.carveSegment(m.x0, m.y0, m.z0, pos.x, pos.y, pos.z)) changed = true;
      }
      if (changed) this.version++;
      return this.carvedIndex >= to;
    }

    // cells cut through the full stock thickness, and the pieces they free
    classify() {
      if (this.classified === this.version) return this.parts;
      this.classified = this.version;
      const h = this.h, lim = this.bottom + 1e-3;
      let through = 0;
      for (let k = 0; k < h.length; k++) if (h[k] <= lim) through++;
      const r = global.classifyRegions(this.nx, this.ny, (k) => h[k] <= lim, Math.max(4, Math.round(1 / (this.cell * this.cell))));
      this.labels = r.labels;
      this.level = r.level;
      this.parts = { count: r.parts, slugs: r.slugs, through };
      return this.parts;
    }
    // 'frame' | 'piece' | 'slug' | 'cut' for a cell
    kindOf(k) {
      const L = this.labels[k];
      if (L < 0) return 'cut';
      const lv = this.level[L];
      return lv > 0 && lv % 2 === 1 ? 'piece' : lv >= 2 ? 'slug' : 'frame';
    }

    volumeRemoved() {
      let v = 0;
      const a = this.cell * this.cell;
      for (let i = 0; i < this.h.length; i++) v += (this.top - this.h[i]) * a;
      return v; // mm^3
    }
  }

  global.Heightmap = Heightmap;
})(window);
