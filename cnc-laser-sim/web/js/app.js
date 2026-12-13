/* App controller: editor, parsing, playback, settings, files, generator. */
(function () {
  'use strict';
  const $ = (s, r) => (r || document).querySelector(s);
  const $$ = (s, r) => Array.from((r || document).querySelectorAll(s));
  const STORE = 'cnclaser.v1.';
  const isAndroid = !!window.AndroidBridge;

  const DEFAULTS = {
    mode: 'cnc', theme: 'dark',
    rapidRate: 3000, defaultFeed: 500, homeZ: 50,
    stockAuto: true, stockX: 0, stockY: 0, stockW: 100, stockH: 80, stockT: 10,
    material: 'wood', showStock: true,
    toolDia: 6, toolType: 'flat', vAngle: 90, simRes: 360,
    laserMaxS: 1000, kerf: 0.15, laserWatt: 10, sheetT: 3,
    view: '3d', rapids: true, width: false, simulate: true, chipFx: true, burnPreview: true, path3d: true,
    speed: 10, follow: true,
    latheDialect: 'fanuc', latheDiam: true, latheMaxRpm: 3000, latheHomeX: 150, latheHomeZ: 100,
    latheNose: 0.4, latheEdge: 1.5, latheDrill: 20, latheD: 50, latheL: 80, latheFace: 0.5, latheBore: 0,
    latheTools: '1:turn, 2:turn, 3:groove:3, 4:drill:20, 5:bore, 6:thread',
    partOnly: false, orbitMode: 'free',
    materials: { cnc: { key: 'wood', color: '' }, laser: { key: 'plywood', color: '' }, lathe: { key: 'steel', color: '' } },
    laserSep: 'lift', quality: 'auto', softReflect: true, settingsVersion: 4
  };

  const THEMES = {
    dark: {
      bg2d: '#0d1526', gridMinor: 'rgba(148,163,184,0.07)', gridMajor: 'rgba(148,163,184,0.18)', gridText: 'rgba(148,163,184,0.7)',
      stock: 'rgba(199,167,122,0.14)', sheet: 'rgba(148,163,184,0.12)', stockEdge: 'rgba(199,167,122,0.6)',
      rapid: 'rgba(245,158,11,0.35)', rapidDone: 'rgba(245,158,11,0.8)', bg3d: 0x0d1526, grid3d: 0x334155
    },
    light: {
      bg2d: '#f8fafc', gridMinor: 'rgba(15,23,42,0.05)', gridMajor: 'rgba(15,23,42,0.13)', gridText: 'rgba(15,23,42,0.55)',
      stock: 'rgba(180,140,90,0.16)', sheet: 'rgba(100,116,139,0.12)', stockEdge: 'rgba(150,110,60,0.7)',
      rapid: 'rgba(217,119,6,0.35)', rapidDone: 'rgba(217,119,6,0.85)', bg3d: 0xf1f5f9, grid3d: 0xcbd5e1
    }
  };

  const app = {
    settings: Object.assign({}, DEFAULTS),
    result: null,
    t: 0, playing: false,
    heightmap: null,
    fileName: 'ไม่มีชื่อ.nc',
    theme: THEMES.dark
  };
  window.SimApp = app;

  // ---------- persistence ----------
  function load(key, def) { try { const v = localStorage.getItem(STORE + key); return v === null ? def : JSON.parse(v); } catch (e) { return def; } }
  function save(key, v) { try { localStorage.setItem(STORE + key, JSON.stringify(v)); } catch (e) { /* quota */ } }
  Object.assign(app.settings, load('settings', {}));
  app.settings.materials = JSON.parse(JSON.stringify(app.settings.materials || DEFAULTS.materials));
  for (const k of ['cnc', 'laser', 'lathe']) if (!app.settings.materials[k]) app.settings.materials[k] = Object.assign({}, DEFAULTS.materials[k]);
  if ((app.settings.settingsVersion || 1) < 3) {
    // older versions: finer material simulation and the new material list
    app.settings.simRes = Math.max(app.settings.simRes || 0, 360);
    const legacy = { wood: 'wood', aluminum: 'aluminum', acrylic: 'acrylic', foam: 'foam' };
    if (legacy[app.settings.material]) app.settings.materials.cnc = { key: legacy[app.settings.material], color: '' };
    app.settings.simulate = true;
    app.settings.settingsVersion = 3;
  }
  if (app.settings.settingsVersion < 4) {
    // stock thickness is now the real material thickness (a deep enough cut goes through)
    if (app.settings.stockT === 12) app.settings.stockT = 10;
    app.settings.settingsVersion = 4;
  }
  app.getMaterial = () => Materials.resolve(app.settings.mode, app.settings);

  // ---------- dialogs ----------
  // Older iPad Safari (< 15.4) has no <dialog>; give it a minimal one.
  if (typeof HTMLDialogElement === 'undefined' || !HTMLDialogElement.prototype.showModal) {
    document.documentElement.classList.add('dlgpoly');
    $$('dialog').forEach((d) => {
      d.showModal = () => { d.setAttribute('open', ''); };
      d.close = (v) => {
        if (v !== undefined) d.returnValue = v;
        d.removeAttribute('open');
        d.dispatchEvent(new Event('close'));
      };
    });
  }
  // Buttons inside method="dialog" forms close their dialog from script, so dialogs also
  // work where form submission is not allowed (claude.ai pages, some WebViews).
  document.addEventListener('click', (e) => {
    const b = e.target.closest && e.target.closest('form[method=dialog] button[value]');
    if (!b) return;
    const d = b.closest('dialog');
    if (!d) return;
    e.preventDefault();
    d.close(b.value);
  });
  document.addEventListener('submit', (e) => { if (e.target.matches('form[method=dialog]')) e.preventDefault(); }, true);

  // ---------- toast ----------
  let toastTimer;
  function toast(msg, ms) {
    const el = $('#toast');
    el.textContent = msg; el.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => el.classList.remove('show'), ms || 2200);
  }
  app.toast = toast;

  // ---------- stock box ----------
  app.getLatheStock = function () {
    const s = app.settings;
    if (!s.stockAuto || !app.result || !app.result.moves.length) return { D: s.latheD, L: s.latheL, face: s.latheFace, bore: s.latheBore };
    if (app._latheStock) return app._latheStock;
    let maxR = 0, minZ = Infinity, maxZ = -Infinity;
    for (const m of app.result.moves) {
      if (m.rapid || m.len === 0) continue;
      maxR = Math.max(maxR, m.y0, m.y1);
      minZ = Math.min(minZ, m.x0, m.x1); maxZ = Math.max(maxZ, m.x0, m.x1);
    }
    if (!isFinite(minZ)) return { D: s.latheD, L: s.latheL, face: s.latheFace, bore: s.latheBore };
    // programs approach 1-4 mm above the bar: take the largest common bar size below the largest feed diameter
    const bars = [6, 8, 10, 12, 16, 20, 25, 30, 32, 35, 40, 45, 50, 55, 60, 65, 70, 75, 80, 90, 100, 110, 120, 130, 140, 150, 160, 180, 200, 250, 300];
    let D = Math.max(1, Math.floor(maxR * 2 - 1));
    for (let i = bars.length - 1; i >= 0; i--) { if (bars[i] <= maxR * 2 - 1 && bars[i] >= maxR * 2 - 6) { D = bars[i]; break; } }
    const face = maxZ > 0 ? 0.5 : 0;
    const L = Math.ceil(face - minZ + 15);
    app._latheStock = { D, L, face, bore: s.latheBore };
    return app._latheStock;
  };

  app.getStockBox = function () {
    const s = app.settings;
    if (s.mode === 'lathe') {
      const ls = app.getLatheStock();
      const R = ls.D / 2;
      return { min: [ls.face - ls.L, -R, -R], max: [ls.face, R, R] };
    }
    if (!s.stockAuto || !app.result || !app.result.moves.length) {
      const tk = s.mode === 'laser' ? s.sheetT : s.stockT;
      return { min: [s.stockX, s.stockY, -tk], max: [s.stockX + s.stockW, s.stockY + s.stockH, 0] };
    }
    if (app._autoBox) return app._autoBox;
    const laser = s.mode === 'laser';
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity, minZ = 0;
    for (const m of app.result.moves) {
      const use = laser ? m.laser : (!m.rapid && (m.z0 < 1e-3 || m.z1 < 1e-3));
      if (!use) continue;
      minX = Math.min(minX, m.x0, m.x1); maxX = Math.max(maxX, m.x0, m.x1);
      minY = Math.min(minY, m.y0, m.y1); maxY = Math.max(maxY, m.y0, m.y1);
      minZ = Math.min(minZ, m.z0, m.z1);
    }
    if (!isFinite(minX)) {
      const b = app.result.stats.bounds;
      minX = b.min[0]; minY = b.min[1]; maxX = b.max[0]; maxY = b.max[1];
    }
    const margin = laser ? 3 : s.toolDia / 2 + 3;
    const thick = laser ? s.sheetT : s.stockT; // material thickness; cuts deeper than this go through
    app._autoBox = {
      min: [minX - margin, minY - margin, -Math.max(0.1, thick)],
      max: [maxX + margin, maxY + margin, 0]
    };
    return app._autoBox;
  };

  // ---------- editor ----------
  const ta = $('#code'), gutter = $('#gutterInner'), hl = $('#hlLine');
  const LH = 20;
  let lineCount = 1, errLines = new Set(), curLine = -1;
  let lastTool = null; // lathe tool shown last (for the tool-change notice)

  function renderGutter() {
    const top = ta.scrollTop, h = ta.clientHeight;
    const first = Math.max(0, Math.floor(top / LH) - 2);
    const last = Math.min(lineCount, Math.ceil((top + h) / LH) + 2);
    let html = '';
    for (let i = first; i < last; i++) {
      const n = i + 1;
      const cls = errLines.has(n) ? ' class="err"' : (n === curLine ? ' class="cur"' : '');
      html += '<div' + cls + '>' + n + '</div>';
    }
    gutter.innerHTML = html;
    gutter.style.transform = 'translateY(' + (first * LH - top) + 'px)';
    if (curLine > 0) {
      hl.style.display = 'block';
      hl.style.top = ((curLine - 1) * LH - top) + 'px';
    } else hl.style.display = 'none';
  }
  ta.addEventListener('scroll', renderGutter);
  let parseTimer;
  ta.addEventListener('input', () => {
    lineCount = ta.value.split('\n').length;
    renderGutter();
    clearTimeout(parseTimer);
    parseTimer = setTimeout(() => { reparse(false); save('code', ta.value.length < 3e6 ? ta.value : ''); }, 450);
  });
  function caretLine() {
    return ta.value.slice(0, ta.selectionStart).split('\n').length;
  }
  ta.addEventListener('click', () => seekToLine(caretLine()));
  ta.addEventListener('keyup', (e) => { if (e.key.startsWith('Arrow') || e.key === 'PageUp' || e.key === 'PageDown') seekToLine(caretLine()); });

  function setCode(text, name, fit) {
    ta.value = text;
    lineCount = text.split('\n').length;
    ta.scrollTop = 0;
    if (name) { app.fileName = name; $('#fileName').textContent = name; save('fileName', name); }
    save('code', text.length < 3e6 ? text : '');
    reparse(fit !== false, true);
  }

  function scrollToLine(n) {
    const y = (n - 1) * LH;
    if (y < ta.scrollTop + LH || y > ta.scrollTop + ta.clientHeight - LH * 2) {
      ta.scrollTop = Math.max(0, y - ta.clientHeight / 3);
    }
  }

  // ---------- parsing ----------
  function reparse(fit, toEnd) {
    const s = app.settings;
    const atEnd = !app.result || app.t >= app.result.totalTime - 1e-6;
    const r = s.mode === 'lathe'
      ? LatheGCode.parse(ta.value, {
        dialect: s.latheDialect, diameter: s.latheDiam, rapidRate: s.rapidRate, maxRpm: s.latheMaxRpm,
        homeX: s.latheHomeX, homeZ: s.latheHomeZ
      })
      : GCode.parse(ta.value, {
        rapidRate: s.rapidRate, defaultFeed: s.defaultFeed, laserMaxS: s.laserMaxS,
        homeZ: s.homeZ, mode: s.mode
      });
    app.result = r;
    app._autoBox = null; app._latheStock = null;
    if (app.section) clampSection();
    errLines = new Set(r.warnings.map((w) => w.line));
    renderWarnings();
    renderCmds();
    rebuildSim();
    view2d.setResult(r, fit);
    view3d.setResult(r);
    if (fit) { view3d.fit(); }
    if (toEnd || atEnd) app.t = r.totalTime; else app.t = Math.min(app.t, r.totalTime);
    renderStats();
    renderGutter();
    if (app.section) syncSectionUI();
    frame(true);
  }

  function rebuildSim() {
    const s = app.settings;
    if (s.mode === 'cnc' && s.simulate && app.result && app.result.moves.length) {
      app.heightmap = new Heightmap(app.getStockBox(), s.quality === 'fast' ? Math.min(s.simRes, 240) : s.simRes, { dia: s.toolDia, type: s.toolType, angle: s.vAngle });
    } else app.heightmap = null;
    if (s.mode === 'lathe' && s.simulate && app.result) {
      app.latheSim = LatheGCode.makeSim(app.getLatheStock(), {
        tools: LatheGCode.parseToolTable(s.latheTools), nose: s.latheNose, edge: s.latheEdge, drillD: s.latheDrill
      });
    } else app.latheSim = null;
    if (s.mode === 'laser' && s.simulate && app.result && app.result.moves.length) {
      app.laserSim = new LaserSim(app.getStockBox(), { kerf: s.kerf, watt: s.laserWatt, maxS: s.laserMaxS, thickness: s.sheetT, mat: app.getMaterial(), gridMax: s.quality === 'fast' ? 400 : 560 });
    } else app.laserSim = null;
    view3d.buildStock();
  }

  // ---------- stats / warnings ----------
  const fmt = (v, d) => (isFinite(v) ? (+v).toFixed(d === undefined ? 1 : d) : '-');
  function renderStats() {
    const r = app.result; if (!r) return;
    const st = r.stats, s = app.settings;
    const laser = s.mode === 'laser';
    const b = st.bounds, cb = st.cutBounds;
    const row = (k, v) => '<dt>' + k + '</dt><dd>' + v + '</dd>';
    if (s.mode === 'lathe') { $('#stats').innerHTML = latheStats(r, row); return; }
    let h = '<div class="sec">เวลา & ระยะทาง</div>';
    h += row('เวลาโดยประมาณ', GCode.formatTime(st.totalTime));
    h += row('ระยะงาน (ตัด/กัด)', fmt(st.cutDist) + ' mm');
    h += row('ระยะเดินเปล่า G0', fmt(st.rapidDist) + ' mm');
    if (laser) {
      h += row('ระยะที่เลเซอร์ยิง', fmt(st.laserDist) + ' mm');
      h += row('เวลาที่เลเซอร์เปิด', GCode.formatTime(st.laserTime));
      h += row('S สูงสุด', st.maxS + ' (' + fmt(st.maxS / s.laserMaxS * 100, 0) + '%)');
      h += row('พลังงานโดยประมาณ', fmt(st.laserTime * s.laserWatt * (st.maxS / s.laserMaxS || 0) / 3600, 2) + ' Wh');
      if (app.laserSim) {
        const pm = app.getMaterial();
        h += row('วัสดุ', pm.name + ' ' + s.sheetT + ' mm (เลเซอร์ ' + s.laserWatt + ' W)');
        h += row('ชิ้นที่ตัดขาด', '<span id="partsOut">-</span>');
        h += '<dt></dt><dd id="cutHint" style="color:var(--warn);font-size:12px"></dd>';
      }
    }
    if (st.dwell) h += row('หน่วงเวลา', fmt(st.dwell) + ' s');
    h += '<div class="sec">ขอบเขต</div>';
    h += row('X', fmt(b.min[0], 2) + ' → ' + fmt(b.max[0], 2));
    h += row('Y', fmt(b.min[1], 2) + ' → ' + fmt(b.max[1], 2));
    h += row('Z', fmt(b.min[2], 2) + ' → ' + fmt(b.max[2], 2));
    h += row('ขนาดงาน', fmt(cb.max[0] - cb.min[0]) + ' × ' + fmt(cb.max[1] - cb.min[1]) + ' mm');
    if (!laser) h += row('ความลึกสูงสุด', fmt(Math.min(0, cb.min[2]), 2) + ' mm');
    const sb = app.getStockBox();
    h += row(laser ? 'แผ่นวัสดุ' : 'ชิ้นงาน', fmt(sb.max[0] - sb.min[0]) + ' × ' + fmt(sb.max[1] - sb.min[1]) + ' × ' + fmt(sb.max[2] - sb.min[2]) + ' mm');
    h += '<div class="sec">โปรแกรม</div>';
    h += row('จำนวนบรรทัด', st.lines.toLocaleString());
    h += row('การเคลื่อนที่', st.moves.toLocaleString());
    h += row('อาร์ค G2/G3', st.arcs.toLocaleString());
    h += row('ฟีด', fmt(st.minF, 0) + ' – ' + fmt(st.maxF, 0) + ' mm/min');
    h += row('หน่วยในไฟล์', st.units === 'inch' ? 'นิ้ว (แปลงเป็น mm)' : 'mm');
    if (st.tools.length) h += row('ทูลที่ใช้', st.tools.map((t) => 'T' + t).join(', '));
    if (st.pauses) h += row('จุดหยุด M0/M1', st.pauses);
    if (app.heightmap) {
      h += '<div class="sec">จำลองเนื้อวัสดุ</div>';
      h += row('เนื้อวัสดุที่ถูกกัด', '<span id="volOut">-</span>');
      h += row('ชิ้นที่ตัดขาด', '<span id="partsOut">-</span>');
      h += '<dt></dt><dd id="cutHint" style="color:var(--warn);font-size:12px"></dd>';
    }
    $('#stats').innerHTML = h;
  }
  function latheStats(r, row) {
    const st = r.stats, b = st.bounds, cb = st.cutBounds, ls = app.getLatheStock();
    let h = '<div class="sec">เวลา & ระยะทาง</div>';
    h += row('เวลาโดยประมาณ', GCode.formatTime(st.totalTime));
    h += row('ระยะกลึง (G01/G02/G03)', fmt(st.cutDist - st.threadDist) + ' mm');
    h += row('ระยะเดินเปล่า G00', fmt(st.rapidDist) + ' mm');
    if (st.threadPasses) h += row('ตัดเกลียว', st.threadPasses + ' รอบ (' + fmt(st.threadDist) + ' mm)');
    if (st.dwell) h += row('หน่วงเวลา', fmt(st.dwell) + ' s');
    h += row('รอบสปินเดิลสูงสุดที่ใช้', fmt(st.maxRpmUsed, 0) + ' rpm');
    h += '<div class="sec">ขนาด</div>';
    h += row('Ø กลึงเล็กสุด', fmt(Math.max(0, cb.min[1] * 2), 2) + ' mm');
    h += row('Ø กลึงใหญ่สุด', fmt(cb.max[1] * 2, 2) + ' mm');
    h += row('ช่วง Z ที่กลึง', fmt(cb.min[0], 2) + ' → ' + fmt(cb.max[0], 2));
    h += row('ช่วง X ทั้งหมด (Ø)', fmt(b.min[1] * 2, 1) + ' → ' + fmt(b.max[1] * 2, 1));
    h += row('ชิ้นงานดิบ', 'Ø' + fmt(ls.D) + ' × ' + fmt(ls.L) + ' mm' + (ls.bore ? ' (รู Ø' + ls.bore + ')' : ''));
    h += '<div class="sec">โปรแกรม</div>';
    h += row('รูปแบบโค้ด', app.settings.latheDialect === 'fanuc' ? 'Fanuc' : 'LinuxCNC/GRBL');
    h += row('จำนวนบรรทัด', st.lines.toLocaleString());
    h += row('การเคลื่อนที่', st.moves.toLocaleString());
    h += row('อาร์ค G02/G03', st.arcs.toLocaleString());
    h += row('หน่วยในไฟล์', st.units === 'inch' ? 'นิ้ว (แปลงเป็น mm)' : 'mm');
    if (st.tools.length) h += row('ทูลที่ใช้', st.tools.map((t) => 'T' + String(t).padStart(2, '0')).join(', '));
    if (st.pauses) h += row('จุดหยุด M00/M01', st.pauses);
    if (app.latheSim) { h += '<div class="sec">จำลองเนื้อวัสดุ</div>'; h += row('เนื้อวัสดุที่ถูกกลึงออก', '<span id="volOut">-</span>'); }
    return h;
  }
  function renderWarnings() {
    const w = app.result.warnings;
    const c = $('#warnCount');
    c.textContent = w.length; c.classList.toggle('has', w.length > 0);
    $('#warns').innerHTML = w.length ? w.slice(0, 500).map((x) => '<li data-line="' + x.line + '"><b>บรรทัด ' + x.line + '</b>' + escapeHtml(x.msg) + '</li>').join('')
      : '<li class="none">✔ ไม่พบปัญหา</li>';
  }
  // ---------- command summary ("คำสั่ง" tab) and current tool ----------
  app.toolInfo = {};
  function toolLabel(t) {
    if (t === undefined || t === null) return '-';
    const i = app.toolInfo[t];
    const no = 'T' + String(t).padStart(2, '0');
    return i ? no + ' · ' + i.name + (i.comment && i.type && i.comment.indexOf(i.type) < 0 ? ' (' + i.type + ')' : '') : no;
  }
  app.toolLabel = toolLabel;
  function renderCmds() {
    const s = app.settings, mode = s.mode;
    app.toolInfo = GCodeHelp.toolNames(ta.value, mode, mode === 'lathe' ? LatheGCode.parseToolTable(s.latheTools) : null);
    if (mode === 'cnc') for (const k in app.toolInfo) { const i = app.toolInfo[k]; if (!i.comment) i.name = 'ดอกเอ็นมิล Ø' + s.toolDia; }
    const list = GCodeHelp.summarize(ta.value, mode);
    const tools = Object.values(app.toolInfo).filter((t) => t.line > 0).sort((a, b) => a.line - b.line); // only tools the program calls
    let h = '<div class="cmd-now" id="cmdNow"></div>';
    if (tools.length) {
      h += '<div><h4>' + (mode === 'lathe' ? 'มีดที่ใช้ในโปรแกรม' : 'ทูลที่ใช้ในโปรแกรม') + ' (' + tools.length + ')</h4><div class="cmd-tools" id="cmdTools">' +
        tools.map((t) => '<div data-line="' + t.line + '" data-tool="' + t.t + '"><b>T' + String(t.t).padStart(2, '0') + '</b><span>' + escapeHtml(t.name) +
          (t.comment && t.type ? '<br><small>' + escapeHtml(t.type) + '</small>' : '') + '</span><small>บรรทัด ' + t.line + '</small></div>').join('') + '</div></div>';
    }
    h += '<div><h4>คำสั่งในโปรแกรม (' + list.length + ' คำสั่ง) · แตะเพื่อไปบรรทัดแรกที่ใช้</h4><div class="cmd-list">' +
      list.map((c) => '<div class="row" data-line="' + c.line + '"><b>' + c.label + '</b><span' + (c.known ? '' : ' class="unk"') + '>' + escapeHtml(c.desc) + '</span><small>×' + c.count + ' · บ.' + c.line + '</small></div>').join('') +
      '</div></div>';
    h += '<div><h4>ตัวอักษรอื่น</h4><div class="cmd-list">' + Object.keys(GCodeHelp.WORDS).map((k) => '<b>' + k + '</b><span>' + GCodeHelp.WORDS[k] + '</span><small></small>').join('') + '</div></div>';
    $('#cmds').innerHTML = h;
    cmdNowLine = null;
    updateCmdNow(curLine, null);
  }
  let cmdNowLine = null, cmdNowTool = null;
  function updateCmdNow(ln, m) {
    const box = $('#cmdNow');
    if (!box) return;
    const tool = m ? m.tool : null;
    if (ln === cmdNowLine && tool === cmdNowTool) return;
    cmdNowLine = ln; cmdNowTool = tool;
    const text = ln > 0 ? (ta.value.split('\n')[ln - 1] || '') : '';
    const codes = text ? GCodeHelp.lineCodes(text, app.settings.mode) : [];
    const lathe = app.settings.mode === 'lathe';
    box.innerHTML = '<h4>' + (ln > 0 ? 'บรรทัดที่กำลังทำงาน (บรรทัด ' + ln + ')' : 'ยังไม่เริ่มทำงาน') + '</h4>' +
      (text ? '<code>' + escapeHtml(text.trim()) + '</code>' : '') +
      (codes.length ? '<div class="cmd-list">' + codes.map((c) => '<b>' + c.label + '</b><span>' + escapeHtml(c.desc) + '</span><small></small>').join('') + '</div>'
        : (text ? '<div class="cmd-list"><b>–</b><span>บรรทัดนี้ใช้คำสั่งเดิมต่อ (modal) หรือเป็นหมายเหตุ</span><small></small></div>' : '')) +
      (lathe && m ? '<h4 style="margin-top:8px">มีดที่กำลังใช้</h4><div style="color:var(--accent);font-weight:600">' + escapeHtml(toolLabel(m.tool)) + '</div>' : '');
    $$('#cmdTools div').forEach((d) => d.classList.toggle('cur', tool !== null && +d.dataset.tool === tool));
  }
  $('#cmds').addEventListener('click', (e) => {
    const el = e.target.closest('[data-line]'); if (!el) return;
    const n = +el.dataset.line;
    selectTab('code'); if (isNarrow()) setPanel('code');
    gotoLineInEditor(n); seekToLine(n);
  });
  $('#warns').addEventListener('click', (e) => {
    const li = e.target.closest('li[data-line]'); if (!li) return;
    const n = +li.dataset.line;
    selectTab('code'); if (isNarrow()) setPanel('code');
    gotoLineInEditor(n); seekToLine(n);
  });
  function gotoLineInEditor(n) {
    const lines = ta.value.split('\n');
    let pos = 0; for (let i = 0; i < n - 1 && i < lines.length; i++) pos += lines[i].length + 1;
    ta.focus({ preventScroll: true });
    ta.setSelectionRange(pos, pos + (lines[n - 1] || '').length);
    scrollToLine(n);
  }
  function escapeHtml(s) { return String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c])); }

  // ---------- views ----------
  const view2d = new View2D($('#c2d'), app);
  const view3d = new View3D($('#v3d'), app);
  app.view2d = view2d; app.view3d = view3d;
  app.onCursor2D = (p) => { $('#cursorPos').textContent = 'X ' + p[0].toFixed(2) + '  Y ' + p[1].toFixed(2); };

  function setView(v) {
    app.settings.view = v;
    $('#views').dataset.view = v;
    $$('#viewSeg button').forEach((b) => b.classList.toggle('on', b.dataset.view === v));
    $('#camSeg').classList.toggle('hidden', v === '2d');
    persistSettings();
    requestAnimationFrame(() => { onResize(); frame(true); });
  }
  $('#viewSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setView(b.dataset.view); });
  $('#camSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) { view3d.view(b.dataset.cam); frame(true); } });
  $('#btnFit').addEventListener('click', () => { view2d.fit(); view3d.fit(); frame(true); });
  $('#btnShot').addEventListener('click', () => {
    const v = app.settings.view === '2d' ? view2d : view3d;
    const url = (app.settings.view === '2d' || !view3d.ok) ? view2d.toPNG() : v.toPNG();
    const base = app.fileName.replace(/\.[^.]+$/, '');
    downloadDataUrl(url, base + '-' + (app.settings.view === '2d' ? '2d' : '3d') + '.png');
  });

  // options
  function bindOpt(id, key, fn) {
    const el = $(id);
    el.checked = !!app.settings[key];
    el.addEventListener('change', () => { app.settings[key] = el.checked; persistSettings(); fn && fn(); frame(true); });
  }
  bindOpt('#optRapids', 'rapids', () => { view2d.showRapids = view3d.showRapids = app.settings.rapids; view2d.invalidate(); if (app.result) view3d.setResult(app.result); });
  bindOpt('#optWidth', 'width', () => { view2d.showToolWidth = app.settings.width; view2d.invalidate(); });
  bindOpt('#optSim', 'simulate', () => { rebuildSim(); if (app.result) view3d.setResult(app.result); view2d.invalidate(); renderStats(); });
  bindOpt('#optChips', 'chipFx', () => { if (!app.settings.chipFx) view3d.clearChips(); });
  const optSep = $('#optSep');
  optSep.value = app.settings.laserSep || 'lift';
  optSep.addEventListener('change', () => { app.settings.laserSep = optSep.value; persistSettings(); frame(true); });

  // ---------- part-only view, rotation, section ----------
  const btnPart = $('#btnPartOnly');
  function applyPartOnly() {
    btnPart.classList.toggle('on', !!app.settings.partOnly);
    view3d.setPartOnly(!!app.settings.partOnly);
    view2d.invalidate();
  }
  btnPart.addEventListener('click', () => { app.settings.partOnly = !app.settings.partOnly; persistSettings(); applyPartOnly(); frame(true); });

  const btnRot = $('#btnAutoRot'), btnOrbit = $('#btnOrbitMode');
  // rotate buttons: 15 degrees per tap, repeat while held
  const STEP_PX = (15 * Math.PI / 180) / 0.008;
  $$('.rotpad button').forEach((b) => {
    const dir = b.dataset.rot;
    const step = () => {
      if (!view3d.ok) return;
      const o = view3d.orbit;
      if (dir === 'left') o.rotate(-STEP_PX, 0); else if (dir === 'right') o.rotate(STEP_PX, 0);
      else if (dir === 'up') o.rotate(0, STEP_PX); else o.rotate(0, -STEP_PX);
      o.update();
    };
    let timer = null;
    const stop = () => { clearInterval(timer); timer = null; };
    if (!window.PointerEvent) { b.addEventListener('click', step); return; }
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); step(); stop(); timer = setInterval(step, 120); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, stop));
  });
  $$('.rotpad [data-zoom]').forEach((b) => {
    const k = b.dataset.zoom === 'in' ? 1 / 1.2 : 1.2;
    let timer = null;
    const stop = () => { clearInterval(timer); timer = null; };
    if (!window.PointerEvent) { b.addEventListener('click', () => view3d.ok && view3d.orbit.zoom(k)); return; }
    b.addEventListener('pointerdown', (e) => { e.preventDefault(); if (view3d.ok) view3d.orbit.zoom(k); stop(); timer = setInterval(() => view3d.ok && view3d.orbit.zoom(k), 140); });
    ['pointerup', 'pointerleave', 'pointercancel'].forEach((ev) => b.addEventListener(ev, stop));
  });
  $('.rotpad [data-act=fit]').addEventListener('click', () => { view3d.view('iso'); frame(true); });

  // ---------- material / colour picker ----------
  const matPop = $('#matPop'), btnColor = $('#btnColor');
  function applyMaterialChange() {
    persistSettings();
    rebuildSim();
    if (app.result) view3d.setResult(app.result);
    view3d.applySection();
    view2d.invalidate();
    renderStats();
    renderMatPop();
    frame(true);
  }
  function renderMatPop() {
    const mode = app.settings.mode;
    const sel = app.settings.materials[mode];
    const cur = app.getMaterial();
    const list = $('#matList');
    list.innerHTML = '';
    Materials.FOR_MODE[mode].forEach((key) => {
      const p = Materials.LIST[key];
      const b = document.createElement('button');
      b.type = 'button';
      b.className = key === cur.key && !cur.custom ? 'on' : '';
      b.innerHTML = '<i style="background:' + p.color + '"></i>' + p.name;
      b.addEventListener('click', () => { app.settings.materials[mode] = { key, color: '' }; applyMaterialChange(); });
      list.appendChild(b);
    });
    const sw = $('#matSwatches');
    sw.innerHTML = '';
    Materials.SWATCHES.forEach((c) => {
      const i = document.createElement('i');
      i.style.background = c; i.title = c;
      if (cur.custom && cur.color.toLowerCase() === c) i.className = 'on';
      i.addEventListener('click', () => { app.settings.materials[mode] = { key: sel.key || cur.key, color: c }; applyMaterialChange(); });
      sw.appendChild(i);
    });
    $('#matColor').value = cur.color;
    $('#matHint').textContent = 'ใช้อยู่: ' + cur.name + (cur.custom ? ' (สีเอง ' + cur.color + ')' : '') + ' – หน้าตัดใช้สีเดียวกันแบบอ่อนกว่า' +
      (mode === 'laser' ? ' · วัสดุมีผลกับรอยไหม้และพลังงานที่ตัดทะลุ' : '');
  }
  $('#matColor').addEventListener('input', (e) => {
    const mode = app.settings.mode;
    app.settings.materials[mode] = { key: app.getMaterial().key, color: e.target.value };
    applyMaterialChange();
  });
  btnColor.addEventListener('click', () => {
    const open = matPop.classList.toggle('hidden') === false;
    btnColor.classList.toggle('on', open);
    if (open) renderMatPop();
  });
  $('#matClose').addEventListener('click', () => { matPop.classList.add('hidden'); btnColor.classList.remove('on'); });
  const optSoft = $('#optSoft');
  optSoft.checked = app.settings.softReflect !== false;
  optSoft.addEventListener('change', () => {
    app.settings.softReflect = optSoft.checked;
    persistSettings();
    if (view3d.ok) view3d.needsDraw = true;
    frame(true);
  });

  btnRot.addEventListener('click', () => {
    view3d.autoRotate = !view3d.autoRotate;
    btnRot.classList.toggle('on', view3d.autoRotate);
    if (view3d.autoRotate) { last = performance.now(); kick(); }
  });
  function applyOrbitMode() {
    if (!view3d.ok) return;
    const free = app.settings.orbitMode !== 'turntable';
    view3d.orbit.mode = free ? 'free' : 'turntable';
    btnOrbit.classList.toggle('on', free);
    btnOrbit.querySelector('span').textContent = free ? 'หมุนอิสระ' : 'หมุนรอบแกน';
    if (!free) { view3d.orbit.up.set(0, 0, 1); view3d.orbit.update(); }
  }
  btnOrbit.addEventListener('click', () => {
    app.settings.orbitMode = app.settings.orbitMode === 'turntable' ? 'free' : 'turntable';
    persistSettings(); applyOrbitMode(); frame(true);
    toast(app.settings.orbitMode === 'free' ? 'หมุนอิสระ: ลากหมุนได้ทุกทิศทาง พลิกดูใต้ชิ้นงานได้' : 'หมุนรอบแกน: ลากซ้าย-ขวาหมุนรอบแกนตั้ง');
  });

  app.section = {
    on: false, corner: false, path: false,
    x: { on: true, v: 0, flip: false }, y: { on: false, v: 0, flip: false }, z: { on: false, v: 0, flip: false }
  };
  const secPanel = $('#secPanel'), btnSec = $('#btnSection');
  function sectionRange(ax) {
    const b = app.getStockBox();
    const k = ax === 'x' ? 0 : ax === 'y' ? 1 : 2;
    const pad = Math.max(0.5, (b.max[k] - b.min[k]) * 0.02);
    return [b.min[k] - pad, b.max[k] + pad];
  }
  function sectionDefaults() {
    const sec = app.section, b = app.getStockBox();
    const mid = (k) => (b.min[k] + b.max[k]) / 2;
    if (app.settings.mode === 'lathe') {
      // quarter cut-away facing the viewer, through the spindle axis
      sec.x = { on: false, v: mid(0), flip: false };
      sec.y = { on: true, v: 0, flip: true };
      sec.z = { on: true, v: 0, flip: false };
      sec.corner = true; sec.path = false;
    } else {
      sec.x = { on: true, v: mid(0), flip: false };
      sec.y = { on: false, v: mid(1), flip: false };
      sec.z = { on: false, v: mid(2), flip: false };
      sec.corner = false; sec.path = false;
    }
  }
  function clampSection() {
    for (const ax of ['x', 'y', 'z']) {
      const [lo, hi] = sectionRange(ax);
      const a = app.section[ax];
      if (!(a.v >= lo && a.v <= hi)) a.v = (lo + hi) / 2;
    }
  }
  function axisLabel(ax) {
    if (app.settings.mode !== 'lathe') return ax.toUpperCase();
    return ax === 'x' ? 'Z' : ax === 'y' ? 'Y' : 'X';
  }
  function fmtSec(ax, v) {
    return app.settings.mode === 'lathe' && ax === 'z' ? 'Ø' + (v * 2).toFixed(2) : v.toFixed(2);
  }
  function syncSectionUI() {
    const sec = app.section;
    btnSec.classList.toggle('on', sec.on);
    secPanel.classList.toggle('hidden', !sec.on);
    $$('.sp-row', secPanel).forEach((row) => {
      const ax = row.dataset.axis, a = sec[ax];
      const [lo, hi] = sectionRange(ax);
      row.querySelector('.sp-on').checked = a.on;
      row.querySelector('.ax').textContent = axisLabel(ax);
      row.querySelector('.sp-val').value = Math.round((a.v - lo) / (hi - lo) * 1000);
      row.querySelector('.sp-out').textContent = fmtSec(ax, a.v);
      row.querySelector('.sp-flip').classList.toggle('on', a.flip);
      row.classList.toggle('off', !a.on);
    });
    $('#secCorner').checked = sec.corner;
    $('#secPath').checked = sec.path;
  }
  function sectionChanged() { view3d.applySection(); syncSectionUI(); frame(true); }
  // a slider drag fires many input events per frame: apply the planes and draw once per frame
  let secPending = false;
  function sectionDragRedraw() {
    if (secPending) return;
    secPending = true;
    requestAnimationFrame(() => { secPending = false; view3d.applySection(); view3d.markActive && view3d.markActive(); frame(true, true); });
  }
  btnSec.addEventListener('click', () => {
    const sec = app.section;
    sec.on = !sec.on;
    if (sec.on && !sec.inited) { sectionDefaults(); sec.inited = true; }
    clampSection();
    sectionChanged();
  });
  $('#secHide').addEventListener('click', () => { app.section.on = false; sectionChanged(); });
  $('#secTitle').addEventListener('click', () => { secPanel.classList.toggle('min'); frame(true); });
  $('#secReset').addEventListener('click', () => { sectionDefaults(); sectionChanged(); });
  $('#secCorner').addEventListener('change', (e) => { app.section.corner = e.target.checked; sectionChanged(); });
  $('#secPath').addEventListener('change', (e) => { app.section.path = e.target.checked; sectionChanged(); });
  $$('.sp-row', secPanel).forEach((row) => {
    const ax = row.dataset.axis;
    row.querySelector('.sp-on').addEventListener('change', (e) => { app.section[ax].on = e.target.checked; sectionChanged(); });
    row.querySelector('.sp-flip').addEventListener('click', () => { app.section[ax].flip = !app.section[ax].flip; sectionChanged(); });
    row.querySelector('.sp-val').addEventListener('input', (e) => {
      const [lo, hi] = sectionRange(ax);
      const a = app.section[ax];
      a.v = lo + (hi - lo) * (+e.target.value / 1000);
      if (!a.on) { a.on = true; row.querySelector('.sp-on').checked = true; row.classList.remove('off'); }
      row.querySelector('.sp-out').textContent = fmtSec(ax, a.v);
      sectionDragRedraw();
    });
  });
  app.onModeChangedSection = function () {
    // new machine type: start from that machine's default section
    if (app.section.inited) { sectionDefaults(); }
    if (app.settings.mode === 'lathe' && !app.section.inited) { app.section.on = true; sectionDefaults(); app.section.inited = true; }
    clampSection(); view3d.applySection(); syncSectionUI();
  };
  bindOpt('#optFollow', 'follow');
  view2d.showRapids = view3d.showRapids = app.settings.rapids;
  view2d.showToolWidth = app.settings.width;

  // ---------- mode / theme ----------
  function applyTheme() {
    const s = app.settings;
    document.body.classList.toggle('light', s.theme === 'light');
    document.body.classList.toggle('laser', s.mode === 'laser');
    document.body.classList.toggle('lathe', s.mode === 'lathe');
    ['cnc', 'laser', 'lathe'].forEach((m) => document.body.classList.toggle('mode-' + m, s.mode === m));
    app.theme = Object.assign({}, THEMES[s.theme] || THEMES.dark);
    if (s.mode === 'laser' && s.burnPreview) app.theme.sheet = s.theme === 'light' ? 'rgba(214,180,138,0.75)' : 'rgba(214,180,138,0.55)';
    document.querySelector('meta[name=theme-color]').content = s.theme === 'light' ? '#ffffff' : '#0f172a';
  }
  function setMode(mode, silent) {
    app.settings.mode = mode;
    $$('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === mode));
    applyTheme();
    persistSettings();
    if (!silent) { reparse(false); view3d.buildTool(); toast(modeHint(mode), 3000); }
  }
  $('#modeSeg').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b && b.dataset.mode !== app.settings.mode) switchMode(b.dataset.mode); });
  function modeHint(mode) {
    return mode === 'laser' ? 'โหมดเลเซอร์: M3/M4 + S = กำลังเลเซอร์' : mode === 'lathe' ? 'โหมดกลึง: แกน X (Ø) / Z รองรับ G71 G70 G76 แบบ Fanuc' : 'โหมด CNC: จำลองดอกกัดและเนื้อวัสดุ';
  }
  function switchMode(mode) {
    const prev = app.settings.mode;
    setMode(mode, true);
    if (!matPop.classList.contains('hidden')) renderMatPop();
    app._latheStock = null; app._autoBox = null;
    app.onModeChangedSection();
    // lathe and mill programs are not interchangeable: load an example when switching to/from lathe
    if ((prev === 'lathe') !== (mode === 'lathe')) {
      const ex = examplesFor(mode)[0];
      setCode(ex.make(), ex.name + extFor(mode));
      view3d.view('iso');
    } else reparse(false);
    view3d.buildTool();
    toast(modeHint(mode), 3000);
  }
  function examplesFor(kind) { return kind === 'lathe' ? LatheGCode.examples : Gen.examples[kind]; }
  function extFor(kind) { return kind === 'laser' ? '.gcode' : '.nc'; }

  function persistSettings() { save('settings', app.settings); }

  // ---------- playback ----------
  const scrub = $('#scrub');
  const speedSel = $('#speedSel');
  speedSel.value = String(app.settings.speed);
  speedSel.addEventListener('change', () => { app.settings.speed = +speedSel.value; persistSettings(); });
  function setPlaying(p) {
    app.playing = p;
    $('#btnPlay').innerHTML = '<svg class="ic" aria-hidden="true"><use href="#i-' + (p ? 'pause' : 'play') + '" xlink:href="#i-' + (p ? 'pause' : 'play') + '"/></svg>';
    if (p) { last = performance.now(); kick(); }
  }
  $('#btnPlay').addEventListener('click', togglePlay);
  function togglePlay() {
    if (!app.result || !app.result.moves.length) return;
    if (!app.playing && app.t >= app.result.totalTime - 1e-6) app.t = 0;
    setPlaying(!app.playing);
  }
  $('#btnStart').addEventListener('click', () => { app.t = 0; setPlaying(false); frame(true); });
  $('#btnEnd').addEventListener('click', () => { if (app.result) app.t = app.result.totalTime; setPlaying(false); frame(true); });
  $('#btnStep').addEventListener('click', () => stepLine(1));
  $('#btnStepBack').addEventListener('click', () => stepLine(-1));
  scrub.addEventListener('input', () => {
    if (!app.result) return;
    app.t = (+scrub.value / 1000) * app.result.totalTime;
    frame(true);
  });

  function stepLine(dir) {
    const r = app.result; if (!r || !r.moves.length) return;
    setPlaying(false);
    const pos = GCode.positionAtTime(r.moves, app.t);
    let i = pos.i;
    const line = r.moves[i].line;
    if (dir > 0) {
      if (pos.f < 1 - 1e-9 && r.moves[i].dur > 0) { while (i + 1 < r.moves.length && r.moves[i + 1].line === line) i++; app.t = r.moves[i].t0 + r.moves[i].dur; }
      else { i++; if (i >= r.moves.length) return; const ln = r.moves[i].line; while (i + 1 < r.moves.length && r.moves[i + 1].line === ln) i++; app.t = r.moves[i].t0 + r.moves[i].dur; }
    } else {
      while (i > 0 && r.moves[i].line === line) i--;
      if (i === 0 && r.moves[0].line === line) app.t = 0;
      else { app.t = r.moves[i].t0 + r.moves[i].dur; }
    }
    frame(true);
  }
  function seekToLine(n) {
    const r = app.result; if (!r || !r.moves.length) return;
    let idx = -1;
    for (let k = n; k < r.lineToMove.length && k < n + 2000; k++) { if (r.lineToMove[k] >= 0) { idx = r.lineToMove[k]; break; } }
    if (idx < 0) return;
    let j = idx; const ln = r.moves[idx].line;
    while (j + 1 < r.moves.length && r.moves[j + 1].line === ln) j++;
    app.t = r.moves[j].t0 + r.moves[j].dur;
    setPlaying(false);
    frame(true, true);
  }

  let last = performance.now();
  let lastHmUpdate = 0;
  let rafPending = false;
  function kick() { if (!rafPending) { rafPending = true; requestAnimationFrame(loop); } }
  // Views call this after the user rotates, zooms or pans. When the playback loop is not
  // running nothing else would redraw, so draw one frame on the next animation frame.
  let redrawPending = false;
  app.requestRedraw = function () {
    if (redrawPending) return;
    redrawPending = true;
    requestAnimationFrame(() => {
      redrawPending = false;
      if (!rafPending && app.result) frame(false, true);
    });
  };
  function loop(now) {
    rafPending = false;
    const dt = Math.min(0.1, (now - last) / 1000); last = now;
    if (app.playing && app.result) {
      app.t += dt * app.settings.speed;
      if (app.t >= app.result.totalTime) { app.t = app.result.totalTime; setPlaying(false); }
    }
    if (view3d.autoRotate && view3d.ok && app.settings.view !== '2d' && view3d.orbit.pointers.size === 0) {
      const axis = app.settings.mode === 'lathe' ? new THREE.Vector3(1, 0, 0) : new THREE.Vector3(0, 0, 1);
      view3d.orbit.spin(axis, dt * 0.5);
    }
    frame(false);
    if (app.playing || app.needCarve || view3d.autoRotate) kick();
  }

  function frame(force, noScroll) {
    const r = app.result;
    if (!r) return;
    const pos = r.moves.length ? GCode.positionAtTime(r.moves, app.t) : { i: -1, x: 0, y: 0, z: 0, f: 1 };
    const atEnd = app.t >= r.totalTime - 1e-9;
    if (atEnd && pos.i >= 0) pos.i = r.moves.length - 1, pos.f = 1;
    const doneIdx = atEnd ? r.moves.length : pos.i;
    // heightmap carving (budgeted)
    if (app.heightmap) {
      const finished = app.heightmap.carveTo(r.moves, doneIdx, atEnd ? null : pos, 8);
      app.needCarve = !finished;
      const now = performance.now();
      if (finished || now - lastHmUpdate > 120) { view3d.updateHeightmapMesh(); lastHmUpdate = now; }
      if (!finished) kick();
      if (finished) { const v = $('#volOut'); if (v) v.textContent = (app.heightmap.volumeRemoved() / 1000).toFixed(2) + ' cm³'; }
      // when the job is complete, pieces cut free by the end mill come out of the stock
      const hm = app.heightmap;
      let sep = null;
      if (finished && atEnd && app.settings.laserSep !== 'inplace') {
        if (hm.classify().count > 0) sep = app.settings.laserSep;
      }
      app.cncSeparated = sep;
      view3d.setCncSeparated(sep);
      if (finished && atEnd && hm.statVersion !== hm.version) {
        hm.statVersion = hm.version;
        const pc = hm.classify();
        let minH = hm.top; for (let k = 0; k < hm.h.length; k++) if (hm.h[k] < minH) minH = hm.h[k];
        const deep = hm.top - minH, thick = hm.top - hm.bottom;
        const v = $('#partsOut'), hint = $('#cutHint');
        if (v) v.textContent = pc.through ? pc.count + ' ชิ้น' + (pc.slugs ? ' (+ เศษในรู ' + pc.slugs + ')' : '') : 'ยังไม่ทะลุ';
        let msg = '';
        if (!pc.through) msg = 'กัดลึกสุด ' + deep.toFixed(2) + ' จากความหนา ' + thick.toFixed(2) + ' mm – ยังไม่ทะลุ';
        else if (!pc.count) msg = 'กัดทะลุแล้ว แต่ชิ้นงานยังยึดกับแผ่น (มีแท็บ หรือรอบตัดยังไม่ครบ)';
        if (hint) hint.textContent = msg;
        if (pc.through && !pc.count) toast(msg + ' – ตัดแท็บออกเองหลังกัดเสร็จ', 5000);
        else if (pc.count) toast('ตัดขาด ' + pc.count + ' ชิ้น' + (sep === 'lift' ? ' – ชิ้นงานหลุดออกจากแผ่นแล้ว' : ''), 3000);
      }
    } else if (app.latheSim) {
      const finished = app.latheSim.carveTo(r.moves, doneIdx, atEnd ? null : pos, 8);
      app.needCarve = !finished;
      const now = performance.now();
      if (finished || now - lastHmUpdate > 120) { view3d.updateLatheMesh(); lastHmUpdate = now; }
      if (!finished) kick();
      if (finished) { const v = $('#volOut'); if (v) v.textContent = (app.latheSim.volumeRemoved() / 1000).toFixed(2) + ' cm³'; }
    } else if (app.laserSim) {
      const sim = app.laserSim;
      const finished = sim.carveTo(r.moves, doneIdx, atEnd ? null : pos, 8);
      app.needCarve = !finished;
      const now = performance.now();
      if (!finished) kick();
      // when the job is complete, cut-free pieces come out of the sheet
      let sep = null;
      if (finished && atEnd && app.settings.laserSep !== 'inplace') {
        const pc = sim.classify();
        if (pc.count > 0) sep = app.settings.laserSep;
      }
      app.laserSeparated = sep;
      view3d.setLaserSeparated(sep);
      if (finished || now - lastHmUpdate > 200) { view3d.updateLaserMesh(); lastHmUpdate = now; }
      if (finished && atEnd && sim.statVersion !== sim.version) {
        sim.statVersion = sim.version;
        let thr = 0; const E = sim.E, lim = sim.cutLimit;
        for (let i = 0; i < E.length; i++) if (E[i] >= lim) thr++;
        const n = sim.classify().count;
        const v = $('#partsOut'), hint = $('#cutHint');
        if (v) v.textContent = thr ? n + ' ชิ้น' : 'ยังไม่ทะลุ';
        const need = 'ต้องใช้พลังงาน ≥ ' + lim.toFixed(1) + ' J/mm (= กำลังจริง W × 60 ÷ ความเร็ว F × จำนวนรอบ)';
        if (hint) hint.textContent = thr ? (n ? '' : 'ตัดทะลุบางส่วน แต่ยังไม่มีชิ้นที่ขาดออกครบรอบ') : need;
        if (!thr) {
          let maxE = 0; for (let i = 0; i < E.length; i++) if (E[i] > maxE) maxE = E[i];
          toast('เลเซอร์ยังตัดไม่ทะลุ ' + app.getMaterial().name + ' ' + app.settings.sheetT + ' mm: ได้ ' + maxE.toFixed(1) + ' / ' + need +
            ' – เพิ่มกำลัง/จำนวนรอบ ลดความเร็ว หรือตรวจ "กำลังเลเซอร์ (วัตต์)" และ "ค่า S สูงสุด" ในตั้งค่า', 7000);
        } else if (!n) toast('ตัดทะลุแล้วแต่ยังไม่มีชิ้นที่ขาดครบรอบ – เส้นตัดอาจยังไม่ปิด', 5000);
      }
    } else app.needCarve = false;
    const vis2 = app.settings.view !== '3d', vis3 = app.settings.view !== '2d';
    const drawPos = Object.assign({}, pos, { i: atEnd ? r.moves.length : pos.i });
    if (vis2) view2d.draw(atEnd ? Object.assign({}, pos, { i: r.moves.length, f: 0 }) : drawPos);
    if (vis3) { view3d.update(atEnd ? Object.assign({}, pos, { i: r.moves.length - 1, f: 1 }) : pos); if (atEnd) view3d.done && view3d.done.geometry.setDrawRange(0, r.moves.length * 2); view3d.render(); }
    // UI
    scrub.value = r.totalTime > 0 ? Math.round(app.t / r.totalTime * 1000) : 1000;
    $('#timeLbl').textContent = GCode.formatTime(app.t) + ' / ' + GCode.formatTime(r.totalTime);
    const m = pos.i >= 0 ? r.moves[pos.i] : null;
    renderDRO(pos, m);
    const ln = m ? m.line : -1;
    updateCmdNow(ln, m);
    if (m && app.settings.mode === 'lathe') {
      if (app.playing && lastTool !== null && m.tool !== lastTool) toast('เปลี่ยนมีด → ' + toolLabel(m.tool), 2600);
      lastTool = m.tool;
    }
    if (ln !== curLine) {
      curLine = ln;
      if (app.settings.follow && !noScroll && ln > 0 && (app.playing || force)) scrollToLine(ln);
      renderGutter();
    }
  }
  app.frame = frame;

  function renderDRO(pos, m) {
    const s = app.settings;
    const laser = s.mode === 'laser';
    let state = 'idle', label = 'หยุด';
    if (m) {
      if (m.dwell) { state = 'idle'; label = 'หน่วงเวลา'; }
      else if (m.rapid) { state = 'rapid'; label = 'G0 เดินเปล่า'; }
      else if (laser) { state = m.laser ? 'laser' : 'idle'; label = m.laser ? 'เลเซอร์เปิด ' + Math.round(m.power * 100) + '%' : 'เลเซอร์ปิด (G1)'; }
      else { state = 'cut'; label = m.arc ? 'G2/G3 อาร์ค' : 'G1 กัดงาน'; }
    }
    const d = (v) => (v >= 0 ? ' ' : '') + v.toFixed(3);
    if (s.mode === 'lathe') {
      let st2 = 'idle', lb = 'หยุด';
      if (m) {
        if (m.dwell) lb = 'หน่วงเวลา';
        else if (m.rapid) { st2 = 'rapid'; lb = 'G00 เดินเปล่า'; }
        else if (m.thread) { st2 = 'laser'; lb = 'ตัดเกลียว'; }
        else { st2 = 'cut'; lb = m.arc ? 'G02/G03 กลึงโค้ง' : 'G01 กลึง'; }
      }
      const f = m && !m.rapid && !m.dwell ? (m.perRev ? (+m.fRaw).toFixed(3) + ' /rev' : Math.round(m.fRaw) + ' /min') : '-';
      $('#dro').innerHTML = '<span class="st ' + st2 + '">' + lb + '</span>' +
        '<span class="toolrow" title="มีดที่กำลังใช้">' + (m ? escapeHtml(toolLabel(m.tool)) : 'มีด: -') + '</span>' +
        '<b>X</b><span>' + d(pos.y * 2) + '</span>' +
        '<b>Z</b><span>' + d(pos.x) + '</span>' +
        '<b>F</b><span>' + f + '</span>' +
        '<b>S</b><span>' + (m ? Math.round(m.rpm) + ' rpm' + (m.css ? ' (G96 ' + m.vc + ')' : '') : '-') + '</span>' +
        '<b>บรรทัด</b><span>' + (m ? m.line : '-') + '</span>';
      return;
    }
    $('#dro').innerHTML =
      '<span class="st ' + state + '">' + label + '</span>' +
      '<b>X</b><span>' + d(pos.x) + '</span>' +
      '<b>Y</b><span>' + d(pos.y) + '</span>' +
      '<b>Z</b><span>' + d(pos.z) + '</span>' +
      '<b>F</b><span>' + (m && !m.rapid ? Math.round(m.feed) : '-') + '</span>' +
      '<b>S</b><span>' + (m ? m.s : 0) + (m && m.spindle !== 5 ? (m.spindle === 4 ? ' M4' : ' M3') : ' M5') + '</span>' +
      '<b>บรรทัด</b><span>' + (m ? m.line : '-') + '</span>';
  }

  // ---------- resize ----------
  function onResize() { view2d.resize(); view3d.resize(); renderGutter(); frame(true); }
  window.addEventListener('resize', () => { clearTimeout(onResize.t); onResize.t = setTimeout(onResize, 80); });
  if (window.ResizeObserver) new ResizeObserver(() => { clearTimeout(onResize.t); onResize.t = setTimeout(onResize, 50); }).observe($('#views'));

  // ---------- side tabs / mobile panels ----------
  function selectTab(name) {
    $$('#sideTabs button').forEach((b) => b.classList.toggle('on', b.dataset.tab === name));
    $$('.tabpane').forEach((p) => p.classList.toggle('on', p.dataset.pane === name));
    if (name === 'code') requestAnimationFrame(renderGutter);
  }
  $('#sideTabs').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) selectTab(b.dataset.tab); });
  const isNarrow = () => window.matchMedia('(max-width: 860px)').matches;
  function setPanel(p) {
    $('#main').dataset.panel = p;
    $$('#mobnav button').forEach((b) => b.classList.toggle('on', b.dataset.panel === p));
    if (p === 'code') selectTab('code');
    if (p === 'info') selectTab('stats');
    if (p === 'view') requestAnimationFrame(onResize);
  }
  $('#mobnav').addEventListener('click', (e) => { const b = e.target.closest('button'); if (b) setPanel(b.dataset.panel); });

  // ---------- files ----------
  const fileInput = $('#fileInput');
  const isIOS = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
  if (isIOS) { fileInput.removeAttribute('accept'); const sv = document.querySelector('#genForm input[name=svgFile]'); if (sv) sv.removeAttribute('accept'); }
  $('#btnOpen').addEventListener('click', () => { fileInput.value = ''; fileInput.click(); });
  fileInput.addEventListener('change', () => { const f = fileInput.files[0]; if (f) openFile(f); });
  function openFile(f) {
    const rd = new FileReader();
    rd.onload = () => {
      const text = String(rd.result);
      if (/\.svg$/i.test(f.name) || /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*<svg/i.test(text.slice(0, 2000))) {
        pendingSvg = { name: f.name, text };
        openGenerator('svg');
        return;
      }
      setCode(text, f.name);
      setPlaying(false);
      toast('เปิดไฟล์ ' + f.name + ' (' + app.result.stats.lines.toLocaleString() + ' บรรทัด)');
    };
    rd.onerror = () => toast('อ่านไฟล์ไม่สำเร็จ');
    rd.readAsText(f);
  }
  // drag & drop
  let dragDepth = 0;
  window.addEventListener('dragenter', (e) => { e.preventDefault(); dragDepth++; document.body.classList.add('dropzone'); });
  window.addEventListener('dragleave', () => { if (--dragDepth <= 0) { dragDepth = 0; document.body.classList.remove('dropzone'); } });
  window.addEventListener('dragover', (e) => e.preventDefault());
  window.addEventListener('drop', (e) => {
    e.preventDefault(); dragDepth = 0; document.body.classList.remove('dropzone');
    const f = e.dataTransfer.files && e.dataTransfer.files[0]; if (f) openFile(f);
  });

  // Inside a claude.ai artifact page, files are saved through the platform's downloads capability.
  let hostDownloads = null;
  const inHost = !!(window.claude && typeof window.claude.use === 'function');
  if (inHost) { try { window.claude.use('downloads').then((d) => { hostDownloads = d; }).catch(() => {}); } catch (e) { /* not available */ } }
  const HOST_EXT = ['txt', 'json', 'png', 'svg', 'html', 'csv'];
  function hostSave(name, data, what) {
    const ext = (name.split('.').pop() || '').toLowerCase();
    const filename = HOST_EXT.includes(ext) ? name : name + '.txt'; // .nc/.gcode are saved as text files
    hostDownloads.save({ filename, data }).then(() => {
      toast('บันทึก ' + filename + ' แล้ว' + (filename !== name ? ' (เปลี่ยนนามสกุลกลับเป็น .' + ext + ' ก่อนส่งเข้าเครื่อง)' : ''), 4000);
    }).catch((e) => {
      const c = e && e.code;
      if (c === 'declined') return;
      if (what === 'text') copyText(data, 'บันทึกไฟล์ไม่ได้ในหน้านี้ – คัดลอกโค้ดไว้ในคลิปบอร์ดแทนแล้ว');
      else toast('บันทึกไฟล์ไม่ได้ในหน้านี้ (' + (c || 'unavailable') + ')', 4000);
    });
  }
  function copyText(text, okMsg) {
    try {
      navigator.clipboard.writeText(text).then(() => toast(okMsg || 'คัดลอกแล้ว', 4000), () => toast('บันทึก/คัดลอกไม่ได้ – เลือกข้อความในช่องโค้ดแล้วคัดลอกเอง', 5000));
    } catch (e) { toast('บันทึก/คัดลอกไม่ได้ – เลือกข้อความในช่องโค้ดแล้วคัดลอกเอง', 5000); }
  }
  function downloadText(text, name, mime) {
    if (isAndroid && window.AndroidBridge.saveFile) { window.AndroidBridge.saveFile(name, text, mime || 'text/plain'); return; }
    if (hostDownloads) { hostSave(name, text, 'text'); return; }
    if (inHost) { copyText(text, 'หน้านี้บันทึกไฟล์ไม่ได้ – คัดลอกโค้ดไว้ในคลิปบอร์ดแล้ว'); return; }
    const blob = new Blob([text], { type: mime || 'text/plain' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function downloadDataUrl(url, name) {
    if (isAndroid && window.AndroidBridge.saveBase64) { window.AndroidBridge.saveBase64(name, url.split(',')[1], 'image/png'); return; }
    if (hostDownloads || inHost) {
      if (!hostDownloads) { toast('หน้านี้บันทึกภาพไม่ได้', 3000); return; }
      const bin = atob(url.split(',')[1]); const buf = new Uint8Array(bin.length);
      for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
      hostSave(name, buf, 'image');
      return;
    }
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
  }
  $('#btnSave').addEventListener('click', () => {
    let name = app.fileName || 'program.nc';
    if (!/\.[a-z0-9]+$/i.test(name)) name += app.settings.mode === 'laser' ? '.gcode' : '.nc';
    downloadText(ta.value, name);
  });
  function askConfirm(msg) {
    return new Promise((resolve) => {
      const d = $('#dlgConfirm');
      $('#confirmMsg').textContent = msg;
      const done = () => { d.removeEventListener('close', done); resolve(d.returnValue === 'ok'); };
      d.addEventListener('close', done);
      d.returnValue = '';
      d.showModal();
    });
  }
  $('#btnNew').addEventListener('click', () => {
    (ta.value.trim() ? askConfirm('ล้างโค้ดปัจจุบันและเริ่มไฟล์ใหม่?') : Promise.resolve(true)).then((ok) => {
      if (!ok) return;
      const laser = app.settings.mode === 'laser', lathe = app.settings.mode === 'lathe';
      setCode(lathe ? 'O0100 (งานกลึงใหม่)\nG21 G99\nG28 U0 W0\nT0101\nG50 S2500\nG96 S180 M03\nG00 X52 Z2\n'
        : laser ? '; งานเลเซอร์ใหม่\nG21 G90\nM4 S0\nG0 X0 Y0\n' : '(งาน CNC ใหม่)\nG21 G90 G17\nS10000 M3\nG0 Z5\n', laser ? 'ใหม่.gcode' : 'ใหม่.nc');
      selectTab('code'); if (isNarrow()) setPanel('code');
      ta.focus();
    });
  });

  // ---------- examples ----------
  function fillExamples() {
    for (const kind of ['cnc', 'laser', 'lathe']) {
      const host = $(kind === 'cnc' ? '#exCnc' : kind === 'laser' ? '#exLaser' : '#exLathe');
      host.innerHTML = '';
      examplesFor(kind).forEach((ex) => {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = ex.name;
        b.addEventListener('click', () => {
          $('#dlgExamples').close();
          if (app.settings.mode !== kind) setMode(kind, true);
          if (ex.tool) Object.assign(app.settings, ex.tool);
          else if (kind === 'cnc' && app.settings.toolType === 'ball' && !ex.tool) { app.settings.toolType = 'flat'; app.settings.toolDia = 6; }
          persistSettings();
          view3d.buildTool();
          setCode(ex.make(), ex.name + extFor(kind));
          view3d.view('iso');
          app.t = 0; setPlaying(true);
          if (isNarrow()) setPanel('view');
        });
        host.appendChild(b);
      });
    }
  }
  $('#btnExamples').addEventListener('click', () => { fillExamples(); $('#dlgExamples').showModal(); });

  // ---------- command guide (all commands with how to write them, plus how to use the app) ----------
  let helpTab = null;
  function renderHelp() {
    const list = $('#helpList'), q = $('#helpSearch').value.trim().toLowerCase();
    const onlyUsed = $('#helpUsed').checked;
    $$('#helpSeg button').forEach((b) => b.classList.toggle('on', b.dataset.h === helpTab));
    $('#helpUsed').parentElement.classList.toggle('hidden', helpTab === 'app');
    if (helpTab === 'app') {
      list.innerHTML = GCodeHelp.APP_HOWTO.filter((r) => !q || (r[0] + r[1]).toLowerCase().includes(q))
        .map((r) => '<div class="help-item"><b>' + escapeHtml(r[0]) + '</b><p>' + escapeHtml(r[1]) + '</p></div>').join('') || '<p class="hint">ไม่พบ</p>';
      return;
    }
    const used = helpTab === app.settings.mode ? GCodeHelp.usedCodes(ta.value) : {};
    const count = (code) => { let n = 0; for (const k in used) if (GCodeHelp.covers(code, k)) n += used[k]; return n; };
    const rows = GCodeHelp.BY_MODE[helpTab].filter((r) => (!q || r.join(' ').toLowerCase().includes(q)) && (!onlyUsed || count(r[0]) > 0));
    let h = '';
    if (helpTab === 'lathe' && app.settings.mode === 'lathe' && !q) {
      const tl = Object.values(app.toolInfo || {}).filter((t) => t.line);
      if (tl.length) h += '<div class="help-tools"><b>มีดในโปรแกรมนี้</b>' + tl.map((t) => '<span>' + escapeHtml(toolLabel(t.t)) + '</span>').join('') + '</div>';
    }
    h += rows.map((r) => {
      const n = count(r[0]);
      return '<div class="help-item' + (n ? ' used' : '') + '"><div class="help-head"><code>' + escapeHtml(r[0]) + '</code><span>' + escapeHtml(r[1]) + '</span>' +
        (n ? '<em>ใช้ในโปรแกรมนี้ ' + n + ' ครั้ง</em>' : '') + '</div>' +
        '<div class="help-use"><i>รูปแบบ</i><pre>' + escapeHtml(r[2]) + '</pre><i>ตัวอย่าง</i><pre>' + escapeHtml(r[3]) + '</pre></div></div>';
    }).join('');
    list.innerHTML = h || '<p class="hint">ไม่พบคำสั่ง</p>';
  }
  $('#btnHelp').addEventListener('click', () => {
    helpTab = app.settings.mode;
    $('#helpSearch').value = '';
    renderHelp();
    $('#dlgHelp').showModal();
  });
  $('#helpSeg').addEventListener('click', (e) => { const b = e.target.closest('button[data-h]'); if (b) { helpTab = b.dataset.h; renderHelp(); } });
  $('#helpSearch').addEventListener('input', renderHelp);
  $('#helpSearch').addEventListener('keydown', (e) => { if (e.key === 'Enter') e.preventDefault(); });
  $('#helpUsed').addEventListener('change', renderHelp);

  // ---------- settings dialog ----------
  const dlgS = $('#dlgSettings');
  $('#btnSettings').addEventListener('click', () => {
    const f = dlgS.querySelector('form');
    for (const el of f.elements) {
      if (!el.name || !(el.name in app.settings)) continue;
      if (el.type === 'checkbox') el.checked = !!app.settings[el.name]; else el.value = app.settings[el.name];
    }
    dlgS.showModal();
  });
  dlgS.addEventListener('close', () => {
    if (dlgS.returnValue !== 'ok') return;
    const f = dlgS.querySelector('form');
    for (const el of f.elements) {
      if (!el.name || !(el.name in DEFAULTS)) continue;
      const fs = el.closest('fieldset');
      if (fs && getComputedStyle(fs).display === 'none') continue;
      if (el.type === 'checkbox') app.settings[el.name] = el.checked;
      else if (typeof DEFAULTS[el.name] === 'number') { const v = parseFloat(el.value); if (isFinite(v)) app.settings[el.name] = v; }
      else app.settings[el.name] = el.value;
    }
    persistSettings();
    applyTheme();
    if (view3d.ok) view3d.applyQuality();
    view3d.buildTool();
    reparse(true);
    toast('บันทึกการตั้งค่าแล้ว');
  });

  // ---------- generator ----------
  const dlgG = $('#dlgGen'), gf = $('#genForm');
  let pendingSvg = null;
  function genShow() {
    const shape = gf.elements.shape.value;
    $$('[data-show]', gf).forEach((el) => { el.classList.toggle('hidden', !el.dataset.show.split(' ').includes(shape)); });
  }
  gf.elements.shape.addEventListener('change', genShow);
  gf.elements.svgFile.addEventListener('change', () => {
    const f = gf.elements.svgFile.files[0]; if (!f) return;
    const rd = new FileReader();
    rd.onload = () => { pendingSvg = { name: f.name, text: String(rd.result) }; svgInfo(); };
    rd.readAsText(f);
  });
  function svgInfo() {
    const el = $('#svgInfo');
    if (!pendingSvg) { el.textContent = 'เลือกไฟล์ SVG (รองรับ path, rect, circle, ellipse, line, polyline, polygon)'; return; }
    try {
      const r = Gen.svgToPolys(pendingSvg.text, {});
      el.textContent = '📐 ' + pendingSvg.name + ': ' + r.polys.length + ' เส้น, ขนาดเดิม ' + r.width.toFixed(1) + ' × ' + r.height.toFixed(1) + ' mm';
    } catch (e) { el.textContent = '⚠️ ' + e.message; }
  }
  function openGenerator(shape) {
    $('#genModeLbl').textContent = app.settings.mode === 'laser' ? 'เลเซอร์' : app.settings.mode === 'lathe' ? 'กลึง (Fanuc)' : 'CNC (ดอก D' + app.settings.toolDia + ')';
    if (shape) gf.elements.shape.value = shape;
    genShow(); svgInfo();
    dlgG.showModal();
  }
  $('#btnGen').addEventListener('click', () => openGenerator());
  dlgG.addEventListener('close', () => {
    const rv = dlgG.returnValue;
    if (rv !== 'ok' && rv !== 'append') return;
    try {
      const code = generate();
      if (!code) return;
      if (rv === 'append' && ta.value.trim()) {
        const base = ta.value.replace(/^\s*M(2|30)\b.*$/gim, '; $&  (ปิดไว้เพื่อต่อท้าย)');
        setCode(base.replace(/\s*$/, '\n') + code, app.fileName, true);
      } else if (app.settings.mode === 'lathe') setCode(code, 'เพลาขั้นบันได.nc');
      else setCode(code, (gf.elements.shape.value === 'svg' && pendingSvg ? pendingSvg.name.replace(/\.svg$/i, '') : 'shape-' + gf.elements.shape.value) + (app.settings.mode === 'laser' ? '.gcode' : '.nc'));
      app.t = 0; setPlaying(true);
      if (isNarrow()) setPanel('view');
      toast('สร้าง G-code แล้ว ' + app.result.stats.lines + ' บรรทัด');
    } catch (e) { toast('สร้างไม่สำเร็จ: ' + e.message, 4000); }
  });

  function generate() {
    const E = gf.elements;
    const num = (n) => parseFloat(E[n].value) || 0;
    if (app.settings.mode === 'lathe') {
      const segs = E.lSegs.value.split(/\n+/).map((l) => l.trim().split(/[\s,xX×]+/).map(parseFloat)).filter((a) => a.length >= 2 && a[0] > 0 && a[1] > 0);
      if (!segs.length) { toast('กรอกขั้นของเพลาอย่างน้อย 1 ขั้น เช่น "20 15"'); return null; }
      const D = num('lStockD');
      if (segs.some((sg) => sg[0] > D)) { toast('มีขั้นที่ใหญ่กว่าชิ้นงานดิบ Ø' + D); return null; }
      return LatheGCode.shaftProgram({
        stockD: D, segs, chamfer: num('lChamfer'), doc: num('lDoc'), allowX: num('lAllowX'), allowZ: num('lAllowZ'),
        roughFeed: num('lRough'), finFeed: num('lFin'), css: num('lCss'), maxRpm: num('lMaxRpm'),
        face: E.lFace.checked, faceStock: 0.5, part: E.lPart.checked, partW: num('lPartW')
      });
    }
    const shape = E.shape.value;
    const ox = num('ox'), oy = num('oy');
    let polys;
    const d = num('d'), r = d / 2;
    switch (shape) {
      case 'rect': polys = [Gen.rectPoly(ox, oy, num('w'), num('h'), num('r'))]; break;
      case 'circle': polys = [Gen.circlePoly(ox + r, oy + r, r)]; break;
      case 'polygon': polys = [Gen.polygonPoly(ox + r, oy + r, r, Math.max(3, num('sides') | 0))]; break;
      case 'star': polys = [Gen.starPoly(ox + r, oy + r, r, Math.max(3, num('points') | 0), 0.45)]; break;
      case 'heart': polys = [Gen.heartPoly(ox + r, oy + r, d)]; break;
      case 'gear': polys = [Gen.gearPoly(ox + r, oy + r, r, Math.max(4, num('teeth') | 0)), Gen.circlePoly(ox + r, oy + r, Math.max(1, r * 0.15))]; break;
      case 'svg':
        if (!pendingSvg) { toast('ยังไม่ได้เลือกไฟล์ SVG'); return null; }
        polys = Gen.svgToPolys(pendingSvg.text, { targetWidth: num('svgW'), originX: ox, originY: oy }).polys;
        break;
    }
    const s = app.settings;
    if (s.mode === 'laser') {
      const op = E.lop.value;
      let cuts = Gen.insideFirst(Gen.orderPaths(polys));
      if (E.kerfComp.checked) cuts = cuts.map((p) => Gen.offsetPoly(p, s.kerf / 2));
      const fills = op === 'fill' || op === 'both' ? Gen.hatch(polys, Math.max(0.02, num('interval')), num('angle')) : [];
      const line = op === 'line';
      return Gen.laserGcode({
        name: shape === 'svg' ? 'SVG: ' + pendingSvg.name : 'รูป ' + shape,
        cuts: op === 'fill' ? [] : cuts, fills,
        power: line ? num('fillPower') : num('power'), speed: line ? num('fillSpeed') : num('speed'),
        passes: line ? 1 : num('passes'), zStep: num('zStep'),
        fillPower: num('fillPower'), fillSpeed: num('fillSpeed'),
        maxS: s.laserMaxS, dynamic: E.dyn.value === '1', air: E.air.checked
      });
    }
    const op = E.cop.value;
    const tr = s.toolDia / 2;
    const job = {
      name: shape === 'svg' ? 'SVG: ' + pendingSvg.name : 'รูป ' + shape,
      depth: num('depth'), stepDown: num('stepDown'), feed: num('feed'), plunge: num('plunge'),
      rpm: num('rpm'), safeZ: num('safeZ'), toolDia: s.toolDia, tabs: E.tabs.checked, profiles: [], pockets: []
    };
    const ordered = Gen.insideFirst(polys);
    if (op === 'pocket') {
      for (const p of ordered) {
        if (!Gen.isClosed(p)) { job.profiles.push(p); continue; }
        const rings = Gen.pocketPolys(p, s.toolDia, Math.max(0.05, num('stepover') / 100));
        if (rings.length) job.pockets.push({ polys: rings });
      }
      job.tabs = false;
    } else {
      const off = op === 'outside' ? tr : op === 'inside' ? -tr : 0;
      job.profiles = ordered.map((p) => Gen.offsetPoly(p, off));
    }
    return Gen.cncGcode(job);
  }

  // ---------- keyboard ----------
  window.addEventListener('keydown', (e) => {
    if (e.target === ta || /INPUT|SELECT|TEXTAREA/.test(e.target.tagName) || document.querySelector('dialog[open]')) {
      if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); $('#btnSave').click(); }
      return;
    }
    if (e.key === ' ') { e.preventDefault(); togglePlay(); }
    else if (e.key === 'ArrowRight') stepLine(1);
    else if (e.key === 'ArrowLeft') stepLine(-1);
    else if (e.key === 'Home') $('#btnStart').click();
    else if (e.key === 'End') $('#btnEnd').click();
    else if (e.key === 'f') $('#btnFit').click();
    else if ((e.ctrlKey || e.metaKey) && e.key === 'o') { e.preventDefault(); $('#btnOpen').click(); }
    else if ((e.ctrlKey || e.metaKey) && e.key === 's') { e.preventDefault(); $('#btnSave').click(); }
  });

  // ---------- PWA install / offline ----------
  let deferredPrompt = null;
  window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); deferredPrompt = e; $('#btnInstall').classList.remove('hidden'); });
  $('#btnInstall').addEventListener('click', () => {
    if (!deferredPrompt) return;
    deferredPrompt.prompt();
    Promise.resolve(deferredPrompt.userChoice).then(() => { deferredPrompt = null; $('#btnInstall').classList.add('hidden'); });
  });
  try {
    if (!inHost && 'serviceWorker' in navigator && /^https?:$/.test(location.protocol) && !isAndroid) {
      navigator.serviceWorker.register('sw.js').catch(() => { /* offline cache unavailable */ });
    }
  } catch (e) { /* sandboxed page: no offline cache */ }

  // Android bridge callback for files opened via intent
  window.__openFromAndroid = function (name, text) { setCode(text, name); setPlaying(false); toast('เปิดไฟล์ ' + name); };

  // ---------- start ----------
  applyTheme();
  setMode(app.settings.mode, true);
  setView(app.settings.view);
  if (isNarrow()) setPanel('view');
  const saved = load('code', '');
  const savedName = load('fileName', null);
  if (saved && saved.trim()) setCode(saved, savedName || app.fileName);
  else {
    const ex = examplesFor(app.settings.mode)[0];
    setCode(ex.make(), ex.name + extFor(app.settings.mode));
  }
  if (!view3d.ok) {
    // no WebGL on this device: run in 2D
    if (app.settings.view !== '2d') { app.settings.view = '2d'; setView('2d'); }
    setTimeout(() => toast('อุปกรณ์นี้เปิดภาพ 3D ไม่ได้ – แสดงแบบ 2D', 5000), 600);
  }
  applyOrbitMode();
  applyPartOnly();
  if (app.settings.mode === 'lathe') app.onModeChangedSection();
  view3d.view('iso');
  frame(true);
  app.started = true;
})();
