import { buildDesktopWindowUrl, CHAT_WINDOW_SIZE, desktopWindowName, validateDesktopWindowTarget, hasDesktopWindowFlag, readDesktopWindowContext, readDesktopWindowTarget, type DesktopWindowRequest } from './desktop-window-protocol.mjs';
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

/** Consume a fresh root's fragment only after the server has identified this user.
 * A browser popup can inherit its opener's sessionStorage, including stale company IDs.
 */
export function consumeDesktopHomeCompany(
  session: { user: { id: number }; companies: readonly { id: number; status: string }[] },
  page: Window = window,
) {
  const { hash, pathname, search } = page.location;
  if (hasDesktopWindowFlag(search) || !hash.startsWith('#/home/')) return 0;
  const hint = /^#\/home\/([1-9]\d{0,9})\/([1-9]\d{0,9})$/.exec(hash);
  const userId = Number(hint?.[1]), companyId = Number(hint?.[2]);
  const verified = userId === session.user.id && userId <= 2147483647 && companyId <= 2147483647 &&
    session.companies.some(company => company.id === companyId && company.status === 'active');
  page.history.replaceState(page.history.state, '', `${pathname}${search}#/dashboard`);
  try {
    if (verified) page.sessionStorage.setItem('zhixu-company-id', String(companyId));
    else page.sessionStorage.removeItem('zhixu-company-id');
  } catch { /* The verified choice still works in this render if storage is disabled. */ }
  return verified ? companyId : 0;
}

/** Return via the root window without navigating the caller or replacing a live form. */
export async function openWorkspaceHome(page: Window = window): Promise<DesktopWindowResult> {
  const { origin, pathname, search } = page.location;
  if (!hasDesktopWindowFlag(search)) {
    page.dispatchEvent(new Event('zhixu:desktop-home'));
    return { opened: true };
  }
  const scope = readDesktopWindowContext(search);
  if (!scope) return { opened: false, reason: '窗口身份无效，请重新打开工作台。' };
  const request = { ...scope, target: { module: 'dashboard' } };
  try {
    if (page.zhixuDesktop?.isDesktop) return await page.zhixuDesktop.openBusinessWindow(request);
    // Browser business windows can be opened by another business window. Follow
    // only same-app openers. A closed or navigated opener is never overwritten.
    let home: Window | null = page.opener;
    for (let depth = 0; home && depth < 12; depth++) {
      try {
        if (home.closed || home.location.origin !== origin || home.location.pathname !== pathname) { home = null; break; }
        if (!hasDesktopWindowFlag(home.location.search)) break;
        home = home.opener;
      } catch { home = null; }
    }
    if (!home || hasDesktopWindowFlag(home.location.search)) {
      home = page.open('', `${desktopWindowName(scope, 'dashboard')}-home`);
      if (!home) return { opened: false, reason: '工作台被浏览器拦截，请允许本站弹出窗口。' };
    }
    if (home.location.href === 'about:blank') {
      home.location.replace(`${origin}${pathname}#/home/${scope.userId}/${scope.companyId}`);
    } else if (home.location.origin === origin && home.location.pathname === pathname && !hasDesktopWindowFlag(home.location.search)) {
      home.postMessage({ type: 'zhixu:desktop-target', ...request }, origin);
    } else return { opened: false, reason: '已有窗口已离开工作台，请关闭该窗口后重试。' };
    home.focus();
    return { opened: true };
  } catch {
    return { opened: false, reason: '未能打开工作台，请重试。当前页面已保留。' };
  }
}

/** Native app uses a narrow IPC; ordinary browser access remains a supported fallback. */
export async function openDesktopBusinessWindow(request: DesktopWindowRequest): Promise<DesktopWindowResult> {
  if (typeof window === 'undefined' || !validateDesktopWindowTarget(request.target)) return { opened: false, reason: '窗口目标无效。' };
  try {
    if (window.zhixuDesktop?.isDesktop) return await window.zhixuDesktop.openBusinessWindow(request);
    const url = buildDesktopWindowUrl(window.location.origin + window.location.pathname, request);
    const assistant = request.target.module === 'assistant';
    const chat = request.target.module === 'chat';
    const width = Math.min(chat ? CHAT_WINDOW_SIZE.width : assistant ? 580 : 1280, Math.max(320, window.screen.availWidth - 32));
    const height = Math.min(chat ? CHAT_WINDOW_SIZE.height : assistant ? 850 : 900, Math.max(320, window.screen.availHeight - 64));
    // An empty URL reuses a named window without reloading its live form.
    const child = window.open('', desktopWindowName(request, request.target.module, request.target.id), `popup=yes,width=${width},height=${height},resizable=yes,scrollbars=yes`);
    if (!child || child.closed) return { opened: false, reason: '浏览器拦截了独立窗口。可以重试，或在当前页面打开；桌面程序不需要浏览器弹窗许可。' };
    if (child.location.href === 'about:blank') child.location.replace(url);
    else {
      const scope = readDesktopWindowContext(child.location.search);
      if (assistant && child.location.hash !== '#/assistant') return { opened: false, reason: '已有窗口已离开助手，请重新打开。' };
      if (chat && (child.location.pathname !== window.location.pathname || readDesktopWindowTarget(child.location.search, child.location.hash)?.module !== 'chat')) {
        return { opened: false, reason: '已有窗口已离开内部聊天，请重新打开。' };
      }
      if (child.location.origin !== window.location.origin || scope?.companyId !== request.companyId || scope.userId !== request.userId) return { opened: false, reason: '已有窗口不属于当前账号或公司，请关闭该窗口后重试。' };
      if (request.target.module === 'custom-modules') {
        const current = readDesktopWindowTarget(child.location.search, child.location.hash);
        if (current?.module !== request.target.module || current.id !== request.target.id) return { opened: false, reason: '已有窗口已离开此自定义功能，请关闭该窗口后重试。' };
      } else if (Object.keys(request.target).some(key => key !== 'module' && request.target[key as keyof typeof request.target] !== undefined)) {
        child.postMessage({ type: 'zhixu:desktop-target', ...request }, window.location.origin);
      }
    }
    child.focus();
    return { opened: true };
  } catch {
    return { opened: false, reason: '独立窗口未能打开，请重试或在当前页面打开。' };
  }
}
