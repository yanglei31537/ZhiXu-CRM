import { createHash } from "node:crypto";

import type { PostgresDatabase } from "../db/postgres-compat";
import type { CustomerSuggestionInput, DataImportTargetType, NormalizedImportRow, NormalizedOrderImportRow } from "./data-import-mapping";

type CustomerRecord = {
  id: number;
  customer_group_id: number;
  name: string;
  tax_number: string | null;
  group_name: string;
};

type UnitRecord = {
  id: number;
  parent_id: number | null;
  name: string;
  customer_id: number;
  customer_group_id: number;
};

export type ImportRowResolution = {
  row: NormalizedImportRow;
  customerGroupId: number | null;
  customerId: number | null;
  orgUnitId: number | null;
  status: "ready" | "blocked" | "skipped";
  warnings: string[];
  proposed: {
    action: "reuse" | "create_customer" | "create_department" | "skip" | "blocked";
    customerGroupId?: number;
    customerId?: number;
    orgUnitId?: number;
    groupName: string;
    customerName: string;
    departmentPath: string;
    departmentMatch: "exact" | "ai" | "new" | "none";
  };
};

export type OrganizationContext = Awaited<ReturnType<typeof loadOrganizationContext>>;

export async function loadOrganizationContext(db: PostgresDatabase, companyId: number) {
  const { buildOrgUnitPaths } = await import("./customer-organization");
  const [customerResult, groupResult, unitResult] = await Promise.all([
    db.prepare(`SELECT c.id,c.customer_group_id,c.name,c.tax_number,g.name AS group_name
      FROM customers c JOIN customer_groups g ON g.id=c.customer_group_id AND g.company_id=c.company_id
      WHERE c.company_id=? AND c.status!='archived' AND g.status!='archived' ORDER BY c.id`).bind(companyId).all<CustomerRecord>(),
    db.prepare("SELECT id,name FROM customer_groups WHERE company_id=? AND status!='archived' ORDER BY id").bind(companyId).all<{ id: number; name: string }>(),
    db.prepare(`SELECT id,parent_id,name,customer_id,customer_group_id FROM customer_org_units
      WHERE company_id=? AND status!='archived' ORDER BY id`).bind(companyId).all<UnitRecord>(),
  ]);
  const paths = buildOrgUnitPaths(unitResult.results.map(unit => ({
    id: Number(unit.id), parent_id: unit.parent_id == null ? null : Number(unit.parent_id), name: String(unit.name), customer_id: Number(unit.customer_id),
  })));
  const units = unitResult.results.map(unit => ({
    ...unit,
    id: Number(unit.id),
    customer_id: Number(unit.customer_id),
    customer_group_id: Number(unit.customer_group_id),
    path: paths.get(Number(unit.id)) ?? String(unit.name),
  }));
  return {
    customers: customerResult.results.map(customer => ({ ...customer, id: Number(customer.id), customer_group_id: Number(customer.customer_group_id) })),
    groups: groupResult.results.map(group => ({ id: Number(group.id), name: String(group.name) })),
    units,
  };
}

export function resolveImportOrganizations(
  targetType: DataImportTargetType,
  rows: NormalizedImportRow[],
  context: OrganizationContext,
): ImportRowResolution[] {
  return rows.map(row => {
    const normalized = row.normalized;
    const warnings = [...row.warnings];
    const groupName = normalized.groupName || normalized.customerName;
    const departmentPath = normalized.departmentPath;
    if (row.skipped) return {
      row, customerGroupId: null, customerId: null, orgUnitId: null, status: "skipped" as const, warnings,
      proposed: { action: "skip" as const, groupName, customerName: normalized.customerName, departmentPath, departmentMatch: "none" as const },
    };

    const suppliedTax = canonicalTax(normalized.taxNumber);
    const invalidSuppliedTax = Boolean(suppliedTax) && !/^[0-9A-Z]{15,20}$/.test(suppliedTax);
    const matches = matchCustomer(context.customers, normalized.customerName, normalized.taxNumber);
    const customer = matches.length === 1 ? matches[0] : null;
    const conflictingName = /^[0-9A-Z]{15,20}$/.test(canonicalTax(normalized.taxNumber))
      ? context.customers.filter(item => canonicalName(item.name) === canonicalName(normalized.customerName) && canonicalTax(item.tax_number) !== canonicalTax(normalized.taxNumber))
      : [];
    if (matches.length > 1) warnings.push("采购主体名称匹配到多条档案，必须人工确认税号");
    if (invalidSuppliedTax) warnings.push("来源税号格式无效，不会按同名采购主体自动匹配；请修正后再提交");
    if (!customer && conflictingName.length) warnings.push("已存在同名但税号不同的采购主体，请核对税号或主体全称");
    if (customer && normalized.customerName && canonicalName(normalized.customerName) !== canonicalName(customer.name)) {
      warnings.push("税号匹配到已有采购主体，但来源名称不同；入库时复用已有档案且不会覆盖名称");
    }
    if (customer && normalized.taxNumber && canonicalTax(normalized.taxNumber) !== canonicalTax(customer.tax_number)) {
      warnings.push("采购主体名称与税号分别指向不同档案，已按税号优先并要求复核");
    }
    if (customer && targetType === "customers") {
      warnings.push("已匹配现有采购主体：本次迁移只补充部门归属，不会覆盖现有联系人、开票或银行资料");
    }

    if (invalidSuppliedTax) {
      return {
        row, customerGroupId: null, customerId: null, orgUnitId: null, status: "blocked" as const, warnings,
        proposed: { action: "blocked" as const, groupName, customerName: normalized.customerName, departmentPath, departmentMatch: "none" as const },
      };
    }

    if (!customer && targetType === "orders") {
      warnings.push("未找到采购主体；请先导入客户档案，或修正名称/税号后再提交");
      return {
        row, customerGroupId: null, customerId: null, orgUnitId: null, status: "blocked" as const, warnings,
        proposed: { action: "blocked" as const, groupName, customerName: normalized.customerName, departmentPath, departmentMatch: "none" as const },
      };
    }

    if (!customer) {
      const group = context.groups.find(item => canonicalName(item.name) === canonicalName(groupName));
      return {
        row,
        customerGroupId: group?.id ?? null,
        customerId: null,
        orgUnitId: null,
        status: row.blocked || conflictingName.length ? "blocked" as const : "ready" as const,
        warnings,
        proposed: {
          action: "create_customer" as const,
          ...(group ? { customerGroupId: group.id } : {}),
          groupName,
          customerName: normalized.customerName,
          departmentPath,
          departmentMatch: departmentPath ? "new" as const : "none" as const,
        },
      };
    }

    let orgUnitId: number | null = null;
    if (departmentPath) {
      const unitMatches = context.units.filter(unit => unit.customer_id === customer.id && canonicalPath(unit.path) === canonicalPath(departmentPath));
      if (unitMatches.length === 1) orgUnitId = unitMatches[0].id;
      if (unitMatches.length > 1) warnings.push("该采购主体下存在重复部门路径，必须人工确认");
    }
    const needsDepartment = Boolean(departmentPath && !orgUnitId);
    return {
      row,
      customerGroupId: customer.customer_group_id,
      customerId: customer.id,
      orgUnitId,
      status: row.blocked ? "blocked" as const : "ready" as const,
      warnings,
      proposed: {
        action: needsDepartment ? "create_department" as const : "reuse" as const,
        customerGroupId: customer.customer_group_id,
        customerId: customer.id,
        ...(orgUnitId ? { orgUnitId } : {}),
        groupName: customer.group_name,
        customerName: customer.name,
        departmentPath,
        departmentMatch: orgUnitId ? "exact" as const : needsDepartment ? "new" as const : "none" as const,
      },
    };
  });
}

export function customerCandidatesForResolution(resolutions: ImportRowResolution[], context: OrganizationContext) {
  const unique = new Map<string, CustomerSuggestionInput>();
  for (const resolution of resolutions) {
    if (resolution.customerId || resolution.row.skipped || canonicalTax(resolution.row.normalized.taxNumber)) continue;
    const sourceName = resolution.row.normalized.customerName.trim();
    if (!sourceName) continue;
    const key = customerSuggestionKey(resolution);
    if (unique.has(key)) continue;
    const candidates = customerCandidateRecordsForResolution(resolution, context).map(customer => ({
      key: customerCandidateKey(customer.id),
      groupName: customer.group_name,
      customerName: customer.name,
      taxNumber: customer.tax_number ?? "",
      departmentPaths: context.units.filter(unit => unit.customer_id === customer.id).map(unit => unit.path).slice(0, 50),
    }));
    if (!candidates.length) continue;
    unique.set(key, {
      key,
      source: {
        groupName: resolution.row.normalized.groupName,
        customerName: sourceName,
        taxNumber: resolution.row.normalized.taxNumber,
      },
      candidates,
    });
  }
  return [...unique.values()];
}

export function applyCustomerSuggestions(
  resolutions: ImportRowResolution[],
  context: OrganizationContext,
  suggestions: Array<{ key: string; matchedCustomerKey: string | null; confidence: number; reason: string; failed?: boolean }>,
) {
  const byKey = new Map(suggestions.map(suggestion => [suggestion.key, suggestion]));
  for (const resolution of resolutions) {
    if (resolution.customerId || resolution.row.skipped || canonicalTax(resolution.row.normalized.taxNumber)) continue;
    const suggestion = byKey.get(customerSuggestionKey(resolution));
    if (!suggestion) continue;
    if (suggestion.failed) {
      resolution.row.warnings.push("该采购主体所在 AI 子批次未返回完整结果，已保留待确认状态");
      continue;
    }
    if (!suggestion.matchedCustomerKey) continue;
    if (suggestion.confidence < 0.85) {
      resolution.row.warnings.push(`AI 采购主体匹配置信度不足（${(suggestion.confidence * 100).toFixed(0)}%），保留待确认状态`);
      continue;
    }
    const allowedCustomers = customerCandidateRecordsForResolution(resolution, context);
    const customer = allowedCustomers.find(item => customerCandidateKey(item.id) === suggestion.matchedCustomerKey);
    if (!customer) {
      resolution.row.warnings.push("AI 返回的采购主体不在当前公司候选范围内，已忽略");
      continue;
    }
    resolution.row.normalized.groupName = customer.group_name;
    resolution.row.normalized.customerName = customer.name;
    resolution.row.normalized.taxNumber = customer.tax_number ?? "";
    resolution.row.confidence = Math.min(resolution.row.confidence, suggestion.confidence);
    resolution.row.warnings.push(`AI 已自动匹配采购主体“${customer.name}”（置信度 ${(suggestion.confidence * 100).toFixed(0)}%）${suggestion.reason ? `：${suggestion.reason}` : ""}`);
  }
  return resolutions;
}

export function departmentCandidatesForResolution(resolutions: ImportRowResolution[], context: OrganizationContext) {
  const batchPaths = new Map<string, Set<string>>();
  for (const resolution of resolutions) {
    if (!resolution.proposed.departmentPath) continue;
    const identity = resolutionIdentity(resolution);
    const values = batchPaths.get(identity) ?? new Set<string>();
    values.add(resolution.proposed.departmentPath);
    batchPaths.set(identity, values);
  }
  const unique = new Map<string, { key: string; groupName: string; customerName: string; sourceDepartment: string; candidatePaths: string[]; businessContext: string[] }>();
  for (const resolution of resolutions.filter(item => item.proposed.departmentPath && !item.orgUnitId)) {
    const key = departmentSuggestionKey(resolution);
    const current = unique.get(key);
    const businessContext = businessContextForResolution(resolution);
    if (current) {
      if (businessContext && !current.businessContext.includes(businessContext) && current.businessContext.length < 8) current.businessContext.push(businessContext);
      continue;
    }
    unique.set(key, {
      key,
      groupName: resolution.proposed.groupName,
      customerName: resolution.proposed.customerName,
      sourceDepartment: resolution.proposed.departmentPath,
      candidatePaths: Array.from(new Set([
        ...context.units.filter(unit => unit.customer_id === resolution.customerId).map(unit => unit.path),
        ...(batchPaths.get(resolutionIdentity(resolution)) ?? []),
      ])).slice(0, 100),
      businessContext: businessContext ? [businessContext] : [],
    });
  }
  return [...unique.values()];
}

export function applyDepartmentSuggestions(
  resolutions: ImportRowResolution[],
  context: OrganizationContext,
  suggestions: Array<{ key: string; matchedPath: string | null; normalizedPath: string; confidence: number; reason: string; failed?: boolean }>,
) {
  const byKey = new Map(suggestions.map(item => [item.key, item]));
  const batchPaths = new Map<string, Set<string>>();
  for (const resolution of resolutions) {
    if (!resolution.proposed.departmentPath) continue;
    const identity = resolutionIdentity(resolution);
    const paths = batchPaths.get(identity) ?? new Set<string>();
    paths.add(resolution.proposed.departmentPath);
    batchPaths.set(identity, paths);
  }
  for (const resolution of resolutions) {
    const suggestion = byKey.get(departmentSuggestionKey(resolution));
    if (!suggestion || !resolution.proposed.departmentPath) continue;
    if (suggestion.failed) {
      resolution.warnings.push("该部门所在 AI 子批次未返回完整结果，已保留原部门归属");
      continue;
    }
    if (suggestion.confidence < 0.8) {
      resolution.warnings.push(`AI 部门建议置信度不足（${(suggestion.confidence * 100).toFixed(0)}%），未修改原部门归属`);
      continue;
    }
    const allowedCandidatePaths = new Set([
      ...context.units.filter(unit => unit.customer_id === resolution.customerId).map(unit => unit.path),
      ...(batchPaths.get(resolutionIdentity(resolution)) ?? []),
    ]);
    const matchedPath = suggestion.matchedPath && allowedCandidatePaths.has(suggestion.matchedPath)
      ? suggestion.matchedPath
      : null;
    if (suggestion.matchedPath && !matchedPath) {
      resolution.warnings.push("AI 建议的部门不在当前采购主体候选范围内，已忽略");
    }
    const existing = matchedPath
      ? context.units.find(unit => unit.customer_id === resolution.customerId && unit.path === matchedPath)
      : undefined;
    if (existing) {
      resolution.orgUnitId = existing.id;
      resolution.proposed.orgUnitId = existing.id;
      resolution.proposed.departmentPath = existing.path;
      resolution.row.normalized.departmentPath = existing.path;
      resolution.proposed.departmentMatch = "ai";
      resolution.proposed.action = "reuse";
      resolution.warnings.push(`AI 建议归属已有部门（置信度 ${(suggestion.confidence * 100).toFixed(0)}%）${suggestion.reason ? `：${suggestion.reason}` : ""}`);
    } else if (matchedPath) {
      resolution.proposed.departmentPath = matchedPath;
      resolution.row.normalized.departmentPath = matchedPath;
      resolution.warnings.push(`AI 建议与本批次同一部门合并（置信度 ${(suggestion.confidence * 100).toFixed(0)}%）${suggestion.reason ? `：${suggestion.reason}` : ""}`);
    } else {
      const conservativeNormalization = safeNormalizedDepartmentPath(resolution.proposed.departmentPath, suggestion.normalizedPath);
      const enhancedNormalization = suggestion.confidence >= 0.9
        && relatedDepartmentPath(resolution.proposed.departmentPath, suggestion.normalizedPath)
        ? validatedDepartmentPath(suggestion.normalizedPath)
        : null;
      const acceptedNormalization = conservativeNormalization ?? enhancedNormalization;
      if (!acceptedNormalization) {
        if (suggestion.normalizedPath) resolution.warnings.push("AI 部门规范化置信度不足或格式无效，已保留原部门路径");
        continue;
      }
      resolution.proposed.departmentPath = acceptedNormalization;
      resolution.row.normalized.departmentPath = acceptedNormalization;
      resolution.warnings.push(`AI 已自动规范部门路径，仍将作为新部门入库${suggestion.reason ? `：${suggestion.reason}` : ""}`);
    }
  }
  return resolutions;
}

export function isNormalizedOrder(value: NormalizedImportRow["normalized"]): value is NormalizedOrderImportRow {
  return "orderDate" in value;
}

function resolutionIdentity(resolution: ImportRowResolution) {
  return resolution.customerId
    ? `id:${resolution.customerId}`
    : `new:${canonicalTax(resolution.row.normalized.taxNumber) || canonicalName(resolution.row.normalized.customerName)}`;
}

function departmentSuggestionKey(resolution: ImportRowResolution) {
  return `dept_${opaqueToken(`${resolutionIdentity(resolution)}\u0000${canonicalPath(resolution.proposed.departmentPath)}`, 32)}`;
}

function customerSuggestionKey(resolution: ImportRowResolution) {
  return `customer_source_${opaqueToken(`${canonicalName(resolution.row.normalized.groupName)}\u0000${canonicalName(resolution.row.normalized.customerName)}`, 32)}`;
}

function customerCandidateKey(customerId: number) {
  return `customer_candidate_${opaqueToken(`id:${customerId}`, 32)}`;
}

function customerCandidateScore(resolution: ImportRowResolution, customer: CustomerRecord) {
  const sourceName = canonicalName(resolution.row.normalized.customerName);
  const candidateName = canonicalName(customer.name);
  const sourceGroup = canonicalName(resolution.row.normalized.groupName);
  const candidateGroup = canonicalName(customer.group_name);
  let score = nameSimilarityScore(sourceName, candidateName);
  if (sourceGroup && sourceGroup === candidateGroup) score += 0.35;
  return score;
}

function customerCandidateRecordsForResolution(resolution: ImportRowResolution, context: OrganizationContext) {
  const ranked = context.customers
    .map(customer => ({ customer, score: customerCandidateScore(resolution, customer) }))
    .sort((left, right) => right.score - left.score || left.customer.id - right.customer.id);
  return ranked.filter(item => item.score >= 0.2).slice(0, 40).map(item => item.customer);
}

function relatedDepartmentPath(sourceValue: string, candidateValue: string) {
  const sourceSegments = displayPath(sourceValue).split(" / ").map(canonicalName).filter(Boolean);
  const candidateSegments = displayPath(candidateValue).split(" / ").map(canonicalName).filter(Boolean);
  if (!sourceSegments.length || !candidateSegments.length) return false;
  return sourceSegments.some(source => candidateSegments.some(candidate => (
    source === candidate || source.includes(candidate) || candidate.includes(source) || nameSimilarityScore(source, candidate) >= 0.5
  )));
}

function nameSimilarityScore(left: string, right: string) {
  if (!left || !right) return 0;
  if (left === right) return 2;
  if (left.includes(right) || right.includes(left)) return 1.25;
  const leftPairs = characterPairs(left);
  const rightPairs = characterPairs(right);
  if (!leftPairs.size || !rightPairs.size) return left[0] === right[0] ? 0.1 : 0;
  let overlap = 0;
  for (const pair of leftPairs) if (rightPairs.has(pair)) overlap += 1;
  return (2 * overlap) / (leftPairs.size + rightPairs.size);
}

function characterPairs(value: string) {
  const pairs = new Set<string>();
  for (let index = 0; index < value.length - 1; index += 1) pairs.add(value.slice(index, index + 2));
  return pairs;
}

function businessContextForResolution(resolution: ImportRowResolution) {
  if (!isNormalizedOrder(resolution.row.normalized)) return "";
  return [resolution.row.normalized.productCode, resolution.row.normalized.productName, resolution.row.normalized.specification]
    .map(value => value.trim()).filter(Boolean).join(" · ").slice(0, 500);
}

function opaqueToken(value: string, length: number) {
  return createHash("sha256").update(`zhixu-data-import-v1\u0000${value}`, "utf8").digest("hex").slice(0, length);
}

function matchCustomer(customers: CustomerRecord[], name: string, taxNumber: string) {
  const tax = canonicalTax(taxNumber);
  if (/^[0-9A-Z]{15,20}$/.test(tax)) return customers.filter(customer => canonicalTax(customer.tax_number) === tax);
  // A non-empty but malformed tax number is positive conflicting evidence. It
  // must be corrected instead of silently falling back to a same-name entity.
  if (tax) return [];
  const normalizedName = canonicalName(name);
  return normalizedName ? customers.filter(customer => canonicalName(customer.name) === normalizedName) : [];
}

function safeNormalizedDepartmentPath(sourceValue: string, candidateValue: string) {
  const source = displayPath(sourceValue);
  const candidate = displayPath(candidateValue);
  if (!source || !candidate) return null;
  const normalizeSegment = (value: string) => value.trim().toLocaleLowerCase().replaceAll(/[\s_\-—（）()]/g, "");
  const sourceSegments = source.split(" / ").map(normalizeSegment);
  const candidateSegments = candidate.split(" / ").map(normalizeSegment);
  if (sourceSegments.length !== candidateSegments.length) return null;
  return sourceSegments.every((segment, index) => segment === candidateSegments[index]) ? candidate : null;
}
function validatedDepartmentPath(value: string) {
  const candidate = displayPath(value);
  if (!candidate || candidate.length > 500) return null;
  const segments = candidate.split(" / ");
  if (segments.length > 8 || segments.some(segment => !segment || segment.length > 100 || /[\u0000-\u001F\u007F]/.test(segment))) return null;
  return candidate;
}

function displayPath(value: string) {
  return value.split(/\s*(?:\/|\\|>|＞|—>|→|\||、)\s*/).map(item => item.trim()).filter(Boolean).join(" / ");
}

export function canonicalPath(value: string) { return value.split("/").map(canonicalName).filter(Boolean).join("/"); }
export function canonicalName(value: string) { return value.trim().toLocaleLowerCase().replaceAll(/[\s_\-—（）()]/g, ""); }
export function canonicalTax(value: unknown) { return String(value ?? "").trim().replaceAll(/\s+/g, "").toUpperCase(); }
