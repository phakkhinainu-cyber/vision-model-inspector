/* 3D view with three.js: toolpath lines, tool model, stock / sheet,
 * optional material-removal mesh, and a small orbit/pan/zoom controller
 * that works with mouse and touch. Z is up, like on a machine.
 */
(function (global) {
  'use strict';
  const T = global.THREE;

  /* Camera controller.
   *  mode 'free'      : trackball – drag rotates in any direction, can go upside down
   *  mode 'turntable' : rotate around the vertical axis, pitch limited to the poles
   * Right/middle drag, Shift+drag or two fingers pan; wheel or pinch zooms.
   */
  class Orbit {
    constructor(cam, el, onChange) {
      this.cam = cam; this.el = el; this.onChange = onChange;
      this.target = new T.Vector3();
      this.offset = new T.Vector3(100, -100, 100);
      this.up = new T.Vector3(0, 0, 1);
      this.mode = 'free';
      this.pointers = new Map();
      this.onUserMove = null;
      el.addEventListener('contextmenu', (e) => e.preventDefault());
      el.addEventListener('wheel', (e) => {
        e.preventDefault();
        this.dist *= Math.exp(e.deltaY * 0.0012);
        this.update();
      }, { passive: false });
      el.addEventListener('pointerdown', (e) => {
        el.setPointerCapture(e.pointerId);
        this.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY, btn: e.button, shift: e.shiftKey });
        if (this.onUserMove) this.onUserMove();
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
          else this.rotate(dx, dy);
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
        this.update();
      });
    }
    get dist() { return this.offset.length(); }
    set dist(v) { this.offset.setLength(Math.max(0.5, Math.min(100000, v))); }
    rotate(dx, dy) {
      const k = 0.008;
      const q = new T.Quaternion();
      if (this.mode === 'free') {
        // yaw around the camera's up, pitch around the camera's right axis
        const right = new T.Vector3().crossVectors(this.up, this.offset).normalize();
        q.setFromAxisAngle(this.up.clone().normalize(), -dx * k);
        const q2 = new T.Quaternion().setFromAxisAngle(right, -dy * k);
        q.multiply(q2);
        this.offset.applyQuaternion(q);
        this.up.applyQuaternion(q).normalize();
      } else {
        const Z = new T.Vector3(0, 0, 1);
        q.setFromAxisAngle(Z, -dx * k);
        this.offset.applyQuaternion(q);
        const right = new T.Vector3().crossVectors(Z, this.offset);
        if (right.lengthSq() < 1e-9) right.set(1, 0, 0);
        right.normalize();
        const cur = Math.acos(Math.max(-1, Math.min(1, this.offset.clone().normalize().z)));
        const next = Math.max(0.01, Math.min(Math.PI - 0.01, cur - dy * k));
        this.offset.applyAxisAngle(right, next - cur);
        this.up.set(0, 0, 1);
      }
    }
    // spin the view around a world axis (auto-rotate)
    spin(axis, angle) {
      const q = new T.Quaternion().setFromAxisAngle(axis, angle);
      this.offset.applyQuaternion(q);
      this.up.applyQuaternion(q).normalize();
      this.update();
    }
    pan(dx, dy) {
      const h = this.el.clientHeight || 1;
      const k = 2 * this.dist * Math.tan(this.cam.fov * Math.PI / 360) / h;
      const right = new T.Vector3().setFromMatrixColumn(this.cam.matrix, 0);
      const up = new T.Vector3().setFromMatrixColumn(this.cam.matrix, 1);
      this.target.addScaledVector(right, -dx * k).addScaledVector(up, dy * k);
    }
    // theta: angle around Z, phi: angle from +Z
    set(theta, phi) {
      const d = this.dist;
      phi = Math.max(0.0005, Math.min(Math.PI - 0.0005, phi));
      this.offset.set(Math.sin(phi) * Math.cos(theta), Math.sin(phi) * Math.sin(theta), Math.cos(phi)).multiplyScalar(d);
      if (phi < 0.01) this.up.set(0, 1, 0); else if (phi > Math.PI - 0.01) this.up.set(0, -1, 0); else this.up.set(0, 0, 1);
      this.update();
    }
    update() {
      this.cam.position.copy(this.target).add(this.offset);
      this.cam.up.copy(this.up);
      this.cam.lookAt(this.target);
      this.cam.updateMatrixWorld();
      const d = this.dist;
      this.cam.near = Math.max(0.01, d / 1000);
      this.cam.far = d * 100;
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
      this.orbit = new Orbit(this.camera, this.renderer.domElement, () => { this.needsDraw = true; if (this.app.requestRedraw) this.app.requestRedraw(); });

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

      this.renderer.localClippingEnabled = true;
      this.planes = { x: new T.Plane(), y: new T.Plane(), z: new T.Plane() };
      this.activePlanes = [];
      this.sectionHelpers = new T.Group();
      this.scene.add(this.sectionHelpers);
      this.partOnly = false;
      this.autoRotate = false;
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
      this.latheGroup = null; this.chuck = null;
      const s = this.app.settings;
      const box = this.app.getStockBox();
      const w = box.max[0] - box.min[0], h = box.max[1] - box.min[1], d = Math.max(0.1, box.max[2] - box.min[2]);
      if (s.mode === 'lathe') { this.buildLathe(); return; }
      if (s.mode === 'cnc' && this.app.heightmap && s.simulate) {
        this.buildHeightmapMesh();
        return;
      }
      if (!s.showStock) return;
      const laser = s.mode === 'laser';
      const geo = new T.BoxGeometry(w, h, d);
      const mat = new T.MeshStandardMaterial({
        color: laser ? (s.burnPreview ? 0xd6b48a : 0x94a3b8) : 0xc7a77a,
        transparent: true, opacity: laser ? 0.85 : 0.35, roughness: 0.8, depthWrite: !(!laser), side: T.FrontSide
      });
      const mesh = new T.Mesh(geo, mat);
      mesh.position.set(box.min[0] + w / 2, box.min[1] + h / 2, box.min[2] + d / 2);
      this.stockGroup.add(mesh);
      const edges = new T.LineSegments(new T.EdgesGeometry(geo), new T.LineBasicMaterial({ color: 0x8b6b45, transparent: true, opacity: 0.8 }));
      edges.position.copy(mesh.position);
      edges.userData.noCap = true;
      this.stockGroup.add(edges);
      this.applySection();
      this.needsDraw = true;
    }

    buildHeightmapMesh() {
      const hm = this.app.heightmap;
      const nx = hm.nx, ny = hm.ny;
      // top surface (nx*ny) + walls (4 sides * 2 rows)
      const wallN = 2 * (nx + ny) * 2;
      const nv = nx * ny + wallN + 4;
      const pos = new Float32Array(nv * 3);
      const col = new Float32Array(nv * 3);
      const idx = [];
      // grid vertices span the stock box exactly so the walls close the solid
      const bx0 = hm.box.min[0], by0 = hm.box.min[1];
      const sx = (hm.box.max[0] - bx0) / (nx - 1), sy = (hm.box.max[1] - by0) / (ny - 1);
      const gx = (i) => bx0 + i * sx, gy = (j) => by0 + j * sy;
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const k = (j * nx + i) * 3;
        pos[k] = gx(i); pos[k + 1] = gy(j); pos[k + 2] = hm.top;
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
        const [i, j] = border[n];
        const px = gx(i), py = gy(j);
        const vt = wb + n * 2, vb = vt + 1;
        pos[vt * 3] = px; pos[vt * 3 + 1] = py; pos[vt * 3 + 2] = hm.top;
        pos[vb * 3] = px; pos[vb * 3 + 1] = py; pos[vb * 3 + 2] = hm.bottom;
        this.wallMap.push(j * nx + i);
      }
      for (let n = 0; n < border.length; n++) {
        const a = wb + n * 2, b = a + 1;
        const c = wb + ((n + 1) % border.length) * 2, d = c + 1;
        idx.push(a, b, c, b, d, c); // outward-facing walls
      }
      // bottom face
      const bb = wb + border.length * 2;
      const corners = [[hm.box.min[0], hm.box.min[1]], [hm.box.max[0], hm.box.min[1]], [hm.box.max[0], hm.box.max[1]], [hm.box.min[0], hm.box.max[1]]];
      corners.forEach((c, k) => { pos.set([c[0], c[1], hm.bottom], (bb + k) * 3); col.set([0.35, 0.3, 0.25], (bb + k) * 3); });
      idx.push(bb, bb + 2, bb + 1, bb, bb + 3, bb + 2);
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.BufferAttribute(pos, 3));
      geo.setAttribute('color', new T.BufferAttribute(col, 3));
      geo.setIndex(idx);
      const mat = new T.MeshStandardMaterial({ vertexColors: true, roughness: 0.75, metalness: 0.05, side: T.FrontSide, flatShading: false });
      this.hmMesh = new T.Mesh(geo, mat);
      this.stockGroup.add(this.hmMesh);
      this.hmVersion = -1;
      this.updateHeightmapMesh();
      this.applySection();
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

    buildTool(latheTool) {
      if (!this.ok) return;
      this.clearGroup(this.tool);
      const s = this.app.settings;
      if (s.mode === 'lathe') { this.buildLatheTool(latheTool || { type: 'turn' }); return; }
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
      const lathe = s.mode === 'lathe';
      const threadC = new T.Color(0xe879f9), turnC = new T.Color(0x22d3ee);
      for (let i = 0; i < n; i++) {
        const m = moves[i];
        if (lathe) pos.set([m.x0, 0, m.y0, m.x1, 0, m.y1], i * 6);
        else pos.set([m.x0, m.y0, m.z0, m.x1, m.y1, m.z1], i * 6);
        let c;
        if (m.rapid) c = rapidC;
        else if (lathe) c = m.thread ? threadC : turnC;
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
          pos.set(lathe ? [m.x1, 0, m.y1] : [m.x1, m.y1, m.z1], i * 6);
        }
      }
      const pa = new T.BufferAttribute(pos, 3), ca = new T.BufferAttribute(col, 3);
      const g1 = new T.BufferGeometry(); g1.setAttribute('position', pa); g1.setAttribute('color', ca);
      const g2 = new T.BufferGeometry(); g2.setAttribute('position', pa); g2.setAttribute('color', ca);
      this.ghost = new T.LineSegments(g1, new T.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.22, depthWrite: false }));
      this.done = new T.LineSegments(g2, new T.LineBasicMaterial({ vertexColors: true }));
      this.ghost.frustumCulled = this.done.frustumCulled = false;
      this.pathGroup.add(this.ghost, this.done);
      this.pathGroup.visible = this.showPath && !this.partOnly;
      this.curToolNo = -1;
      this.applySection();
      this.needsDraw = true;
    }

    fit() {
      if (!this.ok) return;
      const box = this.app.getStockBox();
      let min = box.min.slice(), max = box.max.slice();
      if (this.app.settings.mode === 'lathe') {
        min[0] -= (box.max[1] - box.min[1]) * 0.6; // chuck
      } else if (this.result && this.result.moves.length) {
        const b = this.result.stats.bounds;
        for (let k = 0; k < 3; k++) { min[k] = Math.min(min[k], b.min[k]); max[k] = Math.max(max[k], b.max[k]); }
      }
      this.orbit.target.set((min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2);
      const r = Math.max(5, Math.hypot(max[0] - min[0], max[1] - min[1], max[2] - min[2]) / 2);
      const halfV = this.camera.fov * Math.PI / 360;
      const halfH = Math.atan(Math.tan(halfV) * this.camera.aspect);
      this.orbit.dist = r / Math.sin(Math.min(halfV, halfH)) * 1.05;
      this.orbit.update();
    }

    view(name) {
      if (!this.ok) return;
      const o = this.orbit;
      if (name === 'top') o.set(-Math.PI / 2, 0.001);
      else if (name === 'front') o.set(-Math.PI / 2, Math.PI / 2);
      else if (name === 'right') o.set(0, Math.PI / 2);
      else if (this.app.settings.mode === 'lathe') o.set(-Math.PI / 2 + 0.55, Math.PI / 2.7);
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
        const lathe = this.app.settings.mode === 'lathe';
        if (lathe) { a[0] = m.x0; a[1] = 0; a[2] = m.y0; a[3] = pos.x; a[4] = 0; a[5] = pos.y; }
        else { a[0] = m.x0; a[1] = m.y0; a[2] = m.z0; a[3] = pos.x; a[4] = pos.y; a[5] = pos.z; }
        this.curGeom.attributes.position.needsUpdate = true;
        this.curLine.visible = this.showPath && !this.partOnly && m.len > 0 && (this.showRapids || !m.rapid);
        this.tool.visible = !this.partOnly;
        this.curLine.material.color.set(m.rapid ? 0xf59e0b : (this.app.settings.mode === 'laser' && m.laser ? 0xffcc66 : 0xffffff));
        if (lathe) {
          this.tool.position.set(pos.x, 0, pos.y);
          if (m.tool !== this.curToolNo) {
            this.curToolNo = m.tool;
            const tt = LatheGCode.parseToolTable(this.app.settings.latheTools)[m.tool] || { type: 'turn' };
            this.buildTool(tt);
          }
          if (this.chuck) {
            const now = performance.now();
            const dt = this.lastSpin ? Math.min(0.1, (now - this.lastSpin) / 1000) : 0;
            this.lastSpin = now;
            if (m.spindle !== 5 && this.app.playing) this.chuck.rotation.x += dt * Math.min(m.rpm || 0, 150) / 60 * Math.PI * 2 * (m.spindle === 4 ? 1 : -1);
          }
        } else this.tool.position.set(pos.x, pos.y, pos.z);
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

    latheMaterial() {
      const m = this.app.settings.material;
      const col = m === 'wood' ? 0xc7a77a : m === 'acrylic' ? 0x93c5fd : m === 'foam' ? 0xd4a94a : 0xb8c2cc;
      return new T.MeshStandardMaterial({ color: col, metalness: m === 'aluminum' ? 0.55 : 0.15, roughness: m === 'aluminum' ? 0.35 : 0.7, side: T.FrontSide, flatShading: true });
    }

    buildLathe() {
      const box = this.app.getStockBox();
      const R = box.max[1];
      const zMin = box.min[0];
      // chuck with three jaws (spins while the spindle runs)
      const chuck = new T.Group();
      const Rc = Math.max(R * 1.8, R + 20), Lc = Math.max(20, R * 0.9);
      const body = new T.Mesh(new T.CylinderGeometry(Rc, Rc, Lc, 48), new T.MeshStandardMaterial({ color: 0x475569, metalness: 0.7, roughness: 0.35 }));
      body.rotation.z = -Math.PI / 2; body.position.x = zMin - Lc / 2 - 0.5; // small gap: avoid z-fighting with the stock end face
      chuck.add(body);
      const grip = Math.min(12, Math.max(6, R * 0.5));
      const jawH = Math.max(6, (Rc - R) * 0.7);
      for (let k = 0; k < 3; k++) {
        const jaw = new T.Mesh(new T.BoxGeometry(grip, jawH, Math.max(5, R * 0.45)), new T.MeshStandardMaterial({ color: 0x64748b, metalness: 0.75, roughness: 0.3 }));
        const a = k * Math.PI * 2 / 3;
        jaw.position.set(zMin + grip / 2, -Math.sin(a) * (R + jawH / 2), Math.cos(a) * (R + jawH / 2));
        jaw.rotation.x = a;
        chuck.add(jaw);
      }
      chuck.traverse((o) => { if (o.isMesh) o.userData.capColor = 0x1e293b; });
      this.chuck = chuck;
      this.stockGroup.add(chuck);
      this.latheGroup = new T.Group();
      this.stockGroup.add(this.latheGroup);
      this.latheVersion = -1;
      this.updateLatheMesh(true);
    }

    updateLatheMesh(force) {
      if (!this.ok || !this.latheGroup) return;
      const sim = this.app.latheSim;
      if (!force && sim && sim.version === this.latheVersion) return;
      this.latheVersion = sim ? sim.version : -2;
      this.clearGroup(this.latheGroup);
      let outer, inner;
      if (sim) ({ outer, inner } = sim.outline());
      else {
        const box = this.app.getStockBox(), ls = this.app.getLatheStock();
        outer = [[box.min[0], box.max[1]], [box.max[0], box.max[1]]];
        inner = [[box.min[0], (ls.bore || 0) / 2], [box.max[0], (ls.bore || 0) / 2]];
      }
      // closed section loop (z, r): along outer then back along inner
      const loop = outer.concat(inner.slice().reverse());
      const pts = [];
      for (const p of loop) {
        const q = new T.Vector2(Math.max(0, p[1]), p[0]);
        const last = pts[pts.length - 1];
        if (!last || Math.abs(last.x - q.x) > 1e-5 || Math.abs(last.y - q.y) > 1e-5) pts.push(q);
      }
      if (pts.length < 3) return;
      pts.push(pts[0].clone());
      const geo = new T.LatheGeometry(pts, 96);
      const mesh = new T.Mesh(geo, this.latheMaterial());
      mesh.rotation.z = -Math.PI / 2;
      this.latheGroup.add(mesh);
      this.applySection();
      this.needsDraw = true;
    }

    buildLatheTool(tt) {
      const box = this.app.getStockBox();
      const k = Math.max(2.5, Math.min(8, (box.max[1] - box.min[1]) * 0.08));
      const insertMat = new T.MeshStandardMaterial({ color: 0xfacc15, metalness: 0.4, roughness: 0.4 });
      const holderMat = new T.MeshStandardMaterial({ color: 0x334155, metalness: 0.6, roughness: 0.4 });
      const ext = (ptsUV, depth, mat) => {
        const sh = new T.Shape(ptsUV.map((p) => new T.Vector2(p[0], p[1])));
        const g = new T.ExtrudeGeometry(sh, { depth, bevelEnabled: false });
        g.translate(0, 0, -depth / 2);
        const m = new T.Mesh(g, mat);
        m.rotation.x = Math.PI / 2; // shape (u,v) -> world (x,z)
        return m;
      };
      const type = tt.type;
      if (type === 'drill') {
        const r = (tt.size || this.app.settings.latheDrill) / 2;
        const L = Math.max(60, r * 8);
        const tip = new T.Mesh(new T.ConeGeometry(r, r * 0.6, 24), new T.MeshStandardMaterial({ color: 0xd1d5db, metalness: 0.85, roughness: 0.25 }));
        tip.rotation.z = Math.PI / 2; tip.position.x = r * 0.3;
        const body = new T.Mesh(new T.CylinderGeometry(r, r, L, 24), new T.MeshStandardMaterial({ color: 0xcbd5e1, metalness: 0.85, roughness: 0.25 }));
        body.rotation.z = Math.PI / 2; body.position.x = r * 0.6 + L / 2;
        this.tool.add(tip, body);
      } else if (type === 'bore') {
        const bar = new T.Mesh(new T.CylinderGeometry(k * 0.6, k * 0.6, k * 14, 20), holderMat);
        bar.rotation.z = Math.PI / 2; bar.position.set(k * 7.5, 0, -k * 0.7);
        this.tool.add(bar, ext([[0, 0], [k * 0.8, -k * 0.5], [k * 1.4, -k * 0.5], [k * 1.4, k * 0.1]], k * 0.5, insertMat));
      } else if (type === 'groove' || type === 'part') {
        const w = Math.max(0.5, tt.size || 3);
        this.tool.add(ext([[0, 0], [w, 0], [w, k * 1.5], [0, k * 1.5]], w * 0.9, insertMat));
        const blade = new T.Mesh(new T.BoxGeometry(w * 0.9, w * 0.8, k * 6), holderMat);
        blade.position.set(w / 2, 0, k * 1.5 + k * 3);
        this.tool.add(blade);
      } else if (type === 'thread') {
        this.tool.add(ext([[0, 0], [k * 0.5, k * 0.87], [-k * 0.5, k * 0.87]], k * 0.4, insertMat));
        const sh = new T.Mesh(new T.BoxGeometry(k * 1.2, k * 1.2, k * 6), holderMat);
        sh.position.set(0, 0, k * 0.87 + k * 3);
        this.tool.add(sh);
      } else {
        this.tool.add(ext([[0, 0], [k * 0.35, k], [k * 1.4, k * 1.2], [k * 1.0, k * 0.2]], k * 0.45, insertMat));
        const sh = new T.Mesh(new T.BoxGeometry(k * 1.6, k * 1.6, k * 8), holderMat);
        sh.position.set(k * 1.6, 0, k * 1.1 + k * 4);
        this.tool.add(sh);
      }
      this.beam = this.glow = null;
      this.needsDraw = true;
    }

    setPartOnly(v) {
      if (!this.ok) return;
      this.partOnly = v;
      this.pathGroup.visible = this.showPath && !v;
      this.curLine.visible = this.curLine.visible && !v;
      this.tool.visible = !v;
      this.needsDraw = true;
    }

    // Section (cutting) planes from app.section; caps are drawn with back faces
    applySection() {
      if (!this.ok) return;
      const sec = this.app.section;
      const act = [];
      if (sec && sec.on) {
        for (const ax of ['x', 'y', 'z']) {
          const a = sec[ax];
          if (!a.on) continue;
          const n = new T.Vector3(ax === 'x' ? 1 : 0, ax === 'y' ? 1 : 0, ax === 'z' ? 1 : 0);
          // not flipped: keep the side with coordinate <= value
          if (a.flip) this.planes[ax].set(n, -a.v); else this.planes[ax].set(n.negate(), a.v);
          act.push(this.planes[ax]);
        }
      }
      const changed = act.length !== this.activePlanes.length || act.some((p, i) => p !== this.activePlanes[i]) || this._corner !== !!(sec && sec.corner);
      if (changed) this.activePlanes = act;
      this._corner = !!(sec && sec.corner);
      const planes = act.length ? this.activePlanes : null;
      const setMat = (m, use) => {
        const want = use ? planes : null;
        if (m.clippingPlanes !== want || m.clipIntersection !== this._corner) {
          m.clippingPlanes = want; m.clipIntersection = this._corner; m.needsUpdate = true;
        }
      };
      const meshes = [];
      this.stockGroup.traverse((o) => { if ((o.isMesh || o.isLineSegments) && !o.userData.isCap) meshes.push(o); });
      for (const o of meshes) {
        setMat(o.material, true);
        if (o.isMesh && !o.userData.noCap) {
          let cap = o.userData.cap;
          if (!cap) {
            cap = new T.Mesh(o.geometry, new T.MeshBasicMaterial({ color: o.userData.capColor || 0xf59e0b, side: T.BackSide }));
            cap.userData.isCap = true;
            o.userData.cap = cap;
            o.add(cap);
          }
          cap.visible = !!planes;
          setMat(cap.material, true);
        }
      }
      const usePath = !!(sec && sec.path);
      if (this.ghost) { setMat(this.ghost.material, usePath); setMat(this.done.material, usePath); }
      setMat(this.curLine.material, usePath);
      this.updateSectionHelpers();
      this.needsDraw = true;
    }

    updateSectionHelpers() {
      this.clearGroup(this.sectionHelpers);
      const sec = this.app.section;
      if (!sec || !sec.on) return;
      const b = this.app.getStockBox();
      const pad = 0.08 * Math.max(b.max[0] - b.min[0], b.max[1] - b.min[1], b.max[2] - b.min[2]);
      const lo = b.min.map((v) => v - pad), hi = b.max.map((v) => v + pad);
      const colors = { x: 0xef4444, y: 0x22c55e, z: 0x3b82f6 };
      for (const ax of ['x', 'y', 'z']) {
        const a = sec[ax];
        if (!a.on) continue;
        let pts;
        if (ax === 'x') pts = [[a.v, lo[1], lo[2]], [a.v, hi[1], lo[2]], [a.v, hi[1], hi[2]], [a.v, lo[1], hi[2]]];
        else if (ax === 'y') pts = [[lo[0], a.v, lo[2]], [hi[0], a.v, lo[2]], [hi[0], a.v, hi[2]], [lo[0], a.v, hi[2]]];
        else pts = [[lo[0], lo[1], a.v], [hi[0], lo[1], a.v], [hi[0], hi[1], a.v], [lo[0], hi[1], a.v]];
        const g = new T.BufferGeometry();
        g.setAttribute('position', new T.Float32BufferAttribute(pts.flat(), 3));
        this.sectionHelpers.add(new T.LineLoop(g, new T.LineBasicMaterial({ color: colors[ax], transparent: true, opacity: 0.8 })));
        const fill = new T.Mesh(new T.BufferGeometry().setFromPoints(pts.map((p) => new T.Vector3(p[0], p[1], p[2]))).setIndex([0, 1, 2, 0, 2, 3]),
          new T.MeshBasicMaterial({ color: colors[ax], transparent: true, opacity: 0.06, side: T.DoubleSide, depthWrite: false }));
        this.sectionHelpers.add(fill);
      }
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
