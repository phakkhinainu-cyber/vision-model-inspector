/* Windows desktop shell for the offline web apps.
 *   G-code Sim 3D.exe            -> classic app (web/)
 *   G-code Sim 3D.exe --studio   -> G-code Sim Studio (web2/)
 * Everything runs locally from the files next to this script: no network needed. */
const { app, BrowserWindow, shell, Menu } = require('electron');
const path = require('path');

const studio = process.argv.includes('--studio');
const dir = studio ? 'web2' : 'web';
const title = studio ? 'G-code Sim Studio' : 'G-code Sim 3D';
app.setAppUserModelId(studio ? 'com.cnclaser.sim.studio' : 'com.cnclaser.sim');
// 3D on any PC: use the graphics card even if Chromium blocklists its driver, and fall back to
// software WebGL (SwiftShader) when there is no usable GPU (old PCs, virtual machines)
app.commandLine.appendSwitch('ignore-gpu-blocklist');
app.commandLine.appendSwitch('enable-unsafe-swiftshader');
// fully offline: no background component downloads
app.commandLine.appendSwitch('disable-component-update');

function createWindow() {
  const win = new BrowserWindow({
    width: 1366, height: 860, minWidth: 900, minHeight: 600,
    title, backgroundColor: studio ? '#0f1213' : '#0b1220',
    icon: path.join(__dirname, dir, 'icons', 'icon-512.png'),
    autoHideMenuBar: true,
    webPreferences: { contextIsolation: true, nodeIntegration: false, sandbox: true, spellcheck: false }
  });
  win.loadFile(path.join(__dirname, dir, 'index.html'));
  win.on('page-title-updated', (e) => e.preventDefault());
  // links to web pages open in the normal browser
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/i.test(url)) shell.openExternal(url);
    return { action: 'deny' };
  });
  win.webContents.on('will-navigate', (e, url) => {
    if (/^https?:/i.test(url)) { e.preventDefault(); shell.openExternal(url); }
  });
  // F11 full screen, Ctrl+= / Ctrl+- / Ctrl+0 zoom the interface
  win.webContents.on('before-input-event', (e, input) => {
    if (input.type !== 'keyDown') return;
    if (input.key === 'F11') { win.setFullScreen(!win.isFullScreen()); e.preventDefault(); }
    if (input.control && (input.key === '=' || input.key === '+')) { win.webContents.setZoomLevel(win.webContents.getZoomLevel() + 0.5); e.preventDefault(); }
    if (input.control && input.key === '-') { win.webContents.setZoomLevel(win.webContents.getZoomLevel() - 0.5); e.preventDefault(); }
    if (input.control && input.key === '0') { win.webContents.setZoomLevel(0); e.preventDefault(); }
  });
}

Menu.setApplicationMenu(null);
app.whenReady().then(createWindow);
app.on('window-all-closed', () => app.quit());
