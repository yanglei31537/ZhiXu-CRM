import { ensureDatabase, jsonError, maskPhone } from "../../../db/runtime";
import { AuthError, requireCompanyPermission, requireMutationOrigin } from "../../../lib/auth";
import { bankAccountForResponse, encryptSecret } from "../../../lib/secrets";
import {
  assertOnlyKeys, enumValue, jsonRecordForResponse, noStore, optionalPositiveInteger,
  optionalText, plainObject, positiveInteger, protectDefinedCustomValues, requiredText, safeAuditJson,
} from "../../../lib/enterprise-api-security";

const READ_ENTITIES = ["all", "products", "categories", "brands", "suppliers"] as const;
const WRITE_ENTITIES = ["product", "category", "brand", "supplier"] as const;
const DEFAULT_PAGE_SIZE = 100;
const MAX_PAGE_SIZE = 200;

export async function GET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    const companyId = positiveInteger(params.get("companyId"), "\u516c\u53f8");
    const entity = enumValue(params.get("entity") || "all", READ_ENTITIES, "\u57fa\u7840\u8d44\u6599\u7c7b\u578b");
    const includeArchived = params.get("includeArchived") === "1";
    const q = optionalText(params.get("q"), "\u641c\u7d22\u5173\u952e\u8bcd", entity === "products" || entity === "all" ? 160 : 120);
    const page = pageNumber(params.get("page"));
    const pageSize = boundedPageSize(params.get("pageSize"));
    const offset = (page - 1) * pageSize;
    // Match employee input literally, including underscores and percent signs in imported codes.
    const searchPattern = `%${q.replace(/[\\%_]/g, "\\$&")}%`;
    const like = "ILIKE ? ESCAPE E'\\\\'";
    const auth = entity === "all"
      ? await requireProductOrSupplierRead(request, companyId)
      : await requireCompanyPermission(request, companyId, entity === "suppliers" ? "suppliers.read" : "products.read");
    const canReadProducts = auth.permissions.includes("products.read");
    const canReadSuppliers = auth.permissions.includes("suppliers.read");
    const filtering = request.method === "POST";
    if (filtering) {
      requireMutationOrigin(request);
      if (entity === "all") throw new AuthError("请选择要筛选的资料类型",400,"invalid_catalog_filter");
    }
    const engine = filtering ? await import("../../../lib/catalog-filter") : null;
    const query = engine ? await engine.readFilterRequest(request) : null;
    const database = await ensureDatabase();

    // Count, candidate scan and page must agree even during concurrent edits.
    async function list(db: Db) {
      if (query) await db.prepare("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY").run();
      const select = (source: Omit<import("../../../lib/catalog-filter").Source,"companyId">) =>
        engine && query ? engine.selectCatalog(db,{...source,companyId},query) : {clause:"",bindings:[],total:undefined,choices:undefined};
      const payload: Record<string, unknown> = {};
      const totals: Partial<Record<"products" | "suppliers", number>> = {};

      if ((entity === "all" && canReadProducts) || entity === "categories") {
        const where = "company_id=?" + (includeArchived?"":" AND status!='archived'");
        const selected = await select({entity:"categories",from:"product_categories",where,args:[companyId],order:"sort_order,code,id",offset:0});
        if (selected.choices) return noStore(Response.json(selected.choices));
        const result = await db.prepare(`SELECT id,company_id,parent_id,code,name,status,sort_order,revision,custom_values,created_at,updated_at,
          (SELECT pc.name FROM product_categories pc WHERE pc.id=product_categories.parent_id AND pc.company_id=product_categories.company_id) AS parent_name
          FROM product_categories WHERE ${where}${selected.clause} ORDER BY sort_order,code,id`)
          .bind(companyId,...selected.bindings).all<Record<string, unknown>>();
        payload.categories = await Promise.all(result.results.map(async row => ({
          id: Number(row.id), companyId: Number(row.company_id), parentId: nullableNumber(row.parent_id),
          parentName: String(row.parent_name ?? ""), code: String(row.code), name: String(row.name),
          status: String(row.status), sortOrder: Number(row.sort_order), revision: Number(row.revision),
          customValues: await jsonRecordForResponse(row.custom_values), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
        })));
      }
      if ((entity === "all" && canReadProducts) || entity === "brands") {
        const where = "company_id=?" + (includeArchived?"":" AND status!='archived'");
        const selected = await select({entity:"brands",from:"product_brands",where,args:[companyId],order:"code,id",offset:0});
        if (selected.choices) return noStore(Response.json(selected.choices));
        const result = await db.prepare(`SELECT id,company_id,code,name,status,revision,custom_values,created_at,updated_at
          FROM product_brands WHERE ${where}${selected.clause} ORDER BY code,id`)
          .bind(companyId,...selected.bindings).all<Record<string, unknown>>();
        payload.brands = await Promise.all(result.results.map(async row => ({
          id: Number(row.id), companyId: Number(row.company_id), code: String(row.code), name: String(row.name),
          status: String(row.status), revision: Number(row.revision), customValues: await jsonRecordForResponse(row.custom_values),
          createdAt: String(row.created_at), updatedAt: String(row.updated_at),
        })));
      }
      if ((entity === "all" && canReadSuppliers) || entity === "suppliers") {
        const archivedFilter = includeArchived ? "" : " AND status!='archived'";
        const fields = ["code", "name", "short_name", "tax_number", "purchasing_department", "purchaser_name", "contact_name"];
        const searchFilter = q ? ` AND (${fields.map(field => `${field} ${like}`).join(" OR ")})` : "";
        const searchBindings = q ? Array<string>(fields.length).fill(searchPattern) : [];
        const selected = await select({entity:"suppliers",from:"suppliers",where:"company_id=?"+archivedFilter+searchFilter,
          args:[companyId,...searchBindings],order:"code,id",offset,limit:pageSize});
        if (selected.choices) return noStore(Response.json(selected.choices));
        const [countRow, result] = await Promise.all([
          selected.total !== undefined ? {total:selected.total} : db.prepare(`SELECT COUNT(*) AS total FROM suppliers WHERE company_id=?${archivedFilter}${searchFilter}${selected.clause}`)
            .bind(companyId, ...searchBindings, ...selected.bindings).first<Record<string, unknown>>(),
          db.prepare(`SELECT id,company_id,code,name,short_name,tax_number,contact_name,contact_phone,address,bank_name,
            bank_account_encrypted,purchasing_department,purchaser_name,settlement_method,status,revision,custom_values,created_at,updated_at
          FROM suppliers WHERE company_id=?${archivedFilter}${searchFilter}${selected.clause} ORDER BY code,id LIMIT ? OFFSET ?`)
            .bind(companyId, ...searchBindings, ...selected.bindings, pageSize, selected.total===undefined ? offset : 0).all<Record<string, unknown>>(),
        ]);
        totals.suppliers = Number(countRow?.total ?? 0);
        payload.suppliers = await Promise.all(result.results.map(async row => ({
          id: Number(row.id), companyId: Number(row.company_id), code: String(row.code), name: String(row.name), shortName: String(row.short_name ?? ""),
          taxNumber: String(row.tax_number ?? ""), contactName: String(row.contact_name ?? ""), phone: maskPhone(String(row.contact_phone ?? "")),
          address: String(row.address ?? ""), bankName: String(row.bank_name ?? ""),
          bankAccountMasked: await bankAccountForResponse(String(row.bank_account_encrypted ?? ""), false),
          purchasingDepartment: String(row.purchasing_department ?? ""), purchaserName: String(row.purchaser_name ?? ""),
          settlementMethod: String(row.settlement_method ?? ""), status: String(row.status), revision: Number(row.revision),
          customValues: await jsonRecordForResponse(row.custom_values), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
        })));
      }
      if ((entity === "all" && canReadProducts) || entity === "products") {
        const supplierProjection = canReadSuppliers
          ? ",p.primary_supplier_id,s.name AS supplier_name"
          : ",NULL AS primary_supplier_id,'' AS supplier_name";
        const supplierJoin = canReadSuppliers ? "LEFT JOIN suppliers s ON s.id=p.primary_supplier_id AND s.company_id=p.company_id" : "";
        const archivedFilter = includeArchived ? "" : " AND p.status!='archived'";
        const fields = ["p.code", "p.name", "p.specification", "p.model", "p.barcode", "c.name", "b.name", ...(canReadSuppliers ? ["s.name"] : [])];
        // The uncorrelated membership test scopes external codes once per query.
        // Multiple source systems matching a product must not multiply the count or page rows.
        const searchFilter = q ? ` AND (${fields.map(field => `${field} ${like}`).join(" OR ")}
          OR p.id IN (SELECT e.product_id FROM product_external_codes e WHERE e.company_id=? AND e.external_code ${like}))` : "";
        const searchBindings = q ? [...Array<string>(fields.length).fill(searchPattern), companyId, searchPattern] : [];
        const selected = await select({entity:"products",
          from:`products p LEFT JOIN product_categories c ON c.id=p.category_id AND c.company_id=p.company_id
            LEFT JOIN product_brands b ON b.id=p.brand_id AND b.company_id=p.company_id ${supplierJoin}`,
          where:"p.company_id=?"+archivedFilter+searchFilter,args:[companyId,...searchBindings],order:"p.code,p.id",offset,limit:pageSize});
        if (selected.choices) return noStore(Response.json(selected.choices));
        const [countRow, productResult] = await Promise.all([
          selected.total !== undefined ? {total:selected.total} : db.prepare(`SELECT COUNT(*) AS total FROM products p
            LEFT JOIN product_categories c ON c.id=p.category_id AND c.company_id=p.company_id
            LEFT JOIN product_brands b ON b.id=p.brand_id AND b.company_id=p.company_id
            ${supplierJoin}
            WHERE p.company_id=?${archivedFilter}${searchFilter}${selected.clause}`)
            .bind(companyId, ...searchBindings, ...selected.bindings).first<Record<string, unknown>>(),
          db.prepare(`SELECT p.id,p.company_id,p.category_id,p.brand_id,p.code,p.name,p.specification,p.model,p.barcode,
              p.unit,p.tax_rate,p.status,p.revision,p.custom_values,p.created_at,p.updated_at,c.name AS category_name,b.name AS brand_name${supplierProjection}
            FROM products p LEFT JOIN product_categories c ON c.id=p.category_id AND c.company_id=p.company_id
            LEFT JOIN product_brands b ON b.id=p.brand_id AND b.company_id=p.company_id
            ${supplierJoin}
            WHERE p.company_id=?${archivedFilter}${searchFilter}${selected.clause} ORDER BY p.code,p.id LIMIT ? OFFSET ?`)
            .bind(companyId, ...searchBindings, ...selected.bindings, pageSize, selected.total===undefined ? offset : 0).all<Record<string, unknown>>(),
        ]);
        totals.products = Number(countRow?.total ?? 0);
        const productIds = productResult.results.map(row => Number(row.id));
        const codeRows = productIds.length
          ? (await db.prepare(`SELECT id,product_id,source_system,external_code FROM product_external_codes
              WHERE company_id=? AND product_id IN (${productIds.map(() => "?").join(",")}) ORDER BY product_id,source_system,id`)
            .bind(companyId, ...productIds).all<Record<string, unknown>>()).results
          : [];
        const externalCodes = new Map<number, Array<Record<string, unknown>>>();
        for (const row of codeRows) {
          const productId = Number(row.product_id);
          const values = externalCodes.get(productId) ?? [];
          values.push({ id: Number(row.id), sourceSystem: String(row.source_system), externalCode: String(row.external_code) });
          externalCodes.set(productId, values);
        }
        payload.products = await Promise.all(productResult.results.map(async row => ({
          id: Number(row.id), companyId: Number(row.company_id), categoryId: nullableNumber(row.category_id), brandId: nullableNumber(row.brand_id),
          primarySupplierId: nullableNumber(row.primary_supplier_id), categoryName: String(row.category_name ?? ""), brandName: String(row.brand_name ?? ""),
          supplierName: String(row.supplier_name ?? ""), code: String(row.code), name: String(row.name), specification: String(row.specification ?? ""),
          model: String(row.model ?? ""), barcode: String(row.barcode ?? ""), unit: String(row.unit ?? ""), taxRate: Number(row.tax_rate ?? 0),
          status: String(row.status), revision: Number(row.revision), externalCodes: externalCodes.get(Number(row.id)) ?? [],
          customValues: await jsonRecordForResponse(row.custom_values), createdAt: String(row.created_at), updatedAt: String(row.updated_at),
        })));
      }
      if (entity === "products" || entity === "suppliers") {
        const total = totals[entity] ?? 0;
        payload.pagination = pagination(entity, page, pageSize, total, q);
      } else if (entity === "all") {
        const total = (totals.products ?? 0) + (totals.suppliers ?? 0);
        payload.pagination = { entity, page, pageSize, total, q, totals };
      }
      return noStore(Response.json(payload));
    }
    return await (query ? database.transaction(list) : list(database));
  } catch (error) { return jsonError(error); }
}

async function requireProductOrSupplierRead(request: Request, companyId: number) {
  try {
    return await requireCompanyPermission(request, companyId, "products.read");
  } catch (error) {
    if (!(error instanceof AuthError) || error.code !== "permission_denied") throw error;
    return requireCompanyPermission(request, companyId, "suppliers.read");
  }
}

export async function POST(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    const companyId = positiveInteger(payload.companyId, "\u516c\u53f8");
    const entity = enumValue(payload.entity, WRITE_ENTITIES, "\u57fa\u7840\u8d44\u6599\u7c7b\u578b");
    const permission = entity === "supplier" ? "suppliers.write" as const : "products.write" as const;
    const auth = await requireCompanyPermission(request, companyId, permission);
    const db = await ensureDatabase();
    const created = await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      if (entity === "category") return createCategory(transaction, payload, companyId, auth.user.id, auth.user.displayName);
      if (entity === "brand") return createBrand(transaction, payload, companyId, auth.user.id, auth.user.displayName);
      if (entity === "supplier") return createSupplier(transaction, payload, companyId, auth.user.id, auth.user.displayName);
      return createProduct(transaction, payload, companyId, auth.user.id, auth.user.displayName);
    });
    return Response.json(created, { status: 201 });
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "\u7f16\u7801\u3001\u7a0e\u53f7\u3001\u6761\u7801\u6216\u5916\u90e8\u7f16\u7801\u5df2\u5b58\u5728" }, { status: 409 });
    return jsonError(error);
  }
}

type Db = Awaited<ReturnType<typeof ensureDatabase>>;

const MASTER_TABLES = { product: "products", category: "product_categories", brand: "product_brands", supplier: "suppliers" } as const;
const MASTER_FIELDS = {
  product: ["code", "name", "specification", "model", "barcode", "unit", "taxRate", "categoryId", "brandId", "supplierId", "primarySupplierId"],
  category: ["code", "name", "parentId", "sortOrder"],
  brand: ["code", "name"],
  supplier: ["code", "name", "shortName", "taxNumber", "contactName", "phone", "contactPhone", "address", "bankName", "bankAccount", "purchasingDepartment", "purchaserName", "settlementMethod"],
} as const;

/** Partial updates preserve external-code mappings and encrypted custom values. */
export async function PATCH(request: Request) {
  try {
    requireMutationOrigin(request);
    const payload = plainObject(await request.json());
    const companyId = positiveInteger(payload.companyId, "公司");
    const entity = enumValue(payload.entity, WRITE_ENTITIES, "基础资料类型");
    const id = positiveInteger(payload.id, "资料编号");
    const revision = positiveInteger(payload.revision, "资料版本");
    assertOnlyKeys(payload, ["companyId", "entity", "id", "revision", "status", "reason", "customValues", ...MASTER_FIELDS[entity]]);
    const reason = requiredText(payload.reason, "修改原因", 500);
    const auth = await requireCompanyPermission(request, companyId, entity === "supplier" ? "suppliers.write" : "products.write");
    const db = await ensureDatabase();
    const result = await db.transaction(async transaction => {
      await lockCompany(transaction, companyId);
      const table = MASTER_TABLES[entity];
      const before = await transaction.prepare(`SELECT * FROM ${table} WHERE id=? AND company_id=? FOR UPDATE`)
        .bind(id, companyId).first<Record<string, unknown>>();
      if (!before) throw new AuthError("资料不存在或不属于当前公司", 404, "master_record_missing");
      if (Number(before.revision) !== revision) throw new AuthError("资料已被其他人修改，请刷新后重试", 409, "revision_conflict");
      const updates: Record<string, string | number | null> = {};
      const text = (key: string, column: string, label: string, max: number, required = false) => {
        if (Object.hasOwn(payload, key)) updates[column] = required ? requiredText(payload[key], label, max) : optionalText(payload[key], label, max);
      };
      if (Object.hasOwn(payload, "code")) updates.code = normalizedCode(payload.code, "编码");
      text("name", "name", "名称", entity === "product" ? 240 : entity === "supplier" ? 200 : 160, true);
      if (Object.hasOwn(payload, "status")) updates.status = recordStatus(payload.status);
      if (entity === "product") {
        text("specification", "specification", "规格", 300); text("model", "model", "型号", 160);
        text("barcode", "barcode", "条码", 100); text("unit", "unit", "单位", 50);
        if (Object.hasOwn(updates, "unit") && updates.unit !== String(before.unit ?? "")) {
          const referenced = await transaction.prepare(`SELECT 1 AS used WHERE
            EXISTS (SELECT 1 FROM inventory_movements WHERE product_id=? AND company_id=?) OR
            EXISTS (SELECT 1 FROM purchase_order_lines WHERE product_id=? AND company_id=?) OR
            EXISTS (SELECT 1 FROM order_items WHERE product_id=? AND company_id=?) OR
            EXISTS (SELECT 1 FROM production_boms WHERE product_id=? AND company_id=?) OR
            EXISTS (SELECT 1 FROM production_bom_lines WHERE product_id=? AND company_id=?) OR
            EXISTS (SELECT 1 FROM inventory_opening_lines WHERE product_id=? AND company_id=?) OR
            EXISTS (SELECT 1 FROM inventory_transfer_lines WHERE product_id=? AND company_id=?)`)
            .bind(id, companyId, id, companyId, id, companyId, id, companyId, id, companyId, id, companyId, id, companyId).first();
          if (referenced) throw new AuthError("商品已有订单、库存或生产 BOM 引用（含归档版本），不能直接改变计量单位。不同包装或单位请建立独立商品，避免把箱数当作件数。", 409, "product_unit_in_use");
        }
        if (Object.hasOwn(payload, "taxRate")) updates.tax_rate = numberInRange(payload.taxRate, 0, 1, "税率");
        for (const [key, column, referenceTable, label] of [
          ["categoryId", "category_id", "product_categories", "商品分类"], ["brandId", "brand_id", "product_brands", "品牌"],
          [Object.hasOwn(payload, "primarySupplierId") ? "primarySupplierId" : "supplierId", "primary_supplier_id", "suppliers", "默认供应商"],
        ] as const) {
          if (!Object.hasOwn(payload, key)) continue;
          const reference = optionalPositiveInteger(payload[key], label);
          if (reference && reference !== Number(before[column])) await requireReference(transaction, referenceTable, reference, companyId, label);
          updates[column] = reference;
        }
      }
      if (entity === "category") {
        if (Object.hasOwn(payload, "parentId")) {
          const parentId = optionalPositiveInteger(payload.parentId, "上级分类");
          if (parentId) {
            if (parentId === id) throw new AuthError("分类不能属于自身", 400, "category_cycle");
            if (parentId !== Number(before.parent_id)) await requireReference(transaction, "product_categories", parentId, companyId, "上级分类");
            const cycle = await transaction.prepare(`WITH RECURSIVE descendants(id) AS (
              SELECT id FROM product_categories WHERE company_id=? AND id=? UNION
              SELECT c.id FROM product_categories c JOIN descendants d ON c.parent_id=d.id WHERE c.company_id=?
            ) SELECT id FROM descendants WHERE id=?`).bind(companyId, id, companyId, parentId).first();
            if (cycle) throw new AuthError("上级分类不能是当前分类的下级", 400, "category_cycle");
          }
          updates.parent_id = parentId;
        }
        if (Object.hasOwn(payload, "sortOrder")) updates.sort_order = integerInRange(payload.sortOrder, 0, 1_000_000, 0, "排序");
        if (updates.status === "archived") {
          const child = await transaction.prepare("SELECT id FROM product_categories WHERE company_id=? AND parent_id=? AND status='active' LIMIT 1").bind(companyId, id).first();
          if (child) throw new AuthError("请先归档或移走启用中的下级分类", 409, "category_has_children");
        }
        if (updates.status === "active" && before.status === "archived") {
          const parentId = Object.hasOwn(updates, "parent_id") ? updates.parent_id : before.parent_id;
          if (parentId) await requireReference(transaction, "product_categories", Number(parentId), companyId, "上级分类");
        }
      }
      if (entity === "supplier") {
        for (const [key, column, label, max] of [
          ["shortName", "short_name", "简称", 100], ["contactName", "contact_name", "联系人", 100],
          ["address", "address", "地址", 500], ["bankName", "bank_name", "开户行", 200],
          ["purchasingDepartment", "purchasing_department", "采购部门", 200], ["purchaserName", "purchaser_name", "采购员", 100],
          ["settlementMethod", "settlement_method", "结算方式", 100],
        ] as const) text(key, column, label, max);
        if (Object.hasOwn(payload, "taxNumber")) {
          const taxNumber = optionalText(payload.taxNumber, "税号", 64).toUpperCase();
          if (taxNumber && !/^[0-9A-Z]{15,20}$/.test(taxNumber)) throw new AuthError("税号必须是 15-20 位数字或大写字母", 400, "invalid_tax_number");
          updates.tax_number = taxNumber || null;
        }
        if (Object.hasOwn(payload, "phone") || Object.hasOwn(payload, "contactPhone")) {
          const phone = optionalText(payload.contactPhone ?? payload.phone, "联系电话", 32);
          if (/[*•]{3,}/.test(phone)) throw new AuthError("联系电话不能提交脱敏值，请输入完整新号码或留空保留", 400, "masked_value_submitted");
          updates.contact_phone = phone || null;
        }
        if (Object.hasOwn(payload, "bankAccount")) {
          const account = optionalText(payload.bankAccount, "银行账号", 100);
          if (/[*•]{3,}/.test(account)) throw new AuthError("银行账号不能提交脱敏值", 400, "masked_value_submitted");
          updates.bank_account_encrypted = await encryptSecret(account);
        }
      }
      let customValueChanges: { before: Record<string, unknown>; after: Record<string, unknown> } | undefined;
      if (Object.hasOwn(payload, "customValues")) {
        const previousValues = await jsonRecordForResponse(before.custom_values);
        updates.custom_values = await protectDefinedCustomValues(transaction, companyId,
          entity === "category" ? "product_category" : entity === "brand" ? "product_brand" : entity,
          payload.customValues, previousValues);
        const nextValues = await jsonRecordForResponse(updates.custom_values);
        const changedKeys = Object.keys(payload.customValues as Record<string, unknown>).filter(key => JSON.stringify(previousValues[key]) !== JSON.stringify(nextValues[key]));
        customValueChanges = { before: Object.fromEntries(changedKeys.map(key => [key, previousValues[key] ?? null])), after: Object.fromEntries(changedKeys.map(key => [key, nextValues[key] ?? null])) };
      }
      if (!Object.keys(updates).length) throw new AuthError("没有提交需要修改的字段", 400, "empty_update");
      const keys = Object.keys(updates);
      const updated = await transaction.prepare(`UPDATE ${table} SET ${keys.map(key => `${key}=?${key === "custom_values" ? "::jsonb" : ""}`).join(",")},revision=revision+1,updated_at=CURRENT_TIMESTAMP
        WHERE id=? AND company_id=? AND revision=? RETURNING revision`).bind(...keys.map(key => updates[key]), id, companyId, revision).first<{ revision: number }>();
      if (!updated) throw new AuthError("资料版本冲突，请刷新后重试", 409, "revision_conflict");
      const auditSnapshot = (record: Record<string, unknown>) => Object.fromEntries(Object.entries(record).filter(([key]) => !["bank_account_encrypted", "custom_values", "contact_phone"].includes(key)));
      await transaction.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json) VALUES (?,?,?,?,?,?,?)`)
        .bind(companyId, auth.user.id, auth.user.displayName, updates.status === "archived" ? "archive" : updates.status === "active" && before.status === "archived" ? "restore" : "update",
          entity === "category" ? "product_category" : entity === "brand" ? "product_brand" : entity, String(id), safeAuditJson({
            reason, changedFields: keys, before: auditSnapshot(before), after: auditSnapshot({ ...before, ...updates, revision: Number(updated.revision) }),
            previousRevision: revision, nextRevision: Number(updated.revision), customValuesPreserved: !Object.hasOwn(payload, "customValues"),
            historicalCustomValuesPreserved: true, customFieldKeys: Object.hasOwn(payload, "customValues") ? Object.keys(payload.customValues as Record<string, unknown>) : [],
            customValueChanges,
          })).run();
      return { ok: true, entity, id, revision: Number(updated.revision) };
    });
    return noStore(Response.json(result));
  } catch (error) {
    if ((error as { code?: string }).code === "23505") return Response.json({ error: "编码、税号或条码已存在" }, { status: 409 });
    return jsonError(error);
  }
}

async function createCategory(db: Db, payload: Record<string, unknown>, companyId: number, userId: number, actor: string) {
  assertOnlyKeys(payload, ["entity", "companyId", "parentId", "code", "name", "status", "sortOrder", "customValues"]);
  const parentId = optionalPositiveInteger(payload.parentId, "\u4e0a\u7ea7\u5206\u7c7b");
  if (parentId) await requireReference(db, "product_categories", parentId, companyId, "\u4e0a\u7ea7\u5206\u7c7b");
  const code = normalizedCode(payload.code, "\u5206\u7c7b\u7f16\u7801");
  const name = requiredText(payload.name, "\u5206\u7c7b\u540d\u79f0", 160);
  const status = recordStatus(payload.status);
  const sortOrder = integerInRange(payload.sortOrder, 0, 1_000_000, 0, "\u6392\u5e8f");
  const customValues = await protectDefinedCustomValues(db, companyId, "product_category", payload.customValues);
  const row = await db.prepare(`INSERT INTO product_categories (company_id,parent_id,code,name,status,sort_order,custom_values)
    VALUES (?,?,?,?,?,?,?::jsonb) RETURNING id,revision`).bind(companyId, parentId, code, name, status, sortOrder, customValues).first<{ id: number; revision: number }>();
  if (!row) throw new Error("\u5546\u54c1\u5206\u7c7b\u521b\u5efa\u5931\u8d25");
  await audit(db, companyId, userId, actor, "product_category", row.id, { code, name, parentId, customValues: payload.customValues });
  return { entity: "category", id: Number(row.id), revision: Number(row.revision) };
}

async function createBrand(db: Db, payload: Record<string, unknown>, companyId: number, userId: number, actor: string) {
  assertOnlyKeys(payload, ["entity", "companyId", "code", "name", "status", "customValues"]);
  const code = normalizedCode(payload.code, "\u54c1\u724c\u7f16\u7801");
  const name = requiredText(payload.name, "\u54c1\u724c\u540d\u79f0", 160);
  const status = recordStatus(payload.status);
  const customValues = await protectDefinedCustomValues(db, companyId, "product_brand", payload.customValues);
  const row = await db.prepare(`INSERT INTO product_brands (company_id,code,name,status,custom_values)
    VALUES (?,?,?,?,?::jsonb) RETURNING id,revision`).bind(companyId, code, name, status, customValues).first<{ id: number; revision: number }>();
  if (!row) throw new Error("\u54c1\u724c\u521b\u5efa\u5931\u8d25");
  await audit(db, companyId, userId, actor, "product_brand", row.id, { code, name, customValues: payload.customValues });
  return { entity: "brand", id: Number(row.id), revision: Number(row.revision) };
}

async function createSupplier(db: Db, payload: Record<string, unknown>, companyId: number, userId: number, actor: string) {
  assertOnlyKeys(payload, ["entity", "companyId", "code", "name", "shortName", "taxNumber", "contactName", "contactPhone", "phone", "address",
    "bankName", "bankAccount", "purchasingDepartment", "purchaserName", "settlementMethod", "status", "customValues"]);
  const code = normalizedCode(payload.code, "\u4f9b\u5e94\u5546\u7f16\u7801");
  const name = requiredText(payload.name, "\u4f9b\u5e94\u5546\u540d\u79f0", 200);
  const shortName = optionalText(payload.shortName, "\u4f9b\u5e94\u5546\u7b80\u79f0", 100);
  const taxNumber = optionalText(payload.taxNumber, "\u7a0e\u53f7", 64).toLocaleUpperCase();
  if (taxNumber && !/^[0-9A-Z]{15,20}$/.test(taxNumber)) throw new AuthError("\u7a0e\u53f7\u5fc5\u987b\u662f 15-20 \u4f4d\u6570\u5b57\u6216\u5927\u5199\u5b57\u6bcd", 400, "invalid_tax_number");
  const contactName = optionalText(payload.contactName, "\u8054\u7cfb\u4eba", 100);
  const phone = optionalText(payload.contactPhone ?? payload.phone, "\u8054\u7cfb\u7535\u8bdd", 32);
  const address = optionalText(payload.address, "\u5730\u5740", 500);
  const bankName = optionalText(payload.bankName, "\u5f00\u6237\u884c", 200);
  const bankAccount = optionalText(payload.bankAccount, "\u94f6\u884c\u8d26\u53f7", 100);
  const bankAccountEncrypted = await encryptSecret(bankAccount);
  const purchasingDepartment = optionalText(payload.purchasingDepartment, "\u91c7\u8d2d\u90e8\u95e8", 200);
  const purchaserName = optionalText(payload.purchaserName, "\u91c7\u8d2d\u5458", 100);
  const settlementMethod = optionalText(payload.settlementMethod, "\u7ed3\u7b97\u65b9\u5f0f", 100);
  const status = recordStatus(payload.status);
  const customValues = await protectDefinedCustomValues(db, companyId, "supplier", payload.customValues);
  const row = await db.prepare(`INSERT INTO suppliers
    (company_id,code,name,short_name,tax_number,contact_name,contact_phone,address,bank_name,bank_account_encrypted,
     purchasing_department,purchaser_name,settlement_method,status,custom_values)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id,revision`).bind(
    companyId, code, name, shortName, taxNumber || null, contactName || null, phone || null, address, bankName, bankAccountEncrypted,
    purchasingDepartment, purchaserName, settlementMethod, status, customValues,
  ).first<{ id: number; revision: number }>();
  if (!row) throw new Error("\u4f9b\u5e94\u5546\u521b\u5efa\u5931\u8d25");
  await audit(db, companyId, userId, actor, "supplier", row.id, {
    code, name, hasTaxNumber: Boolean(taxNumber), hasBankAccount: Boolean(bankAccount), customValues: payload.customValues,
  });
  return { entity: "supplier", id: Number(row.id), revision: Number(row.revision) };
}

async function createProduct(db: Db, payload: Record<string, unknown>, companyId: number, userId: number, actor: string) {
  assertOnlyKeys(payload, ["entity", "companyId", "categoryId", "brandId", "primarySupplierId", "supplierId", "code", "name", "specification", "model", "barcode", "unit", "taxRate", "status", "externalCodes", "customValues"]);
  const categoryId = optionalPositiveInteger(payload.categoryId, "\u5546\u54c1\u5206\u7c7b");
  const brandId = optionalPositiveInteger(payload.brandId, "\u54c1\u724c");
  const primarySupplierId = optionalPositiveInteger(payload.primarySupplierId ?? payload.supplierId, "\u9996\u9009\u4f9b\u5e94\u5546");
  if (categoryId) await requireReference(db, "product_categories", categoryId, companyId, "\u5546\u54c1\u5206\u7c7b");
  if (brandId) await requireReference(db, "product_brands", brandId, companyId, "\u54c1\u724c");
  if (primarySupplierId) await requireReference(db, "suppliers", primarySupplierId, companyId, "\u9996\u9009\u4f9b\u5e94\u5546");
  const code = normalizedCode(payload.code, "\u5546\u54c1\u7f16\u7801");
  const name = requiredText(payload.name, "\u5546\u54c1\u540d\u79f0", 240);
  const specification = optionalText(payload.specification, "\u89c4\u683c", 300);
  const model = optionalText(payload.model, "\u578b\u53f7", 160);
  const barcode = optionalText(payload.barcode, "\u6761\u7801", 100);
  const unit = optionalText(payload.unit, "\u8ba1\u91cf\u5355\u4f4d", 50);
  const taxRate = numberInRange(payload.taxRate ?? 0.13, 0, 1, "\u7a0e\u7387");
  const status = recordStatus(payload.status);
  const codes = externalCodes(payload.externalCodes);
  const customValues = await protectDefinedCustomValues(db, companyId, "product", payload.customValues);
  const row = await db.prepare(`INSERT INTO products
    (company_id,category_id,brand_id,primary_supplier_id,code,name,specification,model,barcode,unit,tax_rate,status,custom_values)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?::jsonb) RETURNING id,revision`).bind(
    companyId, categoryId, brandId, primarySupplierId, code, name, specification || null, model || null,
    barcode || null, unit || null, taxRate, status, customValues,
  ).first<{ id: number; revision: number }>();
  if (!row) throw new Error("\u5546\u54c1\u521b\u5efa\u5931\u8d25");
  for (const external of codes) await db.prepare(`INSERT INTO product_external_codes
    (company_id,product_id,source_system,external_code) VALUES (?,?,?,?)`).bind(companyId, row.id, external.sourceSystem, external.externalCode).run();
  await audit(db, companyId, userId, actor, "product", row.id, {
    code, name, categoryId, brandId, primarySupplierId, externalCodeSystems: codes.map(item => item.sourceSystem), customValues: payload.customValues,
  });
  return { entity: "product", id: Number(row.id), revision: Number(row.revision) };
}

async function lockCompany(db: Db, companyId: number) {
  const row = await db.prepare("SELECT id FROM companies WHERE id=? AND status='active' FOR UPDATE").bind(companyId).first();
  if (!row) throw new AuthError("\u516c\u53f8\u4e0d\u5b58\u5728\u6216\u5df2\u505c\u7528", 404, "company_not_found");
}

async function requireReference(db: Db, table: "product_categories" | "product_brands" | "suppliers", id: number, companyId: number, label: string) {
  const row = await db.prepare(`SELECT id FROM ${table} WHERE id=? AND company_id=? AND status='active' FOR UPDATE`).bind(id, companyId).first();
  if (!row) throw new AuthError(`${label}\u4e0d\u5b58\u5728\u3001\u5df2\u5f52\u6863\u6216\u4e0d\u5c5e\u4e8e\u5f53\u524d\u516c\u53f8`, 409, "scoped_reference_invalid");
}

async function audit(db: Db, companyId: number, userId: number, actor: string, entityType: string, entityId: number, detail: unknown) {
  await db.prepare(`INSERT INTO audit_logs (company_id,actor_user_id,actor,action,entity_type,entity_id,detail_json)
    VALUES (?,?,?,'create',?,?,?)`).bind(companyId, userId, actor, entityType, String(entityId), safeAuditJson(detail)).run();
}

function recordStatus(value: unknown) { return value == null || value === "" ? "active" : enumValue(value, ["active", "archived"] as const, "\u72b6\u6001"); }
function pageNumber(value: string | null) {
  if (value == null || value === "") return 1;
  const parsed = positiveInteger(value, "\u9875\u7801");
  if (parsed > 1_000_000) throw new AuthError("\u9875\u7801\u8d85\u51fa\u5141\u8bb8\u8303\u56f4", 400, "invalid_page");
  return parsed;
}
function boundedPageSize(value: string | null) {
  if (value == null || value === "") return DEFAULT_PAGE_SIZE;
  return Math.min(positiveInteger(value, "\u6bcf\u9875\u6761\u6570"), MAX_PAGE_SIZE);
}
function pagination(entity: "products" | "suppliers", page: number, pageSize: number, total: number, q: string) {
  return { entity, page, pageSize, total, totalPages: Math.ceil(total / pageSize), q };
}
function normalizedCode(value: unknown, label: string) {
  const code = requiredText(value, label, 100).toLocaleUpperCase();
  if (!/^[A-Z0-9][A-Z0-9._\/-]*$/.test(code)) throw new AuthError(`${label}\u53ea\u80fd\u4f7f\u7528\u5b57\u6bcd\u3001\u6570\u5b57\u53ca . _ / -`, 400, "invalid_code");
  return code;
}
function numberInRange(value: unknown, min: number, max: number, label: string) {
  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < min || parsed > max) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_number");
  return parsed;
}
function integerInRange(value: unknown, min: number, max: number, fallback: number, label: string) {
  if (value == null || value === "") return fallback;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < min || parsed > max) throw new AuthError(`${label}\u65e0\u6548`, 400, "invalid_integer");
  return parsed;
}
function externalCodes(value: unknown) {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > 50) throw new AuthError("\u5916\u90e8\u7f16\u7801\u4e0d\u80fd\u8d85\u8fc7 50 \u9879", 400, "invalid_external_codes");
  const seen = new Set<string>();
  return value.map((entry, index) => {
    const row = plainObject(entry, `\u7b2c ${index + 1} \u4e2a\u5916\u90e8\u7f16\u7801`);
    assertOnlyKeys(row, ["sourceSystem", "externalCode"]);
    const sourceSystem = requiredText(row.sourceSystem, "\u6765\u6e90\u7cfb\u7edf", 100);
    const externalCode = requiredText(row.externalCode, "\u5916\u90e8\u7f16\u7801", 160);
    const key = `${sourceSystem.toLocaleLowerCase()}\u0000${externalCode.toLocaleUpperCase()}`;
    if (seen.has(key)) throw new AuthError("\u5916\u90e8\u7f16\u7801\u91cd\u590d", 400, "duplicate_external_code");
    seen.add(key);
    return { sourceSystem, externalCode };
  });
}
function nullableNumber(value: unknown) { return value == null ? null : Number(value); }
