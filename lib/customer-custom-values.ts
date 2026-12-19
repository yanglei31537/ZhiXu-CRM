import { isDeepStrictEqual } from "node:util";
import type { PostgresDatabase } from "../db/postgres-compat";
import { AuthError } from "./auth";
import { jsonRecord, jsonRecordForResponse, protectDefinedCustomValues } from "./enterprise-api-security";

type CustomerFieldType = "customer_group" | "customer" | "customer_org_unit";

// Call after taking the same row lock used by the business correction.
// Archived fields stay encrypted, and the audit log only records a change marker.
export async function updateCustomerFields(
  tx: PostgresDatabase, companyId: number, entity: CustomerFieldType, stored: unknown,
  input: unknown, changedFields: string[],
) {
  const previous = await jsonRecordForResponse(stored);
  const submitted = jsonRecord(input, "自定义字段");
  const encrypted = await protectDefinedCustomValues(tx, companyId, entity, submitted, previous);
  const comparable = (value: unknown) => value === "" || value == null || (Array.isArray(value) && !value.length) ? null : value;
  if (Object.entries(submitted).some(([key, value]) => !isDeepStrictEqual(comparable(value), comparable(previous[key])))) {
    changedFields.push("customValues");
  }
  if (!changedFields.length) throw new AuthError("资料没有发生变化，无需保存", 400, "customer_unchanged");
  return encrypted;
}
