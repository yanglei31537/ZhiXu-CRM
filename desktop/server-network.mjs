import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { CompanyConnectionError, isPrivateAddress, normalizeConnection } from './company-connection.mjs';

const fail = (code, message) => { throw new CompanyConnectionError(code, message); };

// Kept out of employee packages. Dependencies are injectable for tests, not renderer IPC.
export function createLanConfigurator({ spawnProcess = spawn, fileStat = stat, environment = process.env,
  platform = process.platform } = {}) {
  let running = false;
  return async function configureServerLan({ directory, managerPath, check, listAddresses, onProgress = () => {} }) {
    if (running) fail('lan_busy', '内网配置正在进行，请等待完成，不要重复点击。');
    if (platform !== 'win32') fail('windows_only', '一键配置内网仅支持 Windows 服务器。');
    running = true;
    try {
      const helper = path.join(directory, 'configure-lan.ps1');
      if (!path.isAbsolute(managerPath) || path.basename(managerPath) !== 'Manage-System.exe' ||
          !(await fileStat(managerPath).catch(() => null))?.isFile() ||
          !(await fileStat(helper).catch(() => null))?.isFile()) {
        fail('lan_tool_missing', '未找到随服务器端附带的内网配置工具，请使用完整的服务器端目录。');
      }
      const candidates = () => [...new Set(listAddresses().map(item => item.address).filter(isPrivateAddress))];
      if (!candidates().length) fail('no_lan', '未检测到内网地址，请先连接公司的 Wi-Fi 或网线。');
      const windows = environment.SystemRoot || 'C:\\Windows';
      const executable = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const env = Object.fromEntries(Object.entries(environment).filter(([key]) =>
        !/^(NODE_OPTIONS|ELECTRON_RUN_AS_NODE|PSModulePath)$/i.test(key)));
      env.PSModulePath = path.win32.join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'Modules');
      onProgress('请在 Windows 管理员授权提示中点击“是”。授权后会自动配置内网，请勿关闭本窗口。');
      const result = await new Promise((resolve, reject) => {
        let output = '', oversized = false;
        const child = spawnProcess(executable,
          ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', helper, '-ManagerPath', managerPath],
          { shell: false, windowsHide: true, env, stdio: ['ignore', 'pipe', 'pipe'] });
        child.stdout.on('data', chunk => {
          if (Buffer.byteLength(output) + chunk.length > 4096) oversized = true;
          if (!oversized) output += chunk.toString('utf8');
        });
        // Never expose raw elevated-tool logs, environment variables or secrets in the UI.
        child.stderr.on('data', () => {});
        child.once('error', () => reject(new CompanyConnectionError('lan_launch_failed', '无法启动内网配置工具，请检查服务器端文件是否完整。')));
        child.once('close', code => {
          try {
            if (oversized) throw new Error('invalid output');
            const data = JSON.parse(output.trim().replace(/^\uFEFF/, ''));
            if (data?.protocol !== 'zhixu-lan-v1' || !Number.isInteger(data.exitCode)) throw new Error('invalid protocol');
            if (code === 0 && data.status === 'cancelled' && data.exitCode === 1223) resolve({ cancelled: true });
            else if (code === 0 && data.status === 'configured' && data.exitCode === 0) resolve({ cancelled: false });
            else throw new Error('configuration did not complete');
          } catch {
            reject(new CompanyConnectionError('lan_failed', '内网配置未完成，未将连接地址标记为成功。请打开“服务器运维中心”查看诊断结果后重试。'));
          }
        });
        // Do not time out/kill an elevated transaction midway through service changes.
      });
      if (result.cancelled) return result;
      onProgress('服务配置已执行，正在验证本机内网 HTTPS 地址和智序服务…');
      const addresses = candidates();
      if (!addresses.length || addresses.length > 16) fail('lan_address_ambiguous', '服务已配置，但无法确定唯一内网地址。请检查本机网卡后测试连接。');
      // Only this computer's own interfaces, not a LAN scan or employee connection.
      const verified = (await Promise.all(addresses.map(async address => {
        const connection = normalizeConnection({ serverUrl: `https://${address}`, allowInsecureLan: false }, 'server');
        try { await check(connection); return connection; } catch { return null; }
      }))).filter(Boolean);
      if (verified.length !== 1) fail('lan_verification_failed', verified.length
        ? '发现多个可用内网入口，请手动选择要分享的地址并测试连接。没有自动改动已保存地址。'
        : '配置工具已执行，但本机 HTTPS 连接验证未通过。请到运维中心查看诊断；尚未宣告配置成功。');
      return { cancelled: false, connection: verified[0] };
    } finally { running = false; }
  };
}

export const configureServerLan = createLanConfigurator();
