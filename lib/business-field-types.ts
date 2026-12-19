// Permissions here mirror the list/detail scope of the business record.
export const fieldPermissions = {
  quotation:["orders.read","quotations.read"],quotation_item:["orders.read","quotations.read"],
  invoice_request:["invoices.read"],migration_project:["migrations.read"],intake_review:["reviews.read"],
  contact:["customers.read","crm.read"],opportunity:["customers.read","crm.read"],activity:["customers.read","crm.read"],
  purchase_order:["suppliers.read"],purchase_receipt:["suppliers.read","inventory.read"],
  production_bom:["inventory.read","products.read"],production_work:["inventory.read","products.read"],
  opening:["inventory.read"],transfer:["inventory.read"],cash_account:["finance.read"],
  settlement_bill:["finance.read"],settlement_payment:["finance.read"],
  shipment:["orders.read","inventory.read"],reservation:["orders.read","inventory.read"],
  sales_return:["orders.read","inventory.read"],purchase_return:["suppliers.read","inventory.read"],
} as const;
export const extendedEntities = ["purchase_order","purchase_receipt","production_bom","production_work","transfer","opening","cash_account","settlement_bill","settlement_payment","shipment","reservation","sales_return","purchase_return","invoice_request","migration_project","intake_review"] as const;
export type ExtendedEntity = typeof extendedEntities[number];
export const isExtended = (name:string): name is ExtendedEntity => extendedEntities.some(k=>k===name);
