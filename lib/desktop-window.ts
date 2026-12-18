import { buildDesktopWindowUrl, desktopWindowName, validateDesktopWindowTarget, readDesktopWindowContext, type DesktopWindowRequest } from './desktop-window-protocol.mjs';
export { hasDesktopWindowFlag, readDesktopWindowContext, readDesktopWindowTarget, validateDesktopWindowTarget } from './desktop-window-protocol.mjs';
export type { DesktopWindowTarget, DesktopWindowScope, DesktopWindowRequest } from './desktop-window-protocol.mjs';

export type DesktopWindowResult = { opened: boolean; reason?: string };
declare global {
  interface Window {
    zhixuDesktop?: {
      isDesktop: true;
      windowChrome?: Readonly<{ style: 'overlay'; height: 44 }>;
      openBusinessWindow: (request: DesktopWindowRequest) => Promise<DesktopWindowResult>;
      notifySessionChanged: () => void;
    };
  }
}

/** Native app uses a narrow IPC; ordinary browser access remains a supported fallback. */
export async function openDesktopBusinessWindow(request: DesktopWindowRequest): Promise<DesktopWindowResult> {
  if (typeof window === 'undefined' || !validateDesktopWindowTarget(request.target)) return { opened: false, reason: '窗口目标无效。' };
  try {
    if (window.zhixuDesktop?.isDesktop) return await window.zhixuDesktop.openBusinessWindow(request);
    const url = buildDesktopWindowUrl(window.location.origin + window.location.pathname, request);
    const width = Math.min(1280, Math.max(320, window.screen.availWidth - 32));
    const height = Math.min(900, Math.max(320, window.screen.availHeight - 64));
    // An empty URL reuses a named window without reloading its live form.
    const child = window.open('', desktopWindowName(request, request.target.module), `popup=yes,width=${width},height=${height},resizable=yes,scrollbars=yes`);
    if (!child) return { opened: false, reason: '浏览器拦截了独立窗口。可以重试，或在当前页面打开；桌面程序不需要浏览器弹窗许可。' };
    if (child.location.href === 'about:blank') child.location.replace(url);
    else {
      const scope = readDesktopWindowContext(child.location.search);
      if (child.location.origin !== window.location.origin || scope?.companyId !== request.companyId || scope.userId !== request.userId) return { opened: false, reason: '已有窗口不属于当前账号或公司，请关闭该窗口后重试。' };
      if (Object.keys(request.target).some(key => key !== 'module' && request.target[key as keyof typeof request.target] !== undefined)) {
        child.postMessage({ type: 'zhixu:desktop-target', ...request }, window.location.origin);
      }
    }
    child.focus();
    return { opened: true };
  } catch {
    return { opened: false, reason: '独立窗口未能打开，请重试或在当前页面打开。' };
  }
}
