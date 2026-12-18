// This preload belongs only to the packaged local connection page; it exposes no global bridge.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { ipcRenderer } = require('electron');

window.addEventListener('DOMContentLoaded', async () => {
  if (!document.querySelector('[data-zhixu-connection]')) return;
  const byId = id => document.getElementById(id);
  let pending = false, pendingAction = '';
  const message = (text, error = false) => {
    const result = byId('result'); result.hidden = !text; result.textContent = text || '';
    result.dataset.error = String(error); byId('server-url').setAttribute('aria-invalid', String(error));
    if (pendingAction === 'configure-lan') {
      const networkResult = byId('network-result');
      networkResult.hidden = !text; networkResult.textContent = text || ''; networkResult.dataset.error = String(error);
    }
  };
  const fill = connection => {
    if (!connection) return;
    byId('server-url').value = connection.serverUrl; byId('allow-http').checked = connection.allowInsecureLan === true;
  };
  const render = state => {
    const server = state.mode === 'server';
    document.title = state.label;
    byId('caption').textContent = state.label;
    byId('edition').textContent = server ? '服务器端' : '员工端';
    byId('title').textContent = server ? '公司服务器管理' : '连接公司服务器';
    byId('subtitle').textContent = server ? '一套公司后台，统一提供给所有员工使用。' : '使用管理员提供的服务器地址或连接文件。';
    byId('server-panel').hidden = !server;
    if (state.active) {
      byId('active-address').hidden = false;
      byId('active-address').textContent = `当前工作台：${state.active.serverUrl}。修改地址后重启生效，当前业务窗口不会被中断。`;
    }
    if (server) {
      byId('installation').textContent = state.installed?.found
        ? (state.installed.complete ? `服务器 ${state.installed.version || ''} 已安装（运行状态请测试连接）` : '检测到安装记录，请在运维中心核对安装状态')
        : state.installed?.message || '未检测到服务器安装';
      byId('lan-addresses').textContent = state.lanAddresses.length ? state.lanAddresses.map(item => `${item.adapter}：${item.address}`).join('；') : '未检测到私有 IPv4 地址';
      byId('footer').textContent = '关闭服务器端窗口不会关闭 Windows 后台服务。服务器电脑关机、睡眠或断网时，员工将无法连接。';
      const candidates = byId('installed-addresses'); candidates.replaceChildren();
      for (const address of state.installed?.addresses || []) {
        const button = document.createElement('button'); button.type = 'button'; button.textContent = address;
        button.addEventListener('click', () => { byId('server-url').value = address; byId('allow-http').checked = false; message('已选择安装记录中的地址，请测试连接。'); });
        candidates.append(button);
      }
    }
  };
  const run = async action => {
    if (pending) return;
    pending = true; pendingAction = action; document.querySelectorAll('button').forEach(button => { button.disabled = true; });
    message(action === 'configure-lan' ? '请确认内网配置；操作期间请勿关闭本窗口。' : '正在处理…');
    try {
      const payload = ['connect', 'save', 'test', 'export'].includes(action)
        ? { serverUrl: byId('server-url').value.trim(), allowInsecureLan: byId('allow-http').checked } : undefined;
      const result = await ipcRenderer.invoke('zhixu:company-connection', action, payload);
      if (result.state) render(result.state);
      if (result.imported) fill(result.imported);
      if (result.updatedConnection) fill(result.updatedConnection);
      message(result.message, !result.ok);
    } catch { message('未能完成操作，请重试。', true); }
    finally { pending = false; pendingAction = ''; document.querySelectorAll('button').forEach(button => { button.disabled = false; }); }
  };
  ipcRenderer.on('zhixu:lan-progress', (_event, text) => {
    if (pending && typeof text === 'string') message(text);
  });
  for (const action of ['connect', 'test', 'import', 'save', 'export', 'maintenance', 'install', 'configure-lan']) byId(action).addEventListener('click', () => { void run(action); });
  byId('server-url').addEventListener('keydown', event => { if (event.key === 'Enter') { event.preventDefault(); void run('connect'); } });
  try {
    const result = await ipcRenderer.invoke('zhixu:company-connection', 'state');
    if (!result.ok) { message(result.message, true); return; }
    render(result.state); fill(result.state.saved);
    if (result.state.notice) message(result.state.notice, true);
    if (!result.state.saved && result.state.mode === 'server' && result.state.installed?.addresses.length) {
      // Prefer IP for the exported connection: it need not rely on the employee's short-name DNS.
      const addresses = result.state.installed.addresses;
      byId('server-url').value = addresses.find(address => /^https:\/\/\d+\./.test(address)) || addresses[0];
    }
  } catch { message('连接设置读取失败，请关闭此窗口后重新打开。', true); }
});
