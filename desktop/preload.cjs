// Electron's sandboxed preload exposes only its restricted CommonJS loader.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { contextBridge, ipcRenderer } = require('electron');
const hasWindowChrome = process.argv.includes('--zhixu-window-chrome=overlay-v1');

// Do not expose ipcRenderer, arbitrary channels, filesystem access, or URLs.
contextBridge.exposeInMainWorld('zhixuDesktop', Object.freeze({
  isDesktop: true,
  // Capability marker: an already running older shell keeps its native frame
  // until the user reopens it, so the frontend must not draw a second caption.
  windowChrome: hasWindowChrome ? Object.freeze({ style: 'overlay', height: 44 }) : undefined,
  openBusinessWindow: request => ipcRenderer.invoke('zhixu:desktop-open-business', request),
  notifySessionChanged: () => { ipcRenderer.send('zhixu:desktop-session-changed'); },
}));

let targetReady = false, pendingTarget = null;
function deliverTarget() {
  if (!targetReady || !pendingTarget) return;
  const detail = pendingTarget; pendingTarget = null;
  window.dispatchEvent(new CustomEvent('zhixu:desktop-target', { detail }));
}
ipcRenderer.on('zhixu:desktop-target', (_event, detail) => { pendingTarget = detail; deliverTarget(); });
// React signals after its listener is installed. An early native event must
// not be lost while the independent page is still mounting.
window.addEventListener('zhixu:desktop-ready', () => { targetReady = true; deliverTarget(); });
ipcRenderer.on('zhixu:desktop-session-changed', () => {
  window.dispatchEvent(new CustomEvent('zhixu:desktop-session-changed'));
});

let startupState = null;
function applyStartupState() {
  const root = document.querySelector('[data-zhixu-startup]');
  if (!root || !startupState) return;
  const error = startupState.phase === 'error';
  document.getElementById('startup-title').textContent = error ? '暂时无法打开系统' : '正在打开智序';
  document.getElementById('startup-message').textContent = String(startupState.message || '正在连接服务…').slice(0, 300);
  document.getElementById('startup-retry').hidden = !error;
  root.setAttribute('data-state', error ? 'error' : 'loading');
}
ipcRenderer.on('zhixu:desktop-startup-state', (_event, state) => { startupState = state; applyStartupState(); });
window.addEventListener('DOMContentLoaded', () => {
  if (document.querySelector('[data-zhixu-startup]')) document.documentElement.classList.toggle('has-window-chrome', hasWindowChrome);
  applyStartupState();
  document.getElementById('startup-retry')?.addEventListener('click', () => {
    startupState = { phase: 'loading', message: '正在重新连接服务…' }; applyStartupState();
    ipcRenderer.send('zhixu:desktop-startup-retry');
  });
});
