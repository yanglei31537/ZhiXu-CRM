import type { PostgresDatabase } from "../db/postgres-compat";

type Row = Record<string, unknown>;
export type OrderMigrationProvenance = {
  sourceGroupId: number; projectId: string; sourceProvider: string; externalOrderKey: string;
  sourceOrderNumber: string; businessDate: string; originalAmountExcludingTax: string;
  originalTaxAmount: string; originalAmountIncludingTax: string; originalLineCount: number;
  originalOutputCount: number; groupFingerprint: string;
  sourceRows: Array<{ recordId: number; recordRevision: number; fileId: string; fileName: string; sourceDocumentId: string; sourceSheet: string; sourceRowNumber: number; externalLineKey: string; entityType: string; sourceHash: string }>;
  relatedOrders: Array<{ id: number; orderNumber: string; customerName: string; orgUnitName: string; amountIncludingTax: string; migrationMode: string }>;
};

/** Public trace fields only. Raw/encrypted migration payloads are never returned. */
export async function getOrderMigrationProvenance(db: PostgresDatabase, companyId: number, orderId: number): Promise<OrderMigrationProvenance | null> {
  const group = await db.prepare(`SELECT g.id,g.project_id,g.source_provider,g.external_order_key,g.source_order_number,g.business_date,
      g.amount_excluding_tax::text,g.tax_amount::text,g.amount_including_tax::text,g.line_count,g.output_count,g.group_fingerprint
    FROM migration_order_outputs output JOIN migration_order_groups g ON g.id=output.group_id AND g.company_id=output.company_id
    WHERE output.company_id=? AND output.order_id=?`).bind(companyId, orderId).first<Row>();
  if (!group) return null;
  const groupId = Number(group.id);
  const [sources, outputs] = await Promise.all([
    db.prepare(`SELECT s.record_id,s.record_revision,s.file_id,d.original_name AS file_name,s.source_document_id,
        s.source_sheet,s.source_row_number,s.external_line_key,s.entity_type,s.source_hash
      FROM migration_order_sources s JOIN source_documents d ON d.id=s.source_document_id AND d.company_id=s.company_id
      WHERE s.company_id=? AND s.group_id=? AND (s.order_id=? OR s.entity_type='order')
      ORDER BY s.file_id,s.source_sheet,s.source_row_number,s.id`).bind(companyId, groupId, orderId).all<Row>(),
    db.prepare(`SELECT o.id,o.order_number,c.name AS customer_name,u.name AS org_unit_name,o.amount_including_tax::text,o.migration_mode
      FROM migration_order_outputs output JOIN orders o ON o.id=output.order_id AND o.company_id=output.company_id
      JOIN customers c ON c.id=o.customer_id AND c.company_id=o.company_id
      LEFT JOIN customer_org_units u ON u.id=o.org_unit_id AND u.customer_id=o.customer_id AND u.company_id=o.company_id
      WHERE output.company_id=? AND output.group_id=? ORDER BY o.id`).bind(companyId, groupId).all<Row>(),
  ]);
  return {
    sourceGroupId: groupId, projectId: String(group.project_id), sourceProvider: String(group.source_provider), externalOrderKey: String(group.external_order_key),
    sourceOrderNumber: String(group.source_order_number), businessDate: String(group.business_date), originalAmountExcludingTax: String(group.amount_excluding_tax),
    originalTaxAmount: String(group.tax_amount), originalAmountIncludingTax: String(group.amount_including_tax), originalLineCount: Number(group.line_count),
    originalOutputCount: Number(group.output_count), groupFingerprint: String(group.group_fingerprint),
    sourceRows: sources.results.map(row => ({ recordId: Number(row.record_id), recordRevision: Number(row.record_revision), fileId: String(row.file_id), fileName: String(row.file_name),
      sourceDocumentId: String(row.source_document_id), sourceSheet: String(row.source_sheet), sourceRowNumber: Number(row.source_row_number), externalLineKey: String(row.external_line_key ?? ""), entityType: String(row.entity_type), sourceHash: String(row.source_hash) })),
    relatedOrders: outputs.results.map(row => ({ id: Number(row.id), orderNumber: String(row.order_number), customerName: String(row.customer_name), orgUnitName: String(row.org_unit_name ?? ""), amountIncludingTax: String(row.amount_including_tax), migrationMode: String(row.migration_mode) })),
  };
}
