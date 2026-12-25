/** Shared by the sandboxed web UI and Electron main. Contains IDs, never credentials. */
export const DESKTOP_MODULES = Object.freeze([
  'dashboard', 'growth', 'intake', 'review', 'customers', 'crm', 'quotations', 'products',
  'suppliers', 'purchasing', 'purchase-receipts', 'sales-fulfillment', 'sales-reservations',
  'returns', 'settlement-receivables', 'settlement-payables', 'settlement-payments',
  'cash-accounts', 'cash-ledger', 'organization', 'hr-departments', 'hr-employees', 'hr-permissions', 'orders', 'inventory',
  'warehouse-locations', 'inventory-transfers', 'inventory-documents', 'inventory-opening',
  'inventory-stocktakes', 'production', 'tax', 'migrations', 'custom-modules', 'reports',
  'maintenance', 'audit', 'system', 'account', 'assistant', 'chat',
]);
export const CHAT_WINDOW_SIZE = Object.freeze({ width: 960, height: 760, minWidth: 560 });
const ids = ['id', 'warehouseId', 'customerId', 'orderId', 'accountId', 'paymentId', 'sourceId'];
const detailIds = ['id', 'customerId', 'customerGroupId', 'orgUnitId'];
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);

export function validateDesktopWindowTarget(input) {
  if (!record(input) || !DESKTOP_MODULES.includes(input.module)) return null;
  // Only identifiers cross the window boundary. The recipient fetches its own
  // data with the signed-in user's permissions, including any inbox reply.
  if (input.module === 'chat') {
    return Object.keys(input).every(key => key === 'module') ? { module: 'chat' } : null;
  }
  if (input.module === 'growth') {
    const tools = ['automation','pool','forecast','orders','receipts','repeat','cases','simulator','decision','merge','migration'];
    if (Object.keys(input).some(key => !['module', 'tool', 'id', 'inboxId', 'poolView'].includes(key))) return null;
    const target = { module: 'growth' };
    if (input.tool !== undefined) {
      if (!tools.includes(input.tool)) return null;
      target.tool = input.tool;
    }
    if (input.id !== undefined) {
      if (!target.tool || !positiveId(input.id)) return null;
      target.id = input.id;
    }
    if (input.inboxId !== undefined) {
      if (target.tool !== 'cases' || target.id || !positiveId(input.inboxId)) return null;
      target.inboxId = input.inboxId;
    }
    if (input.poolView !== undefined) {
      if (target.tool !== 'pool' || target.id || !['pending', 'overdue'].includes(input.poolView)) return null;
      target.poolView = input.poolView;
    }
    return target;
  }
  if (input.module === 'assistant') {
    if (Object.keys(input).some(key => !['module', 'sourceModule', 'conversationId'].includes(key))) return null;
    const target = { module: 'assistant' };
    if (input.sourceModule !== undefined) {
      if (input.sourceModule === 'assistant' || input.sourceModule === 'chat' || !DESKTOP_MODULES.includes(input.sourceModule)) return null;
      target.sourceModule = input.sourceModule;
    }
    if (input.conversationId !== undefined) {
      if (typeof input.conversationId !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.conversationId)) return null;
      target.conversationId = input.conversationId;
    }
    return target;
  }
  if (input.module === 'custom-modules' && Object.keys(input).some(key => !['module','id'].includes(key))) return null;
  const allowed = ['module', ...ids, 'sourceType', 'entity', 'searchDetail'];
  if (Object.keys(input).some(key => !allowed.includes(key))) return null;
  const target = { module: input.module };
  for (const key of ids) {
    if (input[key] === undefined) continue;
    if (!positiveId(input[key])) return null;
    target[key] = input[key];
  }
  if (input.sourceType !== undefined) {
    if (!['sales_order', 'purchase_receipt'].includes(input.sourceType) || !target.sourceId) return null;
    target.sourceType = input.sourceType;
  } else if (target.sourceId) return null;
  if (input.entity !== undefined) {
    if (!['contact', 'opportunity', 'activity'].includes(input.entity)) return null;
    target.entity = input.entity;
  }
  if (input.searchDetail !== undefined) {
    const detail = input.searchDetail;
    if (!record(detail) || !['order', 'customer', 'customer_group', 'customer_entity', 'org_unit'].includes(detail.kind)
      || !positiveId(detail.id) || Object.keys(detail).some(key => !['kind', ...detailIds].includes(key))) return null;
    target.searchDetail = { kind: detail.kind };
    for (const key of detailIds) {
      if (detail[key] === undefined) continue;
      if (!positiveId(detail[key])) return null;
      target.searchDetail[key] = detail[key];
    }
  }
  return target;
}

export function hasDesktopWindowFlag(search) {
  return typeof search === 'string' && new URLSearchParams(search).has('businessWindow');
}

export function readDesktopWindowContext(search) {
  if (typeof search !== 'string' || search.length > 4096) return null;
  const params = new URLSearchParams(search);
  if (params.get('businessWindow') !== '1') return null;
  if (['businessWindow', 'companyId', 'userId', 'target'].some(key => params.getAll(key).length > 1)) return null;
  const parseId = key => /^\d{1,15}$/.test(params.get(key) ?? '') ? Number(params.get(key)) : NaN;
  const companyId = parseId('companyId'), userId = parseId('userId');
  return positiveId(companyId) && positiveId(userId) ? { companyId, userId } : null;
}

export function readDesktopWindowTarget(search, hash) {
  if (typeof search !== 'string' || search.length > 4096 || typeof hash !== 'string'
    || (hasDesktopWindowFlag(search) && !readDesktopWindowContext(search))) return null;
  const moduleId = hash.replace(/^#\/?/, '');
  const raw = new URLSearchParams(search).get('target');
  try {
    const target = validateDesktopWindowTarget(raw ? JSON.parse(raw) : { module: moduleId });
    return target?.module === moduleId ? target : null;
  } catch { return null; }
}

export function desktopWindowName(scope, module, id) {
  if (!positiveId(scope?.companyId) || !positiveId(scope?.userId) || !DESKTOP_MODULES.includes(module)) throw new Error('Invalid desktop window scope');
  const suffix = module === "custom-modules" && positiveId(id) ? "-" + id : "";
  return `zhixu-business-c${scope.companyId}-u${scope.userId}-${module}${suffix}`;
}

export function buildDesktopWindowUrl(baseUrl, request) {
  const target = validateDesktopWindowTarget(request?.target);
  desktopWindowName(request, target?.module);
  const url = new URL(baseUrl);
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Invalid application URL');
  url.search = new URLSearchParams({ businessWindow: '1', companyId: String(request.companyId), userId: String(request.userId), target: JSON.stringify(target) }).toString();
  url.hash = `/${target.module}`;
  return url.toString();
}
