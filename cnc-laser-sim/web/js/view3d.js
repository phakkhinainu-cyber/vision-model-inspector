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
      const down = (id, x, y, btn, shift) => {
        this.pointers.set(id, { x, y, btn, shift });
        this.pinch = null;
        if (this.onUserMove) this.onUserMove();
      };
      const up = (id) => { this.pointers.delete(id); this.pinch = null; };
      if (window.PointerEvent) {
        el.addEventListener('pointerdown', (e) => {
          try { el.setPointerCapture(e.pointerId); } catch (err) { /* some WebViews refuse capture */ }
          down(e.pointerId, e.clientX, e.clientY, e.button, e.shiftKey);
        });
        el.addEventListener('pointermove', (e) => this.moveTo(e.pointerId, e.clientX, e.clientY));
        el.addEventListener('pointerup', (e) => up(e.pointerId));
        el.addEventListener('pointercancel', (e) => up(e.pointerId));
        el.addEventListener('lostpointercapture', (e) => up(e.pointerId));
      } else {
        // older Android WebViews without pointer events
        const opt = { passive: false };
        el.addEventListener('touchstart', (e) => { e.preventDefault(); for (const t of e.changedTouches) down('t' + t.identifier, t.clientX, t.clientY, 0, false); }, opt);
        el.addEventListener('touchmove', (e) => { e.preventDefault(); for (const t of e.changedTouches) this.moveTo('t' + t.identifier, t.clientX, t.clientY); }, opt);
        const tend = (e) => { for (const t of e.changedTouches) up('t' + t.identifier); };
        el.addEventListener('touchend', tend); el.addEventListener('touchcancel', tend);
        el.addEventListener('mousedown', (e) => down('m', e.clientX, e.clientY, e.button, e.shiftKey));
        window.addEventListener('mousemove', (e) => this.moveTo('m', e.clientX, e.clientY));
        window.addEventListener('mouseup', () => up('m'));
      }
    }
    moveTo(id, cx, cy) {
      {
        const p = this.pointers.get(id);
        if (!p) return;
        const dx = cx - p.x, dy = cy - p.y;
        p.x = cx; p.y = cy;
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
      }
    }
    zoom(k) { this.dist *= k; this.update(); }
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

  /* ---- geometry helpers for machine parts (chuck, tool holders) ---- */
  // transformed, non-indexed copies of several geometries merged into one (position + normal)
  // With a colour per part ([geometry, matrix, 0xRRGGBB]) the result carries vertex colours, so
  // differently coloured parts can share one material and one draw call.
  function mergeGeo(parts) {
    let n = 0;
    const gs = parts.map(([g, m]) => {
      const q = g.index ? g.toNonIndexed() : g.clone();
      if (m) q.applyMatrix4(m);
      g.dispose(); n += q.attributes.position.count; return q;
    });
    const colored = parts.some((p) => p[2] !== undefined);
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = colored ? new Float32Array(n * 3) : null;
    let o = 0;
    gs.forEach((q, i) => {
      const c = q.attributes.position.count;
      pos.set(q.attributes.position.array, o * 3); nor.set(q.attributes.normal.array, o * 3);
      if (col) { const cc = new T.Color(parts[i][2] === undefined ? 0xffffff : parts[i][2]); for (let v = o; v < o + c; v++) { col[v * 3] = cc.r; col[v * 3 + 1] = cc.g; col[v * 3 + 2] = cc.b; } }
      o += c; q.dispose();
    });
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.BufferAttribute(pos, 3));
    g.setAttribute('normal', new T.BufferAttribute(nor, 3));
    if (col) g.setAttribute('color', new T.BufferAttribute(col, 3));
    return g;
  }
  // surface of revolution about the X axis from an open polyline of [x, r] points; each segment gets
  // its own normal, so edges stay crisp. Walk the profile with the solid on the right-hand side
  // (e.g. outer surface from back to front) and normals point out of the solid.
  function revolveX(prof, N) {
    const pos = [], nor = [], idx = [];
    for (let k = 0; k < prof.length - 1; k++) {
      const p = prof[k], q = prof[k + 1];
      const dx = q[0] - p[0], dr = q[1] - p[1], len = Math.hypot(dx, dr);
      if (len < 1e-6) continue;
      const nx = -dr / len, nr = dx / len, base = pos.length / 3;
      for (let j = 0; j <= N; j++) {
        const a = (j / N) * Math.PI * 2, sn = Math.sin(a), cs = Math.cos(a);
        pos.push(p[0], -p[1] * sn, p[1] * cs, q[0], -q[1] * sn, q[1] * cs);
        nor.push(nx, -nr * sn, nr * cs, nx, -nr * sn, nr * cs);
      }
      for (let j = 0; j < N; j++) { const a = base + 2 * j; idx.push(a, a + 2, a + 1, a + 3, a + 1, a + 2); }
    }
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new T.Float32BufferAttribute(nor, 3));
    g.setIndex(idx);
    return g;
  }
  // smooth shading across faces that meet at less than creaseDeg, crisp edges elsewhere
  function smoothNormals(g, creaseDeg) {
    if (g.index) g = g.toNonIndexed();
    const pos = g.attributes.position.array, nf = pos.length / 9;
    const fn = new Float32Array(nf * 3);
    for (let f = 0; f < nf; f++) {
      const o = f * 9;
      const ax = pos[o + 3] - pos[o], ay = pos[o + 4] - pos[o + 1], az = pos[o + 5] - pos[o + 2];
      const bx = pos[o + 6] - pos[o], by = pos[o + 7] - pos[o + 1], bz = pos[o + 8] - pos[o + 2];
      let x = ay * bz - az * by, y = az * bx - ax * bz, z = ax * by - ay * bx;
      const l = Math.hypot(x, y, z) || 1; fn[f * 3] = x / l; fn[f * 3 + 1] = y / l; fn[f * 3 + 2] = z / l;
    }
    const groups = new Map();
    for (let v = 0; v < nf * 3; v++) {
      const k = Math.round(pos[v * 3] * 500) + ',' + Math.round(pos[v * 3 + 1] * 500) + ',' + Math.round(pos[v * 3 + 2] * 500);
      const l = groups.get(k); if (l) l.push(v); else groups.set(k, [v]);
    }
    const c = Math.cos(creaseDeg * Math.PI / 180), out = new Float32Array(nf * 9);
    for (const l of groups.values()) {
      for (const v of l) {
        const f = (v / 3) | 0;
        let sx = 0, sy = 0, sz = 0;
        for (const u of l) {
          const h = (u / 3) | 0;
          if (fn[f * 3] * fn[h * 3] + fn[f * 3 + 1] * fn[h * 3 + 1] + fn[f * 3 + 2] * fn[h * 3 + 2] >= c) { sx += fn[h * 3]; sy += fn[h * 3 + 1]; sz += fn[h * 3 + 2]; }
        }
        const sl = Math.hypot(sx, sy, sz) || 1;
        out[v * 3] = sx / sl; out[v * 3 + 1] = sy / sl; out[v * 3 + 2] = sz / sl;
      }
    }
    g.setAttribute('normal', new T.BufferAttribute(out, 3));
    return g;
  }
  // helical-fluted cutting body along +z with a conical point of height tipH at z = 0
  function flutedBody(r, len, tipH, flutes) {
    const twist = Math.tan(30 * Math.PI / 180) / r;
    const na = 48, nz = Math.max(24, Math.min(160, Math.round(len / Math.max(0.3, r * 0.15))));
    const pos = [], idx = [];
    for (let k = 0; k <= nz; k++) {
      const z = len * k / nz, re = z < tipH ? r * z / tipH : r;
      for (let a = 0; a <= na; a++) {
        const th = (a / na) * Math.PI * 2;
        let u = (th * flutes + z * twist * flutes) / (Math.PI * 2);
        u -= Math.floor(u);
        const rad = re * (1 - 0.34 * Math.pow(0.5 - 0.5 * Math.cos(u * Math.PI * 2), 2.2));
        pos.push(rad * Math.cos(th), rad * Math.sin(th), z);
      }
    }
    for (let k = 0; k < nz; k++) for (let a = 0; a < na; a++) {
      const p = k * (na + 1) + a, q = p + 1, p2 = p + na + 1, q2 = p2 + 1;
      idx.push(p, q, p2, q, q2, p2);
    }
    const g = new T.BufferGeometry();
    g.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }
  const M4 = () => new T.Matrix4();
  const mT = (x, y, z) => M4().makeTranslation(x, y, z);
  const mRx = (a) => M4().makeRotationX(a);
  const AX_X = M4().makeRotationZ(-Math.PI / 2); // cylinder axis Y -> X
  const AX_Z = M4().makeRotationX(Math.PI / 2);  // cylinder axis Y -> Z

  class View3D {
    constructor(container, app) {
      this.container = container;
      this.app = app;
      this.ok = false;
      const q = app.settings.quality || 'auto';
      this.maxDpr = Math.min(window.devicePixelRatio || 1, 2);
      try {
        // MSAA is costly on tablets; at high pixel density it is hardly visible
        this.renderer = new T.WebGLRenderer({ antialias: q === 'high' || (q === 'auto' && this.maxDpr < 1.5), powerPreference: 'high-performance' });
      } catch (e) {
        // keep the container's own controls; just add a message
        const msg = document.createElement('div');
        msg.className = 'nogl';
        msg.textContent = 'อุปกรณ์หรือเบราว์เซอร์นี้เปิดภาพ 3D (WebGL) ไม่ได้ – ใช้มุมมอง 2D แทน (ถ้าเป็น iPad ให้ปิด Lockdown Mode หรือปิดแท็บอื่นแล้วโหลดใหม่)';
        container.appendChild(msg);
        container.classList.add('nogl-box');
        return;
      }
      this.ok = true;
      this.applyQuality();
      this.renderer.setPixelRatio(this.idleDpr);
      this.curDpr = this.idleDpr;
      container.appendChild(this.renderer.domElement);
      this.scene = new T.Scene();
      this.camera = new T.PerspectiveCamera(45, 1, 0.1, 10000);
      this.camera.up.set(0, 0, 1);
      this.orbit = new Orbit(this.camera, this.renderer.domElement, () => { this.needsDraw = true; this.markActive(); if (this.app.requestRedraw) this.app.requestRedraw(); });

      try {
        // soft studio-like environment so metal parts reflect light
        const ec = document.createElement('canvas'); ec.width = 256; ec.height = 128;
        const g = ec.getContext('2d');
        const grd = g.createLinearGradient(0, 0, 0, 128);
        grd.addColorStop(0, '#ffffff'); grd.addColorStop(0.42, '#b9c3d1'); grd.addColorStop(0.5, '#6b7685'); grd.addColorStop(1, '#262c35');
        g.fillStyle = grd; g.fillRect(0, 0, 256, 128);
        g.fillStyle = 'rgba(255,255,255,0.95)'; g.fillRect(30, 14, 60, 24); g.fillRect(150, 20, 46, 18); g.fillRect(205, 30, 30, 12);
        const etex = new T.CanvasTexture(ec);
        etex.mapping = T.EquirectangularReflectionMapping;
        etex.colorSpace = T.SRGBColorSpace;
        const pm = new T.PMREMGenerator(this.renderer);
        this.scene.environment = pm.fromEquirectangular(etex).texture;
        etex.dispose(); pm.dispose();
      } catch (e) { /* fall back to plain lights */ }
      this.renderer.toneMapping = T.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.0;
      this.scene.add(new T.HemisphereLight(0xffffff, 0x334155, 0.55));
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
      this.frames = 0;
      this.renderer.domElement.style.width = w + 'px';
      this.renderer.domElement.style.height = h + 'px';
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      this.needsDraw = true;
    }

    clearGroup(g) {
      this.matGen = (this.matGen || 0) + 1;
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
      const lathe = this.app.settings.mode === 'lathe';
      const cd = lathe ? LatheGCode.chuckDims(box.max[1]) : null;
      if (lathe) { box.min[0] -= cd.Lc + cd.Lb; box.min[1] = -cd.Rc; box.max[1] = cd.Rc; } // floor under the chuck too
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
      const gz = lathe ? -cd.Rc - 4 : Math.min(box.min[2], 0) - 0.01;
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
      this.clearChips(); this.latheGroup = null; this.chuck = null; this.jawSlides = null; this.jawAnim = null; this.laserAll = null; this.laserSepGroups = null; this.laserSepKey = null; this.anim = null; this.animating = false;
      this.cncSepKey = null; this.cncPiece = null; this.cncSlug = null;
      const s = this.app.settings;
      const box = this.app.getStockBox();
      const w = box.max[0] - box.min[0], h = box.max[1] - box.min[1], d = Math.max(0.1, box.max[2] - box.min[2]);
      if (s.mode === 'lathe') { this.buildLathe(); return; }
      if (s.mode === 'cnc' && this.app.heightmap && s.simulate) {
        this.buildHeightmapMesh();
        return;
      }
      if (s.mode === 'laser' && this.app.laserSim && s.simulate) { this.buildLaserSheet(); return; }
      if (!s.showStock) return;
      const laser = s.mode === 'laser';
      const pm = this.app.getMaterial();
      const geo = new T.BoxGeometry(w, h, d);
      const mat = this.surfaceMaterial({
        color: new T.Color(pm.color), metalness: pm.metal, roughness: pm.rough,
        transparent: true, opacity: laser ? 0.9 : 0.4, depthWrite: !(!laser), side: T.FrontSide
      }, pm);
      const mesh = new T.Mesh(geo, mat);
      mesh.position.set(box.min[0] + w / 2, box.min[1] + h / 2, box.min[2] + d / 2);
      this.stockGroup.add(mesh);
      const edges = new T.LineSegments(new T.EdgesGeometry(geo), new T.LineBasicMaterial({ color: new T.Color(pm.color).multiplyScalar(0.6), transparent: true, opacity: 0.8 }));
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
      this.hmIndexAll = geo.index;
      this.hmTopCount = (nx - 1) * (ny - 1) * 6;
      geo.setAttribute('normal', new T.BufferAttribute(new Float32Array(nv * 3), 3));
      this.hmFirst = true;
      const pmat = this.app.getMaterial();
      const mat = this.surfaceMaterial({ vertexColors: true, roughness: pmat.rough, metalness: pmat.metal, side: T.FrontSide,
        transparent: pmat.opacity < 1, opacity: pmat.opacity }, pmat);
      this.hmMesh = new T.Mesh(geo, mat);
      this.stockGroup.add(this.hmMesh);
      this.hmVersion = -1;
      this.updateHeightmapMesh();
      this.applySection();
    }

    updateHeightmapMesh() {
      if (!this.ok) return;
      const hm = this.app.heightmap;
      if (!this.hmMesh || !hm) return;
      const pmKey = this.app.getMaterial().color;
      if (this.hmMatKey !== pmKey) { this.hmMatKey = pmKey; hm.dirty.d3 = 'all'; }
      const d = hm.takeDirty('d3');
      if (!d && !this.hmFirst) return; // a freshly built mesh is always filled in completely
      const geo = this.hmMesh.geometry;
      const pa = geo.attributes.position, ca = geo.attributes.color, na = geo.attributes.normal;
      const pos = pa.array, col = ca.array, nor = na.array;
      const nx = hm.nx, ny = hm.ny, n = nx * ny, H = hm.h;
      const full = d === 'all' || this.hmFirst;
      // changed cells + 2 (display smoothing and normals reach two cells out)
      const i0 = full ? 0 : Math.max(0, d[0] - 2), j0 = full ? 0 : Math.max(0, d[1] - 2);
      const i1 = full ? nx - 1 : Math.min(nx - 1, d[2] + 2), j1 = full ? ny - 1 : Math.min(ny - 1, d[3] + 2);
      if (i1 < i0 || j1 < j0) return;
      const range = Math.max(0.001, hm.top - hm.bottom);
      const pm = this.app.getMaterial();
      const lin = (c) => c.map((v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4)));
      const B = lin(pm.rgb), C = lin(pm.cutRgb);
      if (!this.hmGrain || this.hmGrain.length !== n || this.hmGrainKey !== pm.key + pm.grain) {
        this.hmGrain = new Float32Array(n);
        this.hmGrainKey = pm.key + pm.grain;
        if (pm.grain) for (let i = 0; i < n; i++) this.hmGrain[i] = Materials.grain(pos[i * 3], pos[i * 3 + 1]) * pm.grain;
      }
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const c = j * nx + i;
          const z = H[c];
          let zd = z;
          // light smoothing of the displayed surface hides grid stair-steps on curved walls
          if (i > 0 && j > 0 && i < nx - 1 && j < ny - 1) {
            zd = (4 * z + 2 * (H[c - 1] + H[c + 1] + H[c - nx] + H[c + nx]) + H[c - nx - 1] + H[c - nx + 1] + H[c + nx - 1] + H[c + nx + 1]) / 16;
          }
          pos[c * 3 + 2] = zd;
          const t = (hm.top - z) / range;
          const g = 1 + this.hmGrain[c];
          if (t < 0.0005) { col[c * 3] = B[0] * g; col[c * 3 + 1] = B[1] * g; col[c * 3 + 2] = B[2] * g; continue; }
          const shade = (1 - 0.3 * t) * (1 + this.hmGrain[c] * 0.5);
          col[c * 3] = C[0] * shade; col[c * 3 + 1] = C[1] * shade; col[c * 3 + 2] = C[2] * shade;
          if (z <= hm.bottom + 1e-4) { col[c * 3] *= 0.25; col[c * 3 + 1] *= 0.25; col[c * 3 + 2] *= 0.25; }
        }
      }
      const wb = n;
      let wallsChanged = false;
      for (let w = 0; w < this.wallMap.length; w++) {
        const cell = this.wallMap[w];
        const ci = cell % nx, cj = (cell - ci) / nx;
        if (!full && (ci < i0 || ci > i1 || cj < j0 || cj > j1)) continue;
        const vt = wb + w * 2;
        pos[vt * 3 + 2] = H[cell];
        if (full) {
          col[vt * 3] = B[0] * 0.92; col[vt * 3 + 1] = B[1] * 0.92; col[vt * 3 + 2] = B[2] * 0.92;
          col[vt * 3 + 3] = B[0] * 0.8; col[vt * 3 + 4] = B[1] * 0.8; col[vt * 3 + 5] = B[2] * 0.8;
        }
        wallsChanged = true;
      }
      if (full) { geo.computeVertexNormals(); this.hmFirst = false; }
      // surface normals straight from the height field (cheap, only the changed area)
      const sx = (hm.box.max[0] - hm.box.min[0]) / (nx - 1), sy = (hm.box.max[1] - hm.box.min[1]) / (ny - 1);
      for (let j = j0; j <= j1; j++) {
        const ja = Math.max(0, j - 1), jb = Math.min(ny - 1, j + 1);
        for (let i = i0; i <= i1; i++) {
          const ia = Math.max(0, i - 1), ib = Math.min(nx - 1, i + 1);
          const dzdx = (pos[(j * nx + ib) * 3 + 2] - pos[(j * nx + ia) * 3 + 2]) / ((ib - ia) * sx);
          const dzdy = (pos[(jb * nx + i) * 3 + 2] - pos[(ja * nx + i) * 3 + 2]) / ((jb - ja) * sy);
          const l = Math.sqrt(dzdx * dzdx + dzdy * dzdy + 1);
          const c = (j * nx + i) * 3;
          nor[c] = -dzdx / l; nor[c + 1] = -dzdy / l; nor[c + 2] = 1 / l;
        }
      }
      // upload only the rows that changed
      if (!full) {
        const start = j0 * nx * 3, count = (j1 - j0 + 1) * nx * 3;
        pa.addUpdateRange(start, count); ca.addUpdateRange(start, count); na.addUpdateRange(start, count);
        if (wallsChanged) { pa.addUpdateRange(wb * 3, this.wallMap.length * 6); }
      }
      pa.needsUpdate = true; ca.needsUpdate = true; na.needsUpdate = true;
      if (full) geo.computeBoundingSphere();
      this.needsDraw = true;
    }

    buildTool(latheTool) {
      if (!this.ok) return;
      this.clearGroup(this.tool);
      this.cutter = null;
      const s = this.app.settings;
      if (s.mode === 'lathe') { this.buildLatheTool(latheTool || { type: 'turn' }); return; }
      if (s.mode === 'laser') {
        // Diode laser module. Local z = 0 is where the beam meets the work surface;
        // the lens sits `gap` mm above it (it never goes into the material).
        const gap = 12 + (s.sheetT || 3);
        this.laserGap = gap;
        const dark = new T.MeshStandardMaterial({ color: 0x1f2937, metalness: 0.6, roughness: 0.45 });
        const alu = new T.MeshStandardMaterial({ color: 0x9ca3af, metalness: 0.85, roughness: 0.3 });
        const lens = new T.Mesh(new T.CylinderGeometry(3.2, 3.6, 6, 24), alu);
        lens.rotation.x = Math.PI / 2; lens.position.z = gap + 3;
        const body = new T.Mesh(new T.BoxGeometry(20, 20, 26), dark);
        body.position.z = gap + 6 + 13;
        const fins = new T.Group();
        for (let k = -2; k <= 2; k++) {
          const f = new T.Mesh(new T.BoxGeometry(1, 23, 24), alu);
          f.position.set(k * 4, 0, gap + 6 + 13);
          fins.add(f);
        }
        const fan = new T.Mesh(new T.BoxGeometry(22, 22, 6), new T.MeshStandardMaterial({ color: 0x111827, metalness: 0.3, roughness: 0.6 }));
        fan.position.z = gap + 6 + 26 + 3;
        // beam: unit length, stretched every frame from the lens down to the surface
        this.beam = new T.Mesh(new T.CylinderGeometry(0.12, 0.45, 1, 10, 1, true),
          new T.MeshBasicMaterial({ color: 0x8b7bff, transparent: true, opacity: 0.85, depthWrite: false, blending: T.AdditiveBlending }));
        this.beam.rotation.x = Math.PI / 2;
        // burn spot: flat glowing disc lying on the surface (not a ball sunk into the sheet)
        this.glow = new T.Group();
        const halo = new T.Mesh(new T.CircleGeometry(1, 24), new T.MeshBasicMaterial({ color: 0xff9a3c, transparent: true, opacity: 0.55, depthWrite: false, blending: T.AdditiveBlending }));
        const core = new T.Mesh(new T.CircleGeometry(0.35, 16), new T.MeshBasicMaterial({ color: 0xfff4dc, transparent: true, opacity: 0.95, depthWrite: false }));
        core.position.z = 0.02;
        this.glow.add(halo, core);
        this.tool.add(lens, body, fins, fan, this.beam, this.glow);
      } else {
        this.buildEndMill(s);
        this.beam = this.glow = null;
        this.needsDraw = true;
        return;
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
      const simOn = !!(this.app.heightmap || this.app.latheSim || this.app.laserSim);
      this.ghost = new T.LineSegments(g1, new T.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: simOn ? 0.12 : 0.22, depthWrite: false }));
      this.done = new T.LineSegments(g2, new T.LineBasicMaterial({ vertexColors: true, transparent: simOn, opacity: simOn ? 0.35 : 1, depthWrite: !simOn }));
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
        min[0] -= LatheGCode.chuckDims(box.max[1]).Lc * 0.6; // chuck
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
        } else {
          this.tool.position.set(pos.x, pos.y, pos.z);
          if (this.cutter) {
            const now = performance.now();
            const dt = this.lastSpin ? Math.min(0.1, (now - this.lastSpin) / 1000) : 0;
            this.lastSpin = now;
            if (m.spindle !== 5 && this.app.playing) this.cutter.rotation.z += dt * 9 * (m.spindle === 4 ? 1 : -1);
          }
        }
        if (this.beam) {
          // the head follows X/Y, but stays above the work surface whatever Z the program uses
          const top = this.app.getStockBox().max[2];
          const gz = Math.max(pos.z, top);
          this.tool.position.z = gz;
          const above = gz - top;            // focal point raised above the surface (e.g. Z+ moves)
          const gap = this.laserGap || 15;
          const on = m.laser && pos.f < 1;
          this.beam.visible = on; this.glow.visible = on;
          if (on) {
            this.beam.scale.y = gap + above;
            this.beam.position.z = (gap - above) / 2;
            this.glow.position.z = -above + 0.06;
            this.glow.scale.setScalar(0.6 + m.power * 1.4);
            this.beam.material.opacity = 0.35 + 0.6 * m.power;
          }
        }
        this.emitChips(pos, m);
      } else {
        this.done.geometry.setDrawRange(0, 0);
        this.curLine.visible = false;
      }
      this.updateHeightmapMesh();
      this.updateLaserMesh();
      this.needsDraw = true;
    }

    // Lambert is much cheaper to draw than the physical material; metals keep reflections
    surfaceMaterial(opts, pm) {
      const cheap = this.quality === 'fast' || (this.quality !== 'high' && pm.metal < 0.5);
      if (cheap) {
        const o = Object.assign({}, opts);
        delete o.metalness; delete o.roughness; delete o.flatShading;
        const m = new T.MeshLambertMaterial(o);
        if (opts.flatShading) m.flatShading = true;
        return m;
      }
      return new T.MeshStandardMaterial(opts);
    }

    latheMaterial() {
      const pm = this.app.getMaterial();
      return this.surfaceMaterial({ color: new T.Color(pm.color), metalness: pm.metal, roughness: pm.rough, side: T.FrontSide,
        transparent: pm.opacity < 1, opacity: pm.opacity }, pm);
    }

    // laser sheet: stacked textured layers so cut-outs look like real holes in a solid sheet
    buildLaserSheet() {
      this.laserSepGroups = null;
      this.laserAll = this.makeLaserGroup('all');
      this.stockGroup.add(this.laserAll.group);
      this.applySection();
      this.needsDraw = true;
    }

    // one sheet image as three stacked layers (top, middle, bottom): holes read as holes from any angle
    makeLaserGroup(kind) {
      const sim = this.app.laserSim;
      const pm = this.app.getMaterial();
      const w = sim.nx * sim.cell, h = sim.ny * sim.cell;
      const thick = Math.max(0.1, sim.box.max[2] - sim.box.min[2]);
      const cv = sim.getCanvas(kind);
      const tex = new T.CanvasTexture(cv);
      tex.colorSpace = T.SRGBColorSpace;
      tex.anisotropy = Math.min(4, this.renderer.capabilities.getMaxAnisotropy());
      const clear = pm.opacity < 1;
      const group = new T.Group();
      const tints = clear ? [1, 0.85] : [1, 0.45, 0.78];
      tints.forEach((tint, k) => {
        const f = k / (tints.length - 1);
        const m = new T.MeshLambertMaterial({
          map: tex, color: new T.Color(tint, tint, tint), alphaTest: clear ? 0.02 : 0.5, transparent: clear,
          side: k === 0 ? T.FrontSide : k === tints.length - 1 ? T.BackSide : T.DoubleSide, depthWrite: !clear
        });
        const mesh = new T.Mesh(new T.PlaneGeometry(w, h), m);
        mesh.position.set(sim.box.min[0] + w / 2, sim.box.min[1] + h / 2, sim.box.max[2] - f * thick);
        mesh.userData.noCap = true;
        group.add(mesh);
      });
      if (kind === 'all' || kind === 'sheet') {
        // solid outer edge of the sheet (only the four sides of a box)
        const edge = new T.MeshLambertMaterial({ color: new T.Color(pm.color).multiplyScalar(0.72), transparent: clear, opacity: clear ? pm.opacity : 1 });
        const none = new T.MeshBasicMaterial({ visible: false });
        const walls = new T.Mesh(new T.BoxGeometry(w, h, thick), [edge, edge, edge, edge, none, none]);
        walls.position.set(sim.box.min[0] + w / 2, sim.box.min[1] + h / 2, sim.box.max[2] - thick / 2);
        walls.userData.noCap = true;
        group.add(walls);
      }
      return { group, tex, kind, count: sim.canvasCount(kind) };
    }

    updateLaserMesh() {
      const sim = this.app.laserSim;
      if (!this.ok || !sim || !this.laserAll) return;
      const groups = [this.laserAll].concat(this.laserSepGroups || []);
      for (const g of groups) {
        if (!g.group.visible) continue;
        sim.getCanvas(g.kind);
        const c = sim.canvasCount(g.kind);
        if (c !== g.count) { g.count = c; g.tex.needsUpdate = true; this.needsDraw = true; }
      }
    }

    // mode: null (whole sheet), 'lift' (pieces rise out, hole slugs drop), 'only' (pieces only)
    setLaserSeparated(mode) {
      if (!this.ok || !this.laserAll) return;
      const key = mode ? mode + ':' + this.app.laserSim.version : null;
      if (key === this.laserSepKey) return;
      this.laserSepKey = key;
      if (this.laserSepGroups) { for (const g of this.laserSepGroups) { this.stockGroup.remove(g.group); g.tex.dispose(); } this.laserSepGroups = null; }
      if (!mode) { this.laserAll.group.visible = true; this.needsDraw = true; return; }
      const sim = this.app.laserSim;
      const thick = Math.max(0.1, sim.box.max[2] - sim.box.min[2]);
      const sheet = this.makeLaserGroup('sheet'), piece = this.makeLaserGroup('piece'), slug = this.makeLaserGroup('slug');
      sheet.group.visible = slug.group.visible = mode === 'lift';
      this.laserSepGroups = [sheet, piece, slug];
      for (const g of this.laserSepGroups) this.stockGroup.add(g.group);
      this.laserAll.group.visible = false;
      this.applySection();
      if (mode === 'lift') {
        // pieces rise out of the sheet, slugs from holes fall below it
        this.anim = { start: performance.now(), dur: 900, piece: piece.group, slug: slug.group, up: thick * 1.5 + 4, down: -(thick + 6) };
        this.animating = true;
      }
      this.needsDraw = true;
    }

    // CNC: once the end mill has cut a contour through the full thickness, the freed
    // piece comes out. mode: null (as cut), 'lift' (piece rises, slugs drop), 'only'.
    setCncSeparated(mode) {
      const hm = this.app.heightmap;
      if (!this.ok || !this.hmMesh || !hm) return;
      const key = mode ? mode + ':' + hm.version : null;
      if (key === this.cncSepKey) return;
      this.cncSepKey = key;
      const geo = this.hmMesh.geometry;
      if (this.cncPiece) { this.stockGroup.remove(this.cncPiece); this.stockGroup.remove(this.cncSlug); this.cncPiece = this.cncSlug = null; }
      this.anim = null; this.animating = false;
      this.hmMesh.visible = true;
      geo.setIndex(this.hmIndexAll);
      if (!mode) { this.needsDraw = true; return; }
      const pc = hm.classify();
      if (!pc.count && !pc.slugs) { this.needsDraw = true; return; }
      const nx = hm.nx, ny = hm.ny;
      const kind = new Uint8Array(nx * ny); // 0 frame, 1 piece, 2 slug, 3 cut through
      for (let k = 0; k < kind.length; k++) { const t = hm.kindOf(k); kind[k] = t === 'piece' ? 1 : t === 'slug' ? 2 : t === 'cut' ? 3 : 0; }
      const all = this.hmIndexAll.array;
      const frame = [], piece = [], slug = [];
      for (let j = 0; j < ny - 1; j++) for (let i = 0; i < nx - 1; i++) {
        const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
        const ka = kind[a], kb = kind[b], kc = kind[c], kd = kind[d];
        const q = (j * (nx - 1) + i) * 6;
        let dst;
        if (ka === 1 || kb === 1 || kc === 1 || kd === 1) dst = piece;
        else if (ka === 2 || kb === 2 || kc === 2 || kd === 2) dst = slug;
        else if (ka === 3 && kb === 3 && kc === 3 && kd === 3) continue; // cut through: open air
        else dst = frame;
        for (let k = 0; k < 6; k++) dst.push(all[q + k]);
      }
      for (let k = this.hmTopCount; k < all.length; k++) frame.push(all[k]); // outer walls and bottom
      geo.setIndex(new T.BufferAttribute(new Uint32Array(frame), 1));
      const mk = (list) => {
        const g = new T.BufferGeometry();
        for (const name of ['position', 'color', 'normal']) g.setAttribute(name, geo.attributes[name]);
        g.setIndex(new T.BufferAttribute(new Uint32Array(list), 1));
        g.boundingSphere = geo.boundingSphere;
        const m = this.hmMesh.material.clone();
        m.side = T.DoubleSide;
        const mesh = new T.Mesh(g, m);
        mesh.userData.noCap = true;
        this.stockGroup.add(mesh);
        return mesh;
      };
      this.matGen = (this.matGen || 0) + 1;
      this.cncPiece = mk(piece);
      this.cncSlug = mk(slug);
      const thick = Math.max(0.1, hm.top - hm.bottom);
      if (mode === 'only') { this.hmMesh.visible = false; this.cncSlug.visible = false; }
      else {
        this.anim = { start: performance.now(), dur: 1000, piece: this.cncPiece, slug: this.cncSlug, up: thick * 1.2 + 6, down: -(thick + 8) };
        this.animating = true;
      }
      this.applySection();
      this.needsDraw = true;
    }

    // 'ลดแสงสะท้อน' (on by default): metals become satin instead of mirror-like, so bright
    // reflections and stripes do not tire the eyes. Applies to every mode.
    tameMaterials() {
      const soft = this.app.settings.softReflect !== false;
      this.scene.traverse((o) => {
        const ms = o.material ? (Array.isArray(o.material) ? o.material : [o.material]) : [];
        for (const m of ms) {
          if (!m.isMeshStandardMaterial) continue;
          if (!m.userData.orig) m.userData.orig = { r: m.roughness, mt: m.metalness, e: m.envMapIntensity };
          const g = m.userData.orig;
          if (soft) { m.roughness = Math.max(g.r, 0.6); m.metalness = Math.min(g.mt, 0.3); m.envMapIntensity = 0.75; }
          else { m.roughness = g.r; m.metalness = g.mt; m.envMapIntensity = g.e; }
        }
      });
    }

    /* ---- chips and sparks ----
     * Chips (small curled ribbons, one instanced mesh) leave the cutting edge while material is
     * actually being removed, fly off, fall and settle on the floor or the stock for a while.
     * The laser throws short-lived sparks (points) instead. Fixed-size pools, no allocation per
     * frame; nothing is drawn or updated when the effect is off or idle. */
    makeFx() {
      const N = 240, SN = 260;
      const geo = new T.TorusGeometry(1, 0.28, 4, 9, Math.PI * 1.6); // curled milling chip, unit size
      // turning chip: a short helical spiral, unit size
      const helix = new T.Curve();
      helix.getPoint = (t, target) => (target || new T.Vector3()).set(Math.cos(t * Math.PI * 3.4), Math.sin(t * Math.PI * 3.4), (t - 0.5) * 2.2);
      const geoTurn = new T.TubeGeometry(helix, 18, 0.3, 3, false);
      const mat = new T.MeshStandardMaterial({ color: 0xffffff, metalness: 0.6, roughness: 0.4, side: T.DoubleSide });
      const mesh = new T.InstancedMesh(geo, mat, N);
      mesh.instanceMatrix.setUsage(T.DynamicDrawUsage);
      mesh.setColorAt(0, new T.Color(1, 1, 1));
      mesh.count = 0; mesh.frustumCulled = false;
      const sg = new T.BufferGeometry();
      sg.setAttribute('position', new T.BufferAttribute(new Float32Array(SN * 3), 3).setUsage(T.DynamicDrawUsage));
      sg.setAttribute('color', new T.BufferAttribute(new Float32Array(SN * 3), 3).setUsage(T.DynamicDrawUsage));
      sg.setDrawRange(0, 0);
      const sparks = new T.Points(sg, new T.PointsMaterial({ size: 1.2, vertexColors: true, transparent: true, depthWrite: false, blending: T.AdditiveBlending }));
      sparks.frustumCulled = false;
      this.scene.add(mesh, sparks);
      this.fx = {
        mesh, sparks, N, SN, n: 0, sn: 0, geoMill: geo, geoTurn,
        p: new Float32Array(N * 3), v: new Float32Array(N * 3), r: new Float32Array(N * 3), w: new Float32Array(N * 3),
        size: new Float32Array(N), life: new Float32Array(N), rest: new Uint8Array(N), floor: new Float32Array(N), dirty: new Uint8Array(N),
        col: new Float32Array(N * 3),
        sv: new Float32Array(SN * 3), slife: new Float32Array(SN), smax: new Float32Array(SN),
        acc: 0, sacc: 0, lastT: 0, lastStep: 0, lastVer: -1,
        m4: new T.Matrix4(), q: new T.Quaternion(), e: new T.Euler(), v3: new T.Vector3(), s3: new T.Vector3(), c: new T.Color()
      };
    }
    clearChips() {
      const f = this.fx;
      if (!f) return;
      f.n = 0; f.sn = 0; f.mesh.count = 0; f.sparks.geometry.setDrawRange(0, 0);
      this.needsDraw = true;
    }
    emitChips(pos, m) {
      const app = this.app, s = app.settings;
      if (s.chipFx === false || !app.playing || this.partOnly || !m || m.rapid || m.spindle === 5) { if (this.fx) this.fx.lastT = 0; return; }
      if (!this.fx) this.makeFx();
      const f = this.fx, now = performance.now();
      const dt = f.lastT ? Math.min(0.1, (now - f.lastT) / 1000) : 0;
      f.lastT = now;
      if (!dt) return;
      const mode = s.mode, mat = app.getMaterial(), rnd = Math.random;
      const box = app.getStockBox();
      if (mode === 'laser') {
        if (!m.laser || !(m.power > 0) || pos.f >= 1) return;
        const metal = mat.metal > 0.5;
        f.sacc += dt * (metal ? 220 : 80) * Math.min(1, 0.3 + m.power);
        const pa = f.sparks.geometry.attributes.position.array;
        while (f.sacc >= 1) {
          f.sacc -= 1;
          if (f.sn >= f.SN) { f.sacc = 0; break; }
          const i = f.sn++, a = rnd() * Math.PI * 2, down = rnd() < 0.7;
          const sp = down ? 40 + rnd() * 120 : 30 + rnd() * 80;
          pa[i * 3] = pos.x; pa[i * 3 + 1] = pos.y; pa[i * 3 + 2] = down ? box.min[2] : box.max[2];
          f.sv[i * 3] = Math.cos(a) * sp * 0.6; f.sv[i * 3 + 1] = Math.sin(a) * sp * 0.6; f.sv[i * 3 + 2] = down ? -sp : sp * 0.7;
          f.smax[i] = f.slife[i] = 0.15 + rnd() * 0.3;
        }
        return;
      }
      // only while the cut really removes material (the simulation changed since the last frame)
      const sim = mode === 'lathe' ? app.latheSim : app.heightmap;
      if (!sim) return;
      const cutting = sim.version !== f.lastVer;
      f.lastVer = sim.version;
      if (!cutting) return;
      const want = mode === 'lathe' ? f.geoTurn : f.geoMill;
      if (f.mesh.geometry !== want) { f.mesh.geometry = want; f.n = 0; }
      const lathe = mode === 'lathe', steel = /steel|stainless/.test(mat.key) && !mat.custom;
      const base = mat.cutRgb || mat.rgb;
      let size = lathe ? Math.max(1, Math.min(5, (box.max[1] - box.min[1]) * 0.045)) : Math.max(0.25, Math.min(1.6, (s.toolDia || 3) * 0.14));
      if (mat.metal < 0.3) size *= 0.8; // wood and plastic: smaller flakes
      f.acc += dt * (lathe ? 70 : 120);
      const floorZ = lathe ? -LatheGCode.chuckDims(box.max[1]).Rc - 4 : Math.min(box.min[2], 0) - 0.01;
      while (f.acc >= 1) {
        f.acc -= 1;
        let i;
        if (f.n < f.N) i = f.n++;
        else { // pool full: reuse the chip closest to fading out
          i = 0; let best = 1e9;
          for (let k = 0; k < f.n; k += 5) if (f.life[k] < best) { best = f.life[k]; i = k; }
        }
        const o = i * 3;
        if (lathe) {
          // off the rake face: up and out, towards the viewer side, a little along the axis
          const S = 60 + rnd() * 90;
          f.p[o] = pos.x + (rnd() - 0.5) * 0.5; f.p[o + 1] = -0.2; f.p[o + 2] = pos.y + 0.3;
          f.v[o] = (rnd() - 0.2) * S * 0.6; f.v[o + 1] = -(0.3 + rnd() * 0.7) * S; f.v[o + 2] = (0.5 + rnd() * 0.8) * S;
        } else {
          // flung tangentially off the spinning cutter
          const r = (s.toolDia || 3) / 2, a = rnd() * Math.PI * 2, dir = m.spindle === 4 ? -1 : 1, S = 80 + rnd() * 120;
          f.p[o] = pos.x + Math.cos(a) * r; f.p[o + 1] = pos.y + Math.sin(a) * r; f.p[o + 2] = Math.max(pos.z, box.min[2]) + 0.3;
          f.v[o] = (-Math.sin(a) * dir + Math.cos(a) * 0.5) * S; f.v[o + 1] = (Math.cos(a) * dir + Math.sin(a) * 0.5) * S; f.v[o + 2] = (0.4 + rnd() * 0.8) * S;
        }
        f.r[o] = rnd() * 6.3; f.r[o + 1] = rnd() * 6.3; f.r[o + 2] = rnd() * 6.3;
        f.w[o] = (rnd() - 0.5) * 30; f.w[o + 1] = (rnd() - 0.5) * 30; f.w[o + 2] = (rnd() - 0.5) * 30;
        f.size[i] = size * (0.6 + rnd() * 0.8);
        f.life[i] = 7 + rnd() * 3; f.rest[i] = 0; f.floor[i] = floorZ; f.dirty[i] = 2;
        // steel chips come off blued / straw coloured from the heat
        let c = base;
        if (steel && lathe) { const t = rnd(); c = t < 0.4 ? [0.22, 0.3, 0.62] : t < 0.75 ? [0.8, 0.6, 0.26] : base; }
        f.col[o] = c[0]; f.col[o + 1] = c[1]; f.col[o + 2] = c[2];
      }
    }
    stepChips(now) {
      const f = this.fx;
      if (!f || (!f.n && !f.sn)) { if (f) f.lastStep = 0; return; }
      const dt = f.lastStep ? Math.min(0.05, (now - f.lastStep) / 1000) : 0.016;
      f.lastStep = now;
      const G = 2600, box = this.app.getStockBox(), cnc = this.app.settings.mode === 'cnc', top = box.max[2];
      let k = 0;
      while (k < f.n) {
        const o = k * 3;
        f.life[k] -= dt;
        if (f.life[k] <= 0) { // swap-remove
          const last = --f.n, lo = last * 3;
          if (k !== last) {
            for (const a of [f.p, f.v, f.r, f.w, f.col]) { a[o] = a[lo]; a[o + 1] = a[lo + 1]; a[o + 2] = a[lo + 2]; }
            f.size[k] = f.size[last]; f.life[k] = f.life[last]; f.rest[k] = f.rest[last]; f.floor[k] = f.floor[last];
          }
          f.dirty[k] = 2;
          continue;
        }
        if (!f.rest[k]) {
          f.v[o + 2] -= G * dt;
          const drag = Math.max(0, 1 - 0.8 * dt);
          f.v[o] *= drag; f.v[o + 1] *= drag;
          f.p[o] += f.v[o] * dt; f.p[o + 1] += f.v[o + 1] * dt; f.p[o + 2] += f.v[o + 2] * dt;
          f.r[o] += f.w[o] * dt; f.r[o + 1] += f.w[o + 1] * dt; f.r[o + 2] += f.w[o + 2] * dt;
          // CNC chips that come down over the stock settle on its top, the rest on the floor
          let fl = f.floor[k];
          if (cnc && f.p[o] > box.min[0] && f.p[o] < box.max[0] && f.p[o + 1] > box.min[1] && f.p[o + 1] < box.max[1]) fl = top;
          if (f.v[o + 2] < 0 && f.p[o + 2] <= fl + f.size[k] * 0.3) { f.p[o + 2] = fl + f.size[k] * 0.3; f.rest[k] = 1; f.dirty[k] = f.dirty[k] || 1; f.r[o] = Math.PI / 2 + (Math.random() - 0.5) * 0.6; }
        }
        k++;
      }
      // only chips that move, fade or changed slot are rewritten (resting chips cost nothing)
      const mesh = f.mesh;
      let wroteM = false, wroteC = false;
      for (let i = 0; i < f.n; i++) {
        if (f.rest[i] && !f.dirty[i] && f.life[i] > 0.6) continue;
        const o = i * 3, sz = f.size[i] * Math.min(1, f.life[i] / 0.6);
        wroteM = true;
        f.e.set(f.r[o], f.r[o + 1], f.r[o + 2]);
        f.q.setFromEuler(f.e);
        f.v3.set(f.p[o], f.p[o + 1], f.p[o + 2]);
        f.s3.set(sz, sz, f.mesh.geometry === f.geoTurn ? sz : sz * 1.8);
        f.m4.compose(f.v3, f.q, f.s3);
        mesh.setMatrixAt(i, f.m4);
        if (f.dirty[i] === 2) { f.c.setRGB(f.col[o], f.col[o + 1], f.col[o + 2]); mesh.setColorAt(i, f.c); wroteC = true; }
        f.dirty[i] = 0;
      }
      mesh.count = f.n;
      if (wroteM) mesh.instanceMatrix.needsUpdate = true;
      if (wroteC && mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      const ga = f.sparks.geometry.attributes, pa = ga.position.array, ca = ga.color.array;
      k = 0;
      while (k < f.sn) {
        const o = k * 3;
        f.slife[k] -= dt;
        if (f.slife[k] <= 0) {
          const last = --f.sn, lo = last * 3;
          if (k !== last) {
            for (const a of [pa, f.sv]) { a[o] = a[lo]; a[o + 1] = a[lo + 1]; a[o + 2] = a[lo + 2]; }
            f.slife[k] = f.slife[last]; f.smax[k] = f.smax[last];
          }
          continue;
        }
        f.sv[o + 2] -= G * 0.5 * dt;
        pa[o] += f.sv[o] * dt; pa[o + 1] += f.sv[o + 1] * dt; pa[o + 2] += f.sv[o + 2] * dt;
        const t = f.slife[k] / f.smax[k], fade = Math.min(1, t * 2); // white-yellow -> orange -> dark red
        ca[o] = fade; ca[o + 1] = (0.35 + 0.6 * t) * fade; ca[o + 2] = (0.1 + 0.5 * t * t) * fade;
        k++;
      }
      f.sparks.geometry.setDrawRange(0, f.sn);
      ga.position.needsUpdate = true; ga.color.needsUpdate = true;
      let moving = f.sn > 0;
      for (let i = 0; i < f.n && !moving; i++) if (!f.rest[i] || f.life[i] <= 0.6) moving = true;
      if (wroteM || moving) {
        this.needsDraw = true;
        if (this.app.requestRedraw) requestAnimationFrame(() => { this.needsDraw = true; this.app.requestRedraw(); });
      }
    }

    stepAnimation(now) {
      this.stepChips(now);
      const ja = this.jawAnim;
      if (ja && this.jawSlides) {
        const el = now - ja.start, ease = (u) => (u < 0.5 ? 2 * u * u : 1 - Math.pow(-2 * u + 2, 2) / 2);
        const off = el < ja.t1 ? ja.from + (ja.open - ja.from) * ease(el / ja.t1) : ja.open * (1 - ease(Math.min(1, (el - ja.t1) / ja.t2)));
        for (const sl of this.jawSlides) sl.position.z = off;
        const t = el >= ja.t1 + ja.t2 ? 1 : 0;
        if (t >= 1) { this.jawAnim = null; if (!this.anim) this.animating = false; }
        else { this.needsDraw = true; if (this.app.requestRedraw) requestAnimationFrame(() => { this.needsDraw = true; this.app.requestRedraw(); }); }
      }
      const a = this.anim;
      if (!a) return;
      const t = Math.min(1, (now - a.start) / a.dur);
      const e = 1 - Math.pow(1 - t, 3);
      a.piece.position.z = a.up * e;
      a.slug.position.z = a.down * Math.min(1, t * t * 1.4);
      if (t >= 1) { this.anim = null; this.animating = !!this.jawAnim; }
      else { this.needsDraw = true; if (this.app.requestRedraw) requestAnimationFrame(() => { this.needsDraw = true; this.app.requestRedraw(); }); }
    }

    buildLathe() {
      const box = this.app.getStockBox();
      const R = box.max[1];
      const zMin = box.min[0];
      // 3-jaw power chuck (spins while the spindle runs): body with a ground face, three
      // guideways with master jaws, bolted stepped top jaws that close onto the bar, mounting
      // screws, key sockets on the rim, back plate and spindle nose. Parts that share a
      // material are merged so the chuck costs only a few draw calls.
      const d = LatheGCode.chuckDims(R);
      const chuck = new T.Group();
      // one vertex-coloured material: the whole static chuck is one mesh, each jaw one more
      const chuckMat = new T.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, metalness: 0.6, roughness: 0.42 });
      const C = { body: 0x6e757f, face: 0xa9b0b9, back: 0x4b525c, dark: 0x101317, master: 0x636b76, jaw: 0xc3c9d0, oxide: 0x363b43 };
      const st = [];
      const x0 = zMin - 0.5;                  // chuck face (small gap to the bar's end face)
      const b = Math.min(1.2, Math.max(0.35, d.Rc * 0.012)); // edge chamfer
      const xf = x0 - d.Dp - b;               // guideway floor = front of the body under the face ring
      const xb = x0 - d.Lc, c = Math.min(1.5, d.Lc * 0.04);
      const Rp = d.Rc * 0.9, Rsp = d.Rc * 0.62, xs = xb - d.Lb - d.Ls;
      st.push([revolveX([[xb, d.rb], [xb, d.Rc - c], [xb + c, d.Rc], [xf, d.Rc], [xf, d.rb]], 72), null, C.body]);
      st.push([revolveX([[xb - d.Lb, Rsp], [xb - d.Lb, Rp - c], [xb - d.Lb + c, Rp], [xb, Rp]], 64), null, C.back]);
      st.push([revolveX([[xs, d.rb], [xs, Rsp - c], [xs + c, Rsp], [xb - d.Lb, Rsp]], 48), null, C.back]);
      st.push([revolveX([[xf, d.rb], [xs, d.rb]], 48), null, C.dark]); // through bore
      // face ring: three sectors between the guideways, chamfered, with counterbores for the mounting screws
      const ang = (k) => k * Math.PI * 2 / 3;   // jaw k points along (y, z) = (-sin a, cos a)
      const Ro = d.Rc - b, rbo = d.rb + b, hwo = d.ws / 2 + b;
      const rcb = Math.min(7, Math.max(2.5, d.Rc * 0.05)), rmb = (d.rb + d.Rc) * 0.5;
      const shapes = [];
      for (let k = 0; k < 3; k++) {
        const f1 = ang(k) + Math.PI / 2, f2 = f1 + Math.PI * 2 / 3, fm = f1 + Math.PI / 3;
        const pts = [];
        const arc = (r, a0, a1, n) => { for (let i = 0; i <= n; i++) { const a = a0 + (a1 - a0) * i / n; pts.push(new T.Vector2(r * Math.cos(a), r * Math.sin(a))); } };
        arc(Ro, f1 + Math.asin(hwo / Ro), f2 - Math.asin(hwo / Ro), 40);
        arc(rbo, f2 - Math.asin(hwo / rbo), f1 + Math.asin(hwo / rbo), 20);
        const sh = new T.Shape(pts);
        const hole = new T.Path(); hole.absarc(rmb * Math.cos(fm), rmb * Math.sin(fm), rcb + b, 0, Math.PI * 2, false);
        sh.holes.push(hole);
        shapes.push(sh);
      }
      const ring = new T.ExtrudeGeometry(shapes, { depth: d.Dp, bevelEnabled: true, bevelThickness: b, bevelSize: b, bevelSegments: 1, curveSegments: 20, steps: 1 });
      ring.applyMatrix4(M4().set(0, 0, 1, x0 - d.Dp - b, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1)); // shape (u,v) -> (y,z), depth -> x
      st.push([smoothNormals(ring, 30), null, C.face]);
      // mounting screws in their counterbores, key sockets with bushes on the rim
      const pr = Math.min(10, Math.max(3.5, d.Rc * 0.075)), xk = xf - (xf - xb) * 0.42;
      for (let k = 0; k < 3; k++) {
        const fm = ang(k) + Math.PI / 2 + Math.PI / 3, a = fm - Math.PI / 2;
        const toR = (x, r) => mRx(a).multiply(mT(x, 0, r));
        const top = x0 - 1.2;
        st.push([new T.CylinderGeometry(rcb, rcb, 0.3, 24), toR(xf + 0.15, rmb).multiply(AX_X), C.dark]);
        st.push([new T.CylinderGeometry(rcb * 0.78, rcb * 0.78, top - xf, 24), toR((top + xf) / 2, rmb).multiply(AX_X), C.oxide]);
        st.push([new T.CylinderGeometry(rcb * 0.4, rcb * 0.4, 0.6, 6), toR(top, rmb).multiply(AX_X), C.dark]);
        st.push([new T.CylinderGeometry(pr, pr, 0.8, 28), toR(xk, d.Rc + 0.1).multiply(AX_Z), C.face]);
        st.push([new T.BoxGeometry(pr, pr, 0.6), toR(xk, d.Rc + 0.4), C.dark]);
      }
      chuck.add(new T.Mesh(mergeGeo(st), chuckMat));
      // jaws: master jaw in the guideway, stepped top jaw on it, two counterbored cap screws.
      // Built pointing along +z, then turned into place; each slides radially.
      this.jawSlides = [];
      const bj = Math.min(0.4, d.w * 0.04), xj = x0 + d.lift;
      const r1 = R + d.s1, r2 = r1 + d.s2, r3 = R + d.Lj;
      const open = d.open;
      const m0 = Math.max(r1, d.rb + 0.6), m1 = Math.min(r3 - 1, d.Rc - 0.6 - open);
      const prof = [[xj + bj, R + bj], [xj + d.H1, R + bj], [xj + d.H1, r1], [xj + d.H2, r1], [xj + d.H2, r2], [xj + d.H3, r2], [xj + d.H3, r3], [xj + bj, r3]];
      const xt = xj + d.H3 + bj, rh = Math.min(d.w * 0.17, d.s3 * 0.17);
      for (let k = 0; k < 3; k++) {
        const jp = [];
        const top = new T.ExtrudeGeometry(new T.Shape(prof.map((p) => new T.Vector2(p[0], p[1]))),
          { depth: d.w - 2 * bj, bevelEnabled: true, bevelThickness: bj, bevelSize: bj, bevelSegments: 1, steps: 1 });
        jp.push([top, M4().set(1, 0, 0, 0, 0, 0, -1, d.w / 2 - bj, 0, 1, 0, 0, 0, 0, 0, 1), C.jaw]); // (u,v) -> (x,z), depth -> -y
        if (m1 > m0 + 1) jp.push([new T.BoxGeometry(xj - xf, d.ws - 0.3, m1 - m0), mT((xj + xf) / 2, 0, (m0 + m1) / 2), C.master]);
        for (const f of [0.3, 0.72]) {
          const z = r2 + d.s3 * f;
          jp.push([new T.CylinderGeometry(rh * 1.25, rh * 1.25, 0.3, 24), mT(xt + 0.15, 0, z).multiply(AX_X), C.dark]);
          jp.push([new T.CylinderGeometry(rh, rh, 0.6, 24), mT(xt + 0.3, 0, z).multiply(AX_X), C.oxide]);
          jp.push([new T.CylinderGeometry(rh * 0.5, rh * 0.5, 0.3, 6), mT(xt + 0.6, 0, z).multiply(AX_X), C.dark]);
        }
        const slide = new T.Group();
        slide.add(new T.Mesh(mergeGeo(jp), chuckMat));
        const jawG = new T.Group(); jawG.rotation.x = ang(k); jawG.add(slide);
        this.jawSlides.push(slide);
        chuck.add(jawG);
      }
      // jaws open, then close onto the bar when a job is loaded
      // jaws travel like on the machine: from where they were (same chuck) out to open, then close onto the bar
      const prev = this.lastJaw && this.lastJaw.Dc === d.Dc ? this.lastJaw.R - R : open;
      this.lastJaw = { Dc: d.Dc, R };
      const t1 = Math.abs(prev - open) > 0.5 ? Math.min(900, 250 + Math.abs(prev - open) * 25) : 0;
      this.jawAnim = { start: performance.now(), from: prev, open, t1, t2: 650 };
      for (const sl of this.jawSlides) sl.position.z = prev;
      this.animating = true;
      chuck.traverse((o) => { if (o.isMesh) o.userData.capColor = 0x3b4250; });
      this.chuck = chuck;
      this.stockGroup.add(chuck);
      this.latheGroup = new T.Group();
      this.stockGroup.add(this.latheGroup);
      this.latheVersion = -1;
      this.latheMesh = null; this.latheKey = null;
      this.updateLatheMesh(true);
    }

    updateLatheMesh(force) {
      if (!this.ok || !this.latheGroup) return;
      const sim = this.app.latheSim;
      if (!force && sim && sim.version === this.latheVersion) return;
      this.latheVersion = sim ? sim.version : -2;
      let parts;
      if (sim) parts = sim.parts();
      else {
        const box = this.app.getStockBox(), ls = this.app.getLatheStock();
        parts = [{ outer: [[box.min[0], box.max[1]], [box.max[0], box.max[1]]],
          inner: [[box.min[0], (ls.bore || 0) / 2], [box.max[0], (ls.bore || 0) / 2]], z0: box.min[0], z1: box.max[0] }];
      }
      // threaded stretches are drawn as a helical patch; the plain revolve skips them
      const runs = sim ? sim.threadRuns() : [];
      const rAt = (arr, z) => { // profile radius at z from the cell values
        const f = (z - sim.zMin) / sim.dz - 0.5, i = Math.max(0, Math.min(sim.n - 1, Math.floor(f))), j = Math.min(sim.n - 1, i + 1), t = Math.max(0, Math.min(1, f - i));
        return arr[i] + (arr[j] - arr[i]) * t;
      };
      const cutRuns = (line, inner, part) => {
        let out = line;
        for (const r of runs) {
          if (r.inner !== inner || r.z0 < part.z0 - 1e-6 || r.z1 > part.z1 + 1e-6) continue;
          const arr = inner ? sim.rIn : sim.rOut;
          const a = out.filter((p) => p[0] <= r.z0 + 1e-6), b = out.filter((p) => p[0] >= r.z1 - 1e-6);
          out = a.concat([[r.z0, rAt(arr, r.z0)], [r.z1, rAt(arr, r.z1), 'gap']], b);
        }
        return out;
      };
      // closed section loop (z, r): along outer then back along inner. A point marked 'gap'
      // ends a stretch that the helix covers (no surface between it and its neighbour).
      // One closed loop per solid piece; all loops go into one list, pieces separated by a
      // 'break' point (no surface across it).
      const loop = [];
      for (const part of parts) {
        const pl = [];
        const innerRev = cutRuns(part.inner, true, part).slice().reverse();
        for (let k = 0; k < innerRev.length; k++) if (innerRev[k][2] === 'gap') innerRev[k] = [innerRev[k][0], innerRev[k][1], 'gapFrom']; // reversed: the gap starts here
        for (const p of cutRuns(part.outer, false, part).concat(innerRev)) {
          const q = [p[0], Math.max(0, p[1]), p[2]];
          const last = pl[pl.length - 1];
          if (!last || Math.abs(last[0] - q[0]) > 1e-5 || Math.abs(last[1] - q[1]) > 1e-5) pl.push(q);
          else if (q[2]) last[2] = q[2];
        }
        if (pl.length < 3) continue;
        pl.push(pl[0].slice(0, 2));
        if (loop.length) loop[loop.length - 1][2] = 'gapFrom'; // no surface between two pieces
        for (const q of pl) loop.push(q);
      }
      if (loop.length < 3) return;
      // most updates during playback do not change the simplified profile: then nothing to do
      const key = loop.map((p) => p[0].toFixed(3) + ',' + p[1].toFixed(3)).join(';') + '|' + runs.map((r) => r.i0 + ':' + r.i1).join(',') + (runs.length ? '|' + sim.version : '');
      if (!force && key === this.latheKey && this.latheMesh) return;
      this.latheKey = key;
      // revolve: every profile segment gets its own ring of vertices and normal, so surfaces
      // are smooth around the axis and edges between segments stay crisp
      const N = 128, pos = [], nor = [], idx = [];
      const sn = [], cs = [];
      for (let j = 0; j <= N; j++) { const a = (j / N) * Math.PI * 2; sn.push(Math.sin(a)); cs.push(Math.cos(a)); }
      for (let k = 0; k < loop.length - 1; k++) {
        const p = loop[k], q = loop[k + 1];
        if (q[2] === 'gap' || p[2] === 'gapFrom') continue; // covered by a helix
        const dz = q[0] - p[0], dr = q[1] - p[1], len = Math.hypot(dz, dr);
        if (len < 1e-6 || (p[1] < 1e-6 && q[1] < 1e-6)) continue;
        const nz = -dr / len, nr = dz / len;
        const base = pos.length / 3;
        for (let j = 0; j <= N; j++) {
          pos.push(p[1] * sn[j], p[0], p[1] * cs[j], q[1] * sn[j], q[0], q[1] * cs[j]);
          nor.push(nr * sn[j], nz, nr * cs[j], nr * sn[j], nz, nr * cs[j]);
        }
        for (let j = 0; j < N; j++) {
          const a = base + 2 * j, b = a + 2, d = a + 1, c = a + 3;
          idx.push(a, b, d, c, d, b);
        }
      }
      // helix: the groove profile turns with the angle (right-hand thread), r(z - lead * a / 2pi)
      const totalRows = runs.reduce((n, r) => n + (r.z1 - r.z0) / (r.lead / 12), 0);
      const rowScale = Math.max(1, totalRows / 1500);
      for (const r of runs) {
        const arr = r.inner ? sim.rIn : sim.rOut, len = r.z1 - r.z0, L = r.lead;
        const rows = Math.max(2, Math.ceil(len / (L / 12) / rowScale));
        const pp = [], ii = [];
        for (let k = 0; k <= rows; k++) {
          const z = r.z0 + len * k / rows;
          for (let j = 0; j <= N; j++) {
            let zs = z;
            if (k > 0 && k < rows) { zs = z - L * j / N; if (zs < r.z0) zs += L * Math.ceil((r.z0 - zs) / L); }
            const rr = Math.max(0, rAt(arr, zs));
            pp.push(rr * sn[j], z, rr * cs[j]);
          }
        }
        for (let k = 0; k < rows; k++) for (let j = 0; j < N; j++) {
          const a = k * (N + 1) + j, b = a + 1, d = a + N + 1, c = d + 1;
          if (r.inner) ii.push(a, d, b, c, b, d); else ii.push(a, b, d, c, d, b);
        }
        const hg = new T.BufferGeometry();
        hg.setAttribute('position', new T.Float32BufferAttribute(pp, 3));
        hg.setIndex(ii);
        hg.computeVertexNormals();
        const base = pos.length / 3, hn = hg.attributes.normal.array;
        for (let v = 0; v < pp.length; v++) { pos.push(pp[v]); nor.push(hn[v]); }
        for (const v of ii) idx.push(v + base);
        hg.dispose();
      }
      const geo = new T.BufferGeometry();
      geo.setAttribute('position', new T.Float32BufferAttribute(pos, 3));
      geo.setAttribute('normal', new T.Float32BufferAttribute(nor, 3));
      geo.setIndex(idx);
      if (this.latheMesh && !force) {
        // keep mesh, material and section cap; swap only the shape
        const old = this.latheMesh.geometry;
        this.latheMesh.geometry = geo;
        if (this.latheMesh.userData.cap) this.latheMesh.userData.cap.geometry = geo;
        old.dispose();
        this.needsDraw = true;
        return;
      }
      this.clearGroup(this.latheGroup);
      const mesh = new T.Mesh(geo, this.latheMaterial());
      mesh.rotation.z = -Math.PI / 2;
      this.latheGroup.add(mesh);
      this.latheMesh = mesh;
      this.applySection();
      this.needsDraw = true;
    }

    // carbide cutter with helical flutes, shank and a compact ER collet nut
    buildEndMill(s) {
      const r = Math.max(0.05, s.toolDia / 2);
      const D = 2 * r;
      const type = s.toolType || 'flat';
      const fluteLen = Math.max(3, Math.min(3 * D, 25));
      const flutes = D >= 8 && type === 'flat' ? 3 : 2;
      const tipH = type === 'ball' ? r : type === 'vbit' ? r / Math.tan((s.vAngle || 90) * Math.PI / 360) : 0;
      const bodyLen = Math.max(fluteLen, tipH + D);
      const twist = Math.tan(30 * Math.PI / 180) / r; // 30 degree helix
      const na = 56, nz = Math.max(24, Math.round(bodyLen / Math.max(0.15, r * 0.15)));
      const posA = [], idx = [];
      const envelope = (z) => {
        if (type === 'ball' && z < r) return Math.sqrt(Math.max(0, r * r - (r - z) * (r - z)));
        if (type === 'vbit' && z < tipH) return r * z / tipH;
        return r;
      };
      for (let k = 0; k <= nz; k++) {
        const z = bodyLen * k / nz;
        const re = envelope(z);
        for (let a = 0; a <= na; a++) {
          const th = (a / na) * Math.PI * 2;
          let u = (th * flutes + z * twist * flutes) / (Math.PI * 2);
          u -= Math.floor(u);
          const gully = Math.pow(0.5 - 0.5 * Math.cos(u * Math.PI * 2), 2.2); // deep flute between sharp lands
          const rad = re * (1 - 0.34 * gully);
          posA.push(rad * Math.cos(th), rad * Math.sin(th), z);
        }
      }
      for (let k = 0; k < nz; k++) for (let a = 0; a < na; a++) {
        const p = k * (na + 1) + a, q = p + 1, p2 = p + na + 1, q2 = p2 + 1;
        idx.push(p, q, p2, q, q2, p2);
      }
      if (type === 'flat') { // flat end face
        const c = posA.length / 3;
        posA.push(0, 0, 0);
        for (let a = 0; a < na; a++) idx.push(c, a + 1, a);
      }
      const g = new T.BufferGeometry();
      g.setAttribute('position', new T.Float32BufferAttribute(posA, 3));
      g.setIndex(idx);
      g.computeVertexNormals();
      const carbide = new T.MeshStandardMaterial({ color: 0xc9ced6, metalness: 0.95, roughness: 0.22 });
      const shankMat = new T.MeshStandardMaterial({ color: 0xaeb5bf, metalness: 0.9, roughness: 0.3 });
      const nutMat = new T.MeshStandardMaterial({ color: 0x9aa1ab, metalness: 0.9, roughness: 0.25 });
      const cutter = new T.Group();
      cutter.add(new T.Mesh(g, carbide));
      // shank (3 mm minimum), with a short neck to the flutes
      const rs = Math.max(r, 1.5);
      const shankLen = Math.max(8, Math.min(2 * D, 20));
      const neck = new T.Mesh(new T.CylinderGeometry(rs, r * 0.98, Math.max(0.5, Math.abs(rs - r) * 1.5), 32), shankMat);
      neck.rotation.x = Math.PI / 2; neck.position.z = bodyLen + Math.max(0.5, Math.abs(rs - r) * 1.5) / 2;
      const neckH = Math.max(0.5, Math.abs(rs - r) * 1.5);
      const shank = new T.Mesh(new T.CylinderGeometry(rs, rs, shankLen, 32), shankMat);
      shank.rotation.x = Math.PI / 2; shank.position.z = bodyLen + neckH + shankLen / 2;
      cutter.add(neck, shank);
      // ER collet nut: knurled ring + chamfer, sized to the shank
      const nutR = Math.max(rs + 4, Math.min(rs * 2.6, 14));
      const nutH = Math.max(6, nutR * 0.7);
      const zNut = bodyLen + neckH + shankLen * 0.65;
      const nut = new T.Mesh(new T.CylinderGeometry(nutR, nutR * 0.82, nutH, 40), nutMat);
      nut.rotation.x = Math.PI / 2; nut.position.z = zNut + nutH / 2;
      const holder = new T.Mesh(new T.CylinderGeometry(nutR * 1.05, nutR * 1.05, nutH * 1.2, 40), new T.MeshStandardMaterial({ color: 0x4b5563, metalness: 0.7, roughness: 0.35 }));
      holder.rotation.x = Math.PI / 2; holder.position.z = zNut + nutH + nutH * 0.6;
      cutter.add(nut, holder);
      this.cutter = cutter;
      this.tool.add(cutter);
    }

    // Lathe tools, tip at the origin. The rake face lies in the plane y = 0 and faces -y (towards
    // the default camera and the oncoming material for M03); the tool body is on the +y side.
    buildLatheTool(tt) {
      const box = this.app.getStockBox();
      const k = Math.max(2.5, Math.min(8, (box.max[1] - box.min[1]) * 0.08));
      const mat = (color, metalness, roughness) => new T.MeshStandardMaterial({ color, metalness, roughness });
      // coated carbide insert: dark rake face, gold flanks; black-oxide holders on a grey tool block
      const insertMats = [mat(0x9a7a34, 0.6, 0.35), mat(0xd1a94e, 0.7, 0.35)];
      const HOLDER = 0x3b4149, BLOCK = 0x5b636e, DARK = 0x0d1014;
      const holderMat = mat(HOLDER, 0.6, 0.4);
      const add = (g, m) => { const o = new T.Mesh(g, m); this.tool.add(o); return o; };
      // holders, blocks and screws are merged into one vertex-coloured mesh (one draw call)
      const tp = [];
      const part = (g, color) => tp.push([g, null, color]);
      // prism from an (x, z) outline, spanning y0 .. y0 + depth, optional chamfered edges
      const prism = (pts, y0, depth, bevel) => {
        const bv = bevel || 0;
        const g = new T.ExtrudeGeometry(new T.Shape(pts.map((p) => new T.Vector2(p[0], p[1]))),
          bv ? { depth: depth - 2 * bv, bevelEnabled: true, bevelThickness: bv, bevelSize: bv, bevelSegments: 1, steps: 1 } : { depth, bevelEnabled: false, steps: 1 });
        g.applyMatrix4(M4().set(1, 0, 0, 0, 0, 0, -1, y0 + depth - bv, 0, 1, 0, 0, 0, 0, 0, 1));
        return g;
      };
      const box3 = (x0, x1, y0, y1, z0, z1) => { const g = new T.BoxGeometry(x1 - x0, y1 - y0, z1 - z0); g.translate((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2); return g; };
      // socket-head screw seated in a face that faces -y at y = yf
      const screw = (x, yf, z, rr, sides) => {
        const h = Math.max(0.15, rr * 0.12);
        tp.push([new T.CylinderGeometry(rr * 1.2, rr * 1.2, h, 24), mT(x, yf - h / 2, z), DARK]);
        tp.push([new T.CylinderGeometry(rr, rr, 2 * h, 24), mT(x, yf - h, z), HOLDER]);
        tp.push([new T.CylinderGeometry(rr * 0.45, rr * 0.45, h, sides || 6), mT(x, yf - 2.1 * h, z), DARK]);
      };
      const rhombus = (sz, a1, a2) => { // 80 degree insert, cutting corner at the origin
        const e1 = [Math.cos(a1), Math.sin(a1)], e2 = [Math.cos(a2), Math.sin(a2)];
        return [[0, 0], [sz * e2[0], sz * e2[1]], [sz * (e1[0] + e2[0]), sz * (e1[1] + e2[1])], [sz * e1[0], sz * e1[1]]];
      };
      const deg = Math.PI / 180;
      const type = tt.type;
      if (type === 'drill') {
        // twist drill (118 degree point, two helical flutes) in a sleeve holder, along +x
        const r = (tt.size || this.app.settings.latheDrill) / 2;
        const L = Math.max(60, r * 8), Lf = Math.max(L * 0.65, 4 * r);
        const steel = mat(0xc3c9d1, 0.85, 0.3);
        add(mergeGeo([[flutedBody(r, Lf, r / Math.tan(59 * deg), 2), M4().makeRotationY(Math.PI / 2)],
          [new T.CylinderGeometry(r * 0.97, r * 0.97, L - Lf + 1, 32), mT(Lf - 1 + (L - Lf + 1) / 2, 0, 0).multiply(AX_X)]]), steel);
        const Rh = Math.max(r * 1.7, r + 6), Lh = Math.max(25, r * 3), xh = L * 0.82;
        part(new T.CylinderGeometry(Rh * 0.85, Rh, Rh * 0.5, 40).applyMatrix4(mT(xh + Rh * 0.25, 0, 0).multiply(AX_X)), HOLDER);
        part(new T.CylinderGeometry(Rh, Rh, Lh, 40).applyMatrix4(mT(xh + Rh * 0.5 + Lh / 2, 0, 0).multiply(AX_X)), BLOCK);
      } else if (type === 'bore') {
        // boring bar: round bar along +x with an 80 degree insert at its end
        const sz = 0.7 * k, t = 0.3 * k, rb = 0.5 * k, yc = 0.3 * k, zc = -0.62 * k, Lb = 18 * k;
        add(new T.CylinderGeometry(rb, rb, Lb - 0.9 * sz, 32).applyMatrix4(mT((Lb + 0.9 * sz) / 2, yc, zc).multiply(AX_X)), holderMat);
        const ins = rhombus(sz, -85 * deg, -5 * deg);
        add(prism(ins, 0, t), insertMats);
        screw(sz * 0.54, 0, -sz * 0.54, sz * 0.2, 6);
        part(box3(Lb - 3 * k, Lb + 0.5 * k, yc - 1.3 * k, yc + 1.3 * k, zc - 1.3 * k, zc + 1.1 * k), BLOCK);
      } else if (type === 'groove' || type === 'part') {
        // grooving / parting insert clamped in a thin blade
        const w = Math.max(0.5, tt.size || 3);
        // the blade reaches past the bar's centre, so the tool block stays clear of the bar
        // even when parting off right down to the axis
        const zb = Math.max(7 * k, box.max[1] + 3.5 * k);
        add(prism([[0, 0], [w, 0], [w * 0.95, 1.5 * k], [w * 0.05, 1.5 * k]], 0, 1.3 * k), insertMats);
        part(box3(w * 0.1, w * 0.9, 0.1 * k, 3.6 * k, 1.0 * k, zb), HOLDER);
        part(box3(w / 2 - 1.5 * k, w / 2 + 1.5 * k, -0.4 * k, 4 * k, zb - 2 * k, zb + 0.4 * k), BLOCK);
        screw(w / 2, -0.4 * k, zb - 1.4 * k, 0.45 * k); screw(w / 2, -0.4 * k, zb - 0.2 * k, 0.45 * k);
      } else if (type === 'thread') {
        // laydown 60 degree threading insert
        const t = 0.55 * k, a = 2.6 * k, zTop = 1.9 * k + 2.2 * a;
        add(prism([[0, 0], [0.8 * k, 1.39 * k], [-0.8 * k, 1.39 * k]], 0, t), insertMats);
        screw(0, 0, 0.93 * k, 0.22 * k, 6);
        part(prism([[-0.5 * k, 0.6 * k], [0.5 * k, 0.6 * k], [a / 2, 1.9 * k], [a / 2, zTop], [-a / 2, zTop], [-a / 2, 1.9 * k]], t, a, a * 0.04), HOLDER);
        part(box3(-0.85 * a, 0.85 * a, t - 0.3 * a, t + 1.5 * a, zTop - 1.8 * a, zTop + 0.2 * a), BLOCK);
        screw(0, t - 0.3 * a, zTop - 1.25 * a, 0.22 * a); screw(0, t - 0.3 * a, zTop - 0.45 * a, 0.22 * a);
      } else {
        // external turning holder (95 degree lead, 80 degree rhombic insert with a centre screw)
        const sz = 2.2 * k, t = 0.75 * k, a = 3.6 * k, xa = 0.3 * sz, zTop = 1.6 * sz + 2.2 * a;
        const ins = rhombus(sz, 85 * deg, 5 * deg);
        add(prism(ins, 0, t), insertMats);
        screw(sz * 0.54, 0, sz * 0.54, sz * 0.2, 6);
        part(prism([[0.14 * sz, 0.12 * sz], [xa + a, 0.2 * sz], [xa + a, zTop], [xa, zTop], [xa, 1.6 * sz], [0.2 * sz, 1.05 * sz]], t, a, a * 0.04), HOLDER);
        // pocket walls behind the insert's two back edges
        const P1 = ins[3], P2 = ins[2], P3 = ins[1], wf = 0.13 * sz;
        const n12 = [-Math.sin(5 * deg), Math.cos(5 * deg)], n23 = [Math.cos(-5 * deg), Math.sin(-5 * deg)];
        const Q1 = [P1[0] + 0.4 * (P2[0] - P1[0]), P1[1] + 0.4 * (P2[1] - P1[1])], Q3 = [P3[0] + 0.4 * (P2[0] - P3[0]), P3[1] + 0.4 * (P2[1] - P3[1])];
        part(prism([Q1, P2, Q3, [Q3[0] + wf * n23[0], Q3[1] + wf * n23[1]], [P2[0] + wf * (n12[0] + n23[0]), P2[1] + wf * (n12[1] + n23[1])], [Q1[0] + wf * n12[0], Q1[1] + wf * n12[1]]], 0, t), HOLDER);
        // tool block flush with the shank's chuck-side face: nothing reaches past the tip towards
        // the chuck, so facing down to the centre never runs the block into the bar
        part(box3(xa, xa + 1.7 * a, t - 0.3 * a, t + 1.5 * a, zTop - 1.8 * a, zTop + 0.2 * a), BLOCK);
        screw(xa + 0.85 * a, t - 0.3 * a, zTop - 1.25 * a, 0.22 * a); screw(xa + 0.85 * a, t - 0.3 * a, zTop - 0.45 * a, 0.22 * a);
      }
      if (tp.length) add(mergeGeo(tp), new T.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, metalness: 0.6, roughness: 0.42 }));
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
          cap.material.color.set(o.userData.capColor || this.app.getMaterial().cut);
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

    // quality: 'auto' adapts the resolution while moving, 'fast' keeps it low, 'high' always full
    applyQuality() {
      const q = this.app.settings.quality || 'auto';
      this.quality = q;
      this.idleDpr = q === 'fast' ? Math.min(this.maxDpr, 1) : this.maxDpr;
      this.capDpr = q === 'high' ? this.maxDpr : Math.min(this.maxDpr, q === 'fast' ? 0.75 : 1);
      this.lowDpr = this.capDpr;
      this.avgDt = 16;
      this.needsDraw = true;
    }
    markActive() {
      this.activeUntil = performance.now() + 250;
      clearTimeout(this.idleTimer);
      // once the user stops, draw one sharp frame
      this.idleTimer = setTimeout(() => { this.needsDraw = true; if (this.app.requestRedraw) this.app.requestRedraw(); }, 320);
    }
    render() {
      if (!this.ok || !this.needsDraw) return;
      const now = performance.now();
      const busy = now < (this.activeUntil || 0) || this.app.playing || this.autoRotate || this.app.needCarve || this.animating || !!(this.fx && this.fx.sn);
      if (busy && this.quality !== 'high') {
        // adapt the moving resolution to how fast this device draws
        const dt = now - (this.lastRender || now);
        if (dt > 0 && dt < 500) this.avgDt = this.avgDt * 0.85 + dt * 0.15;
        if (++this.frames % 20 === 0) {
          if (this.avgDt > 40 && this.lowDpr > 0.5) this.lowDpr = Math.max(0.5, this.lowDpr * 0.8);
          else if (this.avgDt < 20 && this.lowDpr < this.capDpr) this.lowDpr = Math.min(this.capDpr, this.lowDpr * 1.15);
        }
      }
      this.lastRender = now;
      const want = busy ? Math.min(this.lowDpr, this.idleDpr) : this.idleDpr;
      if (Math.abs(want - this.curDpr) > 0.01) { this.renderer.setPixelRatio(want); this.curDpr = want; }
      this.stepAnimation(now);
      const tk = (this.app.settings.softReflect !== false ? 's' : 'g') + (this.matGen || 0);
      if (tk !== this.tameKey) { this.tameMaterials(); this.tameKey = tk; }
      this.renderer.render(this.scene, this.camera);
      this.needsDraw = false;
    }

    toPNG() {
      this.needsDraw = true;
      if (this.curDpr !== this.idleDpr) { this.renderer.setPixelRatio(this.idleDpr); this.curDpr = this.idleDpr; }
      this.tameMaterials();
      this.renderer.render(this.scene, this.camera); // read back in the same task, no preserved buffer needed
      return this.renderer.domElement.toDataURL('image/png');
    }
  }

  global.View3D = View3D;
})(window);
