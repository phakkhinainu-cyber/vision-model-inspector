/* Workpiece materials: colours for the part and its cut faces, how shiny it
 * is, and for laser work how it chars and how much energy cuts through.
 *   engE : line energy (J/mm) that gives a clearly visible engrave mark
 *   cutE : line energy (J/mm) needed per mm of thickness to cut through
 */
(function (global) {
  'use strict';

  const LIST = {
    steel:     { name: 'เหล็ก', color: '#8f98a3', cut: '#d3d9e0', metal: 0.85, rough: 0.32 },
    stainless: { name: 'สแตนเลส', color: '#b7bec7', cut: '#e6eaee', metal: 0.9, rough: 0.22 },
    aluminum:  { name: 'อะลูมิเนียม', color: '#c3c9d1', cut: '#eef1f5', metal: 0.9, rough: 0.28 },
    brass:     { name: 'ทองเหลือง', color: '#c8a14a', cut: '#ecd48a', metal: 0.9, rough: 0.3 },
    copper:    { name: 'ทองแดง', color: '#b8723a', cut: '#e3a06a', metal: 0.9, rough: 0.3 },
    wood:      { name: 'ไม้จริง', color: '#c9a274', cut: '#e6cc9f', metal: 0, rough: 0.82, grain: 1, burn: '#2a1608', engE: 0.09, cutE: 0.9 },
    plywood:   { name: 'ไม้อัด', color: '#d8b98a', cut: '#ecd6ad', metal: 0, rough: 0.85, grain: 0.7, burn: '#24130a', engE: 0.09, cutE: 0.8 },
    mdf:       { name: 'MDF', color: '#a9845a', cut: '#c4a074', metal: 0, rough: 0.9, grain: 0.15, burn: '#1d1208', engE: 0.08, cutE: 1.0 },
    acrylic:   { name: 'อะคริลิกใส', color: '#a8d8f0', cut: '#d6eefa', metal: 0, rough: 0.08, opacity: 0.72, burn: '#f4fbff', engE: 0.12, cutE: 0.7 },
    acrylicBlk:{ name: 'อะคริลิกดำ', color: '#202329', cut: '#3a3f48', metal: 0, rough: 0.12, burn: '#c9ced6', engE: 0.12, cutE: 0.7 },
    pom:       { name: 'พลาสติกขาว (POM)', color: '#e9e7e1', cut: '#ffffff', metal: 0, rough: 0.5, burn: '#6b5b4a', engE: 0.15, cutE: 0.9 },
    leather:   { name: 'หนัง', color: '#8a5a35', cut: '#a8764d', metal: 0, rough: 0.9, burn: '#1c0f07', engE: 0.06, cutE: 0.5 },
    paper:     { name: 'กระดาษแข็ง', color: '#d9c7a3', cut: '#eadcc0', metal: 0, rough: 0.95, burn: '#3a2410', engE: 0.03, cutE: 0.25 },
    foam:      { name: 'โฟม / แว็กซ์', color: '#e6cf86', cut: '#f3e3ae', metal: 0, rough: 0.9 }
  };
  const DEFAULT = { cnc: 'wood', laser: 'plywood', lathe: 'steel' };
  const FOR_MODE = {
    cnc: ['wood', 'plywood', 'mdf', 'aluminum', 'brass', 'steel', 'acrylic', 'pom', 'foam'],
    laser: ['plywood', 'wood', 'mdf', 'acrylic', 'acrylicBlk', 'leather', 'paper', 'pom'],
    lathe: ['steel', 'stainless', 'aluminum', 'brass', 'copper', 'pom', 'wood', 'acrylic']
  };
  const SWATCHES = ['#8f98a3', '#c3c9d1', '#c8a14a', '#b8723a', '#c9a274', '#d8b98a', '#3b82f6', '#22c55e', '#ef4444', '#a855f7', '#f8fafc', '#1f2937'];

  function hexToRgb(h) {
    h = String(h || '#888888').replace('#', '');
    if (h.length === 3) h = h.split('').map((c) => c + c).join('');
    const n = parseInt(h, 16);
    return [(n >> 16 & 255) / 255, (n >> 8 & 255) / 255, (n & 255) / 255];
  }
  function rgbToHex(c) {
    return '#' + c.map((v) => Math.round(Math.max(0, Math.min(1, v)) * 255).toString(16).padStart(2, '0')).join('');
  }
  function mix(a, b, t) { return [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t, a[2] + (b[2] - a[2]) * t]; }

  // settings.materials = { cnc: {key, color}, laser: {...}, lathe: {...} }
  function resolve(mode, settings) {
    const sel = (settings.materials && settings.materials[mode]) || {};
    const key = LIST[sel.key] ? sel.key : DEFAULT[mode];
    const p = LIST[key];
    const custom = sel.color && /^#[0-9a-f]{6}$/i.test(sel.color) ? sel.color : null;
    const color = custom || p.color;
    // a custom colour gets a cut-face colour of the same hue, lighter
    const cut = custom ? rgbToHex(mix(hexToRgb(custom), [1, 1, 1], p.metal > 0.5 ? 0.45 : 0.3)) : p.cut;
    return {
      key, name: p.name, custom: !!custom, color, cut,
      rgb: hexToRgb(color), cutRgb: hexToRgb(cut),
      metal: p.metal, rough: p.rough, opacity: p.opacity || 1, grain: custom ? 0 : (p.grain || 0),
      burn: p.burn || '#1a1a1a', burnRgb: hexToRgb(p.burn || '#1a1a1a'),
      engE: p.engE || 0.1, cutE: p.cutE || 1.0
    };
  }

  // gentle wood-grain brightness variation (about +-7 %) for a point in mm
  function grain(x, y) {
    const w = Math.sin(y * 1.9 + Math.sin(x * 0.045) * 3.2 + Math.sin(x * 0.013 + y * 0.07) * 2.0);
    const fine = Math.sin(y * 9.7 + x * 0.31) * 0.25;
    return (w * 0.75 + fine) * 0.07;
  }

  global.Materials = { LIST, DEFAULT, FOR_MODE, SWATCHES, resolve, hexToRgb, rgbToHex, mix, grain };
})(window);
