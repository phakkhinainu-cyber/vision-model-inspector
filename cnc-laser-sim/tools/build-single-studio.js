#!/usr/bin/env node
// G-code Sim Studio (web2). Builds one self-contained HTML file (CSS, JS, icon inlined) that runs
// offline by double-clicking it on any computer with a modern browser.
const fs = require('fs');
const path = require('path');
const web = path.join(__dirname, '..', 'web2');
const out = process.argv[2] || path.join(__dirname, '..', 'release', 'G-code-Sim-Studio.html');
let html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
const icon = 'data:image/png;base64,' + fs.readFileSync(path.join(web, 'icons', 'icon-192.png')).toString('base64');
html = html.replace(/<link rel="manifest"[^>]*>\n?/, '');
html = html.replace(/href="icons\/icon-192\.png"/g, 'href="' + icon + '"');
html = html.replace(/src="icons\/icon-192\.png"/g, 'src="' + icon + '"');
html = html.replace(/<link rel="stylesheet" href="([^"]+)">/g, (_, f) =>
  '<style>\n' + fs.readFileSync(path.join(web, f), 'utf8') + '\n</style>');
html = html.replace(/<script src="([^"]+)"><\/script>/g, (_, f) =>
  '<script>\n' + fs.readFileSync(path.join(web, f), 'utf8').replace(/<\/script/gi, '<\\/script') + '\n</script>');
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.writeFileSync(out, html);
console.log('wrote', out, (fs.statSync(out).size / 1024).toFixed(0) + ' KB');
