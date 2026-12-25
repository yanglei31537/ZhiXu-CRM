export type CustomerOverviewTarget = {
  module: "crm" | "quotations" | "orders" | "sales" | "returns" | "settlements";
  customerId: number; id?: number; entity?: "contact" | "opportunity" | "activity";
};
export type CustomerOverviewItem = {
  id: number; title: string; description?: string; status?: string; date?: string; amount?: string; owner?: string;
  target: CustomerOverviewTarget; sourceName?: string;
};
export type CustomerOverviewSection = {
  title: string; total: number; limit: number; hasMore: boolean; items: CustomerOverviewItem[]; target: CustomerOverviewTarget;
};
export type CustomerOverview = {
  customer: { id: number; companyId: number; name: string; status: string }; asOf: string;
  aliases: { id: number; name: string; code: string }[];
  mergedInto: { id: number; name: string; code: string } | null;
  permissions: { crm: boolean; quotations: boolean; sales: boolean; inventory: boolean; finance: boolean };
  summary: {
    contactCount?: number; activeOpportunityCount?: number; expectedOpportunityAmount?: string; openTaskCount?: number; overdueTaskCount?: number;
    sales?: { confirmedOrderCount: number; pendingOrderCount: number; cancelledOrderCount: number; confirmedOrderAmount: string };
    inventory?: { shipmentCount: number; returnCount: number; returnAmount: string };
    finance?: { billCount: number; grossReceivable: string; allocatedCredit: string; netReceivable: string; netCollected: string; outstanding: string; overdue: string; refundDue: string; unallocatedReturnCredit: string };
  };
  sections: Record<string, CustomerOverviewSection>;
};
