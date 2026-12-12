/* 3D view with three.js: toolpath lines, tool model, stock / sheet,
 * optional material-removal mesh, and a small orbit/pan/zoom controller
 * that works with mouse and touch. Z is up, like on a machine.
 */
(function (global) {
  'use strict';
  const T = global.THREE;

  class Orbit {
    constructor(cam, el, onChange) {
      this.cam = cam; this.el = el; this.onChange = onChange;
      this.target = new T.Vector3();
      this.theta = -Math.PI / 4; // around Z
      this.phi = Math.PI / 3.2;  // from +Z
      this.dist = 200;
      this.pointers = new Map();
      el.addEventListener('contextmenu', (e) => e.preventDefault());
      el.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.dist *= Math.exp(e.deltaY * 0.0012);
        this.clamp(); this.update();
      }, { passive: false });
      el.addEventListener('pointerdown', (e) => {
        el.setPointerCapture(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, btn: e.button, shift: e.shiftKey });
      });
      const end = (e) => { this.pointers.delete(e.pointerId); this.pinch = null; };
      el.addEventListener('pointerup', end);
      el.addEventListener('pointercancel', end);
      el.addEventListener('pointermove', (e) => {
        const p = this.pointers.get(e.pointerId);
        if (!p) return;
        const dx = e.clientX - p.x, dy = e.clientY - p.y;
        p.x = e.clientX; p.y = e.clientY;
        if (this.pointers.size === 1) {
          if (p.btn === 2 || p.btn === 1 || p.shift) this.pan(dx, dy);
          else { this.theta -= dx * 0.008; this.phi -= dy * 0.008; }
        } else if (this.pointers.size === 2) {
          const pts = Array.from(this.pointers.values());
          const d = Math.hypot(pts[0].x - pts[1].x, pts[0].y - pts[1].y);
          const cx = (pts[0].x + pts[1].x) / 2, cy = (pts[0].y + pts[1].y) / 2;
          if (this.pinch) {
            this.dist *= this.pinch.d / Math.max(1, d);
            this.pan(cx - this.pinch.cx, cy - this.pinch.cy);
          }
          this.pinch = { d, cx, cy };
        }
        this.clamp(); this.update();
      });
    }
    clamp() {
      this.phi = Math.max(0.001, Math.min(Math.PI - 0.001, this.phi));
      this.dist = Math.max(0.5, Math.min(100000, this.dist));
    }
    pan(dx, dy) {
      const h = this.el.clientHeight || 1;
      const k = 2 * this.dist * Math.tan(this.cam.fov * Math.PI / 360) / h;
      const right = new T.Vector3().setFromMatrixColumn(this.cam.matrix, 0);
      const up = new T.Vector3().setFromMatrixColumn(this.cam.matrix, 1);
      this.target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    }
    set(theta, phi) { this.theta = theta; this.phi = phi; this.clamp(); this.update(); }
    update() {
      const sp = Math.sin(this.phi);
      this.cam.position.set(
        this.target.x + this.dist * sp * Math.cos(this.theta),
        this.target.y + this.dist * sp * Math.sin(this.theta),
        this.target.z + this.dist * Math.cos(this.phi));
      this.cam.lookAt(this.target);
      this.cam.updateMatrixWorld();
      this.cam.near = Math.max(0.01, this.dist / 1000);
      this.cam.far = this.dist * 100;
      this.cam.updateProjectionMatrix();
      if (this.onChange) this.onChange();
    }
  }

  function depthRGB(t) {
    const c = new T.Color();
    c.setHSL((190 + Math.max(0, Math.min(1, t)) * 120) / 360, 0.85, 0.6 - t * 0.12);
    return c;
  }

  class View3D {
    constructor(container, app) {
      this.container = container;
      this.app = app;
      this.ok = false;
      try {
        this.renderer = new T.WebGLRenderer({ antialias: true, preserveDrawingBuffer: true });
      } catch (e) {
        container.innerHTML = '<div class="nogl">อุปกรณ์นี้ไม่รองรับ WebGL – ใช้มุมมอง 2D แทน</div>';
        return;
      }
      this.ok = true;
      this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      container.appendChild(this.renderer.domElement);
      this.scene = new T.Scene();
      this.camera = new T.PerspectiveCamera(45, 1, 0.1, 10000);
      this.camera.up.set(0, 0, 1);
      this.orbit = new Orbit(this.camera, this.renderer.domElement, () => { this.needsDraw = true; });

      this.scene.add(new T.HemisphereLight(0xffffff, 0x334155, 1.1));
      const dl = new T.DirectionalLight(0xffffff, 1.4);
      dl.position.set(1, -1.5, 2);
      this.scene.add(dl);
      const dl2 = new T.DirectionalLight(0xffffff, 0.4);
      dl2.position.set(-1, 1, 0.5);
      this.scene.add(dl2);

      this.world = new T.Group();
      this.scene.add(this.world);
      this.pathGroup = new T.Group();
      this.scene.add(this.pathGroup);
      this.stockGroup = new T.Group();
      this.scene.add(this.stockGroup);
      this.tool = new T.Group();
      this.scene.add(this.tool);

      // partial line for the current move
      this.curGeom = new T.BufferGeometry();
      this.curGeom.setAttribute('position', new T.BufferAttribute(new Float32Array(6), 3));
      this.curLine = new T.Line(this.curGeom, new T.LineBasicMaterial({ color: 0xffffff }));
      this.curLine.frustumCulled = false;
      this.scene.add(this.curLine);

      this.showRapids = true;
      this.showPath = true;
      this.resize();
      this.buildTool();
    }

    resize() {
      if (!this.ok) return;
      const r = this.container.getBoundingClientRect();
      const w = Math.max(1, r.width), h = Math.max(1, r.height);
      this.renderer.setSize(w, h, false);
      this.renderer.domElement.style.width = w + 'px';
      this.renderer.domElement.style.height = h + 'px';
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.needsDraw = true;
    }

    clearGroup(g) {
      while (g.children.length) {
        const c = g.children.pop();
        c.traverse((o) => { if (o.geometry) o.geometry.dispose(); if (o.material) (Array.isArray(o.material) ? o.material : [o.material]).forEach((m) => m.dispose()); });
      }
    }

    buildWorld() {
      if (!this.ok) return;
      this.clearGroup(this.world);
      const th = this.app.theme;
      this.scene.background = new T.Color(th.bg3d);
      const box = this.app.getStockBox();
      const size = Math.max(box.max[0] - box.min[0], box.max[1] - box.min[1], 10);
      let step = Math.pow(10, Math.floor(Math.log10(size / 4)));
      if (size / step > 40) step *= 5;
      const ext = Math.ceil(size * 1.2 / step) * step;
      const cx = Math.round((box.min[0] + box.max[0]) / 2 / step) * step;
      const cy = Math.round((box.min[1] + box.max[1]) / 2 / step) * step;
      const pts = [];
      for (let v = -ext; v <= ext + 1e-9; v += step) {
        pts.push(cx + v, cy - ext, 0, cx + v, cy + ext, 0);
        pts.push(cx - ext, cy + v, 0, cx + ext, cy + v, 0);
      }
      const gz = Math.min(box.min[2], 0) - 0.01;
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.Float32BufferAttribute(pts, 3));
      const grid = new T.LineSegments(g, new T.LineBasicMaterial({ color: th.grid3d, transparent: true, opacity: 0.5 }));
      grid.position.z = gz;
      this.world.add(grid);
      // axes
      const L = Math.max(10, size * 0.25);
      const axes = [[L, 0, 0, 0xef4444], [0, L, 0, 0x22c55e], [0, 0, L, 0x3b82f6]];
      for (const a of axes) {
        const ag = new T.BufferGeometry();
        ag.setAttribute('position', new T.Float32BufferAttribute([0, 0, 0, a[0], a[1], a[2]], 3));
        this.world.add(new T.Line(ag, new T.LineBasicMaterial({ color: a[3] })));
        const cone = new T.Mesh(new T.ConeGeometry(L * 0.04, L * 0.12, 12), new T.MeshBasicMaterial({ color: a[3] }));
        cone.position.set(a[0], a[1], a[2]);
        if (a[0]) cone.rotation.z = -Math.PI / 2; else if (a[2]) cone.rotation.x = Math.PI / 2;
        this.world.add(cone);
      }
      this.needsDraw = true;
    }

    buildStock() {
      if (!this.ok) return;
      this.clearGroup(this.stockGroup);
      this.hmMesh = null;
      const s = this.app.settings;
      const box = this.app.getStockBox();
      const w = box.max[0] - box.min[0], h = box.max[1] - box.min[1], d = Math.max(0.1, box.max[2] - box.min[2]);
      if (s.mode === 'cnc' && this.app.heightmap && s.simulate) {
        this.buildHeightmapMesh();
        return;
      }
      if (!s.showStock) return;
      const laser = s.mode === 'laser';
      const geo = new T.BoxGeometry(w, h, d);
      const mat = new T.MeshStandardMaterial({
        color: laser ? (s.burnPreview ? 0xd6b48a : 0x94a3b8) : 0xc7a77a,
        transparent: true, opacity: laser ? 0.85 : 0.35, roughness: 0.8, depthWrite: !(!laser)
      });
      const mesh = new T.Mesh(geo, mat);
      mesh.position.set(box.min[0] + w / 2, box.min[1] + h / 2, box.min[2] + d / 2);
      this.stockGroup.add(mesh);
      const edges = new T.LineSegments(new T.EdgesGeometry(geo), new T.LineBasicMaterial({ color: 0x8b6b45, transparent: true, opacity: 0.8 }));
      edges.position.copy(mesh.position);
      this.stockGroup.add(edges);
      this.needsDraw = true;
    }

    buildHeightmapMesh() {
      const hm = this.app.heightmap;
      const nx = hm.nx, ny = hm.ny;
      // top surface (nx*ny) + walls (4 sides * 2 rows)
      const wallN = 2 * (nx + ny) * 2;
      const nv = nx * ny + wallN;
      const pos = new Float32Array(nv * 3);
      const col = new Float32Array(nv * 3);
      const idx = [];
      const x0 = hm.box.min[0] + hm.cell / 2, y0 = hm.box.min[1] + hm.cell / 2;
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const k = (j * nx + i) * 3;
        pos[k] = x0 + i * hm.cell; pos[k + 1] = y0 + j * hm.cell; pos[k + 2] = hm.top;
      }
      for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
        idx.push(a, b, d, a, d, c);
      }
      // walls: list of border cell indices in order around
      const border = [];
      for (let i = 0; i < nx; i++) border.push([i, 0, 0, -1]);
      for (let j = 0; j < ny; j++) border.push([nx - 1, j, 1, 0]);
      for (let i = nx - 1; i >= 0; i--) border.push([i, ny - 1, 0, 1]);
      for (let j = ny - 1; j >= 0; j--) border.push([0, j, -1, 0]);
      const wb = nx * ny;
      this.wallMap = [];
      for (let n = 0; n < border.length; n++) {
        const [i, j, ox, oy] = border[n];
        let px = x0 + i * hm.cell + ox * hm.cell / 2, py = y0 + j * hm.cell + oy * hm.cell / 2;
        if (oy !== 0 && (i === 0 || i === nx - 1)) px += (i === 0 ? -1 : 1) * hm.cell / 2;
        if (ox !== 0 && (j === 0 || j === ny - 1)) py += (j === 0 ? -1 : 1) * hm.cell / 2;
        const vt = wb + n * 2, vb = vt + 1;
        pos[vt * 3] = px; pos[vt * 3 + 1] = py; pos[vt * 3 + 2] = hm.top;
        pos[vb * 3] = px; pos[vb * 3 + 1] = py; pos[vb * 3 + 2] = hm.bottom;
        this.wallMap.push(j * nx + i);
      }
      for (let n = 0; n < border.length; n++) {
        const a = wb + n * 2, b = a + 1;
        const c = wb + ((n + 1) % border.length) * 2, d = c + 1;
        idx.push(a, c, b, b, c, d);
      }
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.BufferAttribute(pos, 3));
      geo.setAttribute('color', new T.BufferAttribute(col, 3));
      geo.setIndex(idx);
      const mat = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0.05, side: T.DoubleSide, flatShading: false });
      this.hmMesh = new T.Mesh(geo, mat);
      this.stockGroup.add(this.hmMesh);
      this.hmVersion = -1;
      this.updateHeightmapMesh();
    }

    updateHeightmapMesh() {
      if (!this.ok) return;
      const hm = this.app.heightmap;
      if (!this.hmMesh || !hm || this.hmVersion === hm.version) return;
      this.hmVersion = hm.version;
      const geo = this.hmMesh.geometry;
      const pos = geo.attributes.position.array, col = geo.attributes.color.array;
      const n = hm.nx * hm.ny;
      const range = Math.max(0.001, hm.top - hm.bottom);
      const mat = this.app.settings.material;
      const base = mat === 'aluminum' ? [0.78, 0.8, 0.84] : mat === 'acrylic' ? [0.55, 0.75, 0.95] : mat === 'foam' ? [0.95, 0.85, 0.45] : [0.85, 0.68, 0.45];
      const cut = mat === 'aluminum' ? [0.55, 0.6, 0.7] : mat === 'acrylic' ? [0.3, 0.5, 0.85] : mat === 'foam' ? [0.85, 0.55, 0.2] : [0.62, 0.42, 0.22];
      for (let i = 0; i < n; i++) {
        const z = hm.h[i];
        pos[i * 3 + 2] = z;
        const t = (hm.top - z) / range;
        const k = t > 0.0005 ? 0.35 + 0.65 * t : 0;
        col[i * 3] = base[0] + (cut[0] - base[0]) * k;
        col[i * 3 + 1] = base[1] + (cut[1] - base[1]) * k;
        col[i * 3 + 2] = base[2] + (cut[2] - base[2]) * k;
        if (z <= hm.bottom + 1e-4) { col[i * 3] *= 0.4; col[i * 3 + 1] *= 0.4; col[i * 3 + 2] *= 0.4; }
      }
      const wb = n;
      for (let w = 0; w < this.wallMap.length; w++) {
        const vt = wb + w * 2;
        pos[vt * 3 + 2] = hm.h[this.wallMap[w]];
        const c = base;
        col[vt * 3] = c[0] * 0.85; col[vt * 3 + 1] = c[1] * 0.85; col[vt * 3 + 2] = c[2] * 0.85;
        col[vt * 3 + 3] = c[0] * 0.7; col[vt * 3 + 4] = c[1] * 0.7; col[vt * 3 + 5] = c[2] * 0.7;
      }
      geo.attributes.position.needsUpdate = true;
      geo.attributes.color.needsUpdate = true;
      geo.computeVertexNormals();
      geo.computeBoundingSphere();
      this.needsDraw = true;
    }

    buildTool() {
      if (!this.ok) return;
      this.clearGroup(this.tool);
      const s = this.app.settings;
      if (s.mode === 'laser') {
        const head = new T.Mesh(new T.CylinderGeometry(4, 4, 14, 24), new T.MeshStandardMaterial({ color: 0x334155, metalness: 0.5, roughness: 0.4 }));
        head.rotation.x = Math.PI / 2; head.position.z = 16;
        const nozzle = new T.Mesh(new T.ConeGeometry(3, 6, 24), new T.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.7, roughness: 0.3 }));
        nozzle.rotation.x = -Math.PI / 2; nozzle.position.z = 6;
        const beamMat = new T.MeshBasicMaterial({ color: 0xff2a1a, transparent: true, opacity: 0.85 });
        this.beam = new T.Mesh(new T.CylinderGeometry(0.2, 0.2, 3, 8), beamMat);
        this.beam.rotation.x = Math.PI / 2; this.beam.position.z = 1.5;
        this.glow = new T.Mesh(new T.SphereGeometry(1.2, 16, 12), new T.MeshBasicMaterial({ color: 0xffd0a0, transparent: true, opacity: 0.9 }));
        this.tool.add(head, nozzle, this.beam, this.glow);
      } else {
        const r = Math.max(0.1, s.toolDia / 2);
        const flute = Math.max(r * 6, 6);
        let tip;
        const mat = new T.MeshStandardMaterial({ color: 0xd1d5db, metalness: 0.85, roughness: 0.25 });
        if (s.toolType === 'ball') {
          tip = new T.Group();
          const sph = new T.Mesh(new T.SphereGeometry(r, 20, 12), mat);
          sph.position.z = r;
          const cyl = new T.Mesh(new T.CylinderGeometry(r, r, flute - r, 20), mat);
          cyl.rotation.x = Math.PI / 2; cyl.position.z = r + (flute - r) / 2;
          tip.add(sph, cyl);
        } else if (s.toolType === 'vbit') {
          tip = new T.Group();
          const hgt = r / Math.tan((s.vAngle || 90) * Math.PI / 360);
          const cone = new T.Mesh(new T.ConeGeometry(r, hgt, 24), mat);
          cone.rotation.x = -Math.PI / 2; cone.position.z = hgt / 2;
          const cyl = new T.Mesh(new T.CylinderGeometry(r, r, flute, 20), mat);
          cyl.rotation.x = Math.PI / 2; cyl.position.z = hgt + flute / 2;
          tip.add(cone, cyl);
        } else {
          tip = new T.Mesh(new T.CylinderGeometry(r, r, flute, 24), mat);
          tip.rotation.x = Math.PI / 2; tip.position.z = flute / 2;
        }
        const shank = new T.Mesh(new T.CylinderGeometry(Math.max(r, 1.5), Math.max(r, 1.5), flute * 1.2, 20), new T.MeshStandardMaterial({ color: 0x9ca3af, metalness: 0.8, roughness: 0.35 }));
        shank.rotation.x = Math.PI / 2; shank.position.z = flute * 1.6 + (s.toolType === 'vbit' ? r : 0);
        const holder = new T.Mesh(new T.CylinderGeometry(Math.max(r * 2.5, 6), Math.max(r * 1.8, 4), flute, 24), new T.MeshStandardMaterial({ color: 0x475569, metalness: 0.6, roughness: 0.4 }));
        holder.rotation.x = Math.PI / 2; holder.position.z = flute * 2.7 + (s.toolType === 'vbit' ? r : 0);
        this.tool.add(tip, shank, holder);
        this.beam = this.glow = null;
      }
      this.needsDraw = true;
    }

    setResult(result) {
      if (!this.ok) return;
      this.result = result;
      this.clearGroup(this.pathGroup);
      this.buildWorld();
      this.buildStock();
      this.buildTool();
      const moves = result.moves;
      const s = this.app.settings;
      const laser = s.mode === 'laser';
      const n = moves.length;
      const pos = new Float32Array(n * 6);
      const col = new Float32Array(n * 6);
      const b = result.stats.cutBounds;
      const zr = [b.min[2], b.max[2]];
      const rapidC = new T.Color(0xf59e0b);
      const travelC = new T.Color(0x64748b);
      const tmp = new T.Color();
      for (let i = 0; i < n; i++) {
        const m = moves[i];
        pos.set([m.x0, m.y0, m.z0, m.x1, m.y1, m.z1], i * 6);
        let c;
        if (m.rapid) c = rapidC;
        else if (laser) {
          if (m.laser) { tmp.setHSL((50 - m.power * 50) / 360, 1, 0.6 - m.power * 0.12); c = tmp; }
          else c = travelC;
        } else {
          const t = zr[1] - zr[0] > 1e-6 ? (zr[1] - Math.min(m.z0, m.z1)) / (zr[1] - zr[0]) : 0.5;
          c = depthRGB(t);
        }
        col.set([c.r, c.g, c.b, c.r, c.g, c.b], i * 6);
        if (!this.showRapids && (m.rapid || (laser && !m.laser))) {
          // collapse hidden segments
          pos.set([m.x1, m.y1, m.z1], i * 6);
        }
      }
      const pa = new T.BufferAttribute(pos, 3), ca = new T.BufferAttribute(col, 3);
      const g1 = new T.BufferGeometry(); g1.setAttribute('position', pa); g1.setAttribute('color', ca);
      const g2 = new T.BufferGeometry(); g2.setAttribute('position', pa); g2.setAttribute('color', ca);
      this.ghost = new T.LineSegments(g1, new T.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.22, depthWrite: false }));
      this.done = new T.LineSegments(g2, new T.LineBasicMaterial({ vertexColors: true }));
      this.ghost.frustumCulled = this.done.frustumCulled = false;
      this.pathGroup.add(this.ghost, this.done);
      this.pathGroup.visible = this.showPath;
      this.needsDraw = true;
    }

    fit() {
      if (!this.ok) return;
      const box = this.app.getStockBox();
      let min = box.min.slice(), max = box.max.slice();
      if (this.result && this.result.moves.length) {
        const b = this.result.stats.bounds;
        for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], b.min[k]); max[k] = Math.max(max[k], b.max[k]); }
      }
      this.orbit.target.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
      const r = Math.max(5, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
      this.orbit.dist = r / Math.sin(this.camera.fov * Math.PI / 360) * 1.1;
      this.orbit.update();
    }

    view(name) {
      if (!this.ok) return;
      const o = this.orbit;
      if (name === 'top') o.set(-Math.PI / 2, 0.001);
      else if (name === 'front') o.set(-Math.PI / 2, Math.PI / 2);
      else if (name === 'right') o.set(0, Math.PI / 2);
      else o.set(-Math.PI / 3.2, Math.PI / 3.3);
      this.fit();
    }

    update(pos) {
      if (!this.ok || !this.result) return;
      const moves = this.result.moves;
      if (pos && pos.i >= 0) {
        this.done.geometry.setDrawRange(0, pos.i * 2);
        const m = moves[pos.i];
        const a = this.curGeom.attributes.position.array;
        a[0] = m.x0; a[1] = m.y0; a[2] = m.z0; a[3] = pos.x; a[4] = pos.y; a[5] = pos.z;
        this.curGeom.attributes.position.needsUpdate = true;
        this.curLine.visible = this.showPath && m.len > 0 && (this.showRapids || !m.rapid);
        this.curLine.material.color.set(m.rapid ? 0xf59e0b : (this.app.settings.mode === 'laser' && m.laser ? 0xffcc66 : 0xffffff));
        this.tool.position.set(pos.x, pos.y, pos.z);
        if (this.beam) {
          const on = m.laser && pos.f < 1;
          this.beam.visible = on; this.glow.visible = on;
          if (on) {
            const sc = 0.5 + m.power * 1.5;
            this.glow.scale.setScalar(sc);
            this.beam.material.opacity = 0.4 + 0.6 * m.power;
          }
        }
      } else {
        this.done.geometry.setDrawRange(0, 0);
        this.curLine.visible = false;
      }
      this.updateHeightmapMesh();
      this.needsDraw = true;
    }

    setPathVisible(v) { if (!this.ok) return; this.showPath = v; this.pathGroup.visible = v; this.needsDraw = true; }

    render() {
      if (!this.ok || !this.needsDraw) return;
      this.renderer.render(this.scene, this.camera);
      this.needsDraw = false;
    }

    toPNG() { this.needsDraw = true; this.render(); return this.renderer.domElement.toDataURL('image/png'); }
  }

  global.View3D = View3D;
})(window);
