/** Client-safe read contracts. Reservation quantities are not inventory or financial postings. */
export const SALES_RESERVATION_STATUSES = ["active", "partial", "released", "consumed", "closed"] as const;
export type SalesReservationStatus = typeof SALES_RESERVATION_STATUSES[number];
export type SalesReservationFilters = {
  q: string; orderId: number | null; orderItemId: number | null; warehouseId: number | null;
  productId: number | null; status: "" | SalesReservationStatus;
};
export type SalesReservationsQuery = {
  companyId: number; id: number | null; section: "" | "events"; page: number; pageSize: number;
  filters: SalesReservationFilters;
};
export type SalesReservation = {
  id: number; orderId: number; orderItemId: number; orderNumber: string; orderLineNumber: number;
  customerId: number; customerName: string; warehouseId: number; warehouseCode: string;
  warehouseName: string; warehouseStatus: string; productId: number; balanceId: number; batchNumber: string;
  /** These three fields are the immutable reservation product snapshot. */
  productCode: string; productName: string; unit: string;
  currentProductCode: string; currentProductName: string; currentProductUnit: string; currentProductStatus: string;
  quantity: string; releasedQuantity: string; consumedQuantity: string; remainingQuantity: string;
  status: SalesReservationStatus; eventCount: number; lastEventId: number | null;
  reason: string; requestId: string; createdById: number; createdBy: string; createdAt: string;
};
export type SalesReservationEvent = {
  id: number; reservationId: number; eventType: "release" | "consume"; quantity: string;
  releasedQuantityAfter: string; consumedQuantityAfter: string; remainingQuantityAfter: string;
  reason: string; requestId: string; createdById: number; createdBy: string; createdAt: string;
  shipmentId: number | null; shipmentLineId: number | null; inventoryDocumentId: number | null;
  inventoryDocumentLineId: number | null; movementId: number | null; documentNumber: string | null;
  shipmentBusinessDate: string | null;
};
type Basis = {
  companyId: number; snapshotBasis: "current_reservation_events";
  referenceDataBasis: "reservation_product_snapshot_and_current_references";
};
export type SalesReservationsList = Basis & {
  rows: SalesReservation[]; total: number; page: number; pageSize: number; filters: SalesReservationFilters;
};
export type SalesReservationDetail = Basis & { reservation: SalesReservation };
export type SalesReservationEvents = Basis & {
  reservationId: number; lastEventId: number | null; total: number; page: number; pageSize: number;
  events: SalesReservationEvent[];
};
export type SalesReservationsResponse = SalesReservationsList | SalesReservationDetail | SalesReservationEvents;
