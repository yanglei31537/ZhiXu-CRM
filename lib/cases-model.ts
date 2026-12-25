export const caseStatus = { open: "待处理", working: "处理中", answered: "已答复", closed: "已结案" };
export const caseAction = {
  create: "创建工单", follow: "记录跟进", assign: "调整负责人", attach: "关联来信", shipping: "核对发货",
  answer: "登记答复", close: "结案", reopen: "重新受理", escalate: "超时升级",
};

export type CaseRow = {
  id: number; revision: number; status: keyof typeof caseStatus; title: string;
  customer_id: number; customer: string; owner_user_id: number; owner: string; due_at: string;
  escalated_at: string | null; answered_at: string | null; closed_at: string | null; overdue: boolean;
};
export type CaseList = { items: CaseRow[]; more: boolean; pending: number; late: number };
export type CaseOptions = {
  customers: { id: number; name: string; code: string }[];
  owners: { id: number; name: string }[]; admin: boolean;
};
export type CaseMail = {
  customer_id: number; customer: string; code: string; subject: string; contact: string;
  matched: { id: number; title: string; status: CaseRow["status"]; revision: number; linked: boolean } | null;
};
export type ShippedLine = {
  id: number; order_id: number; order_number: string; document_number: string; business_date: string;
  product_id: number; product_name: string; product_code: string; quantity: string; unit: string; batch_number: string;
};
type CaseReturn = {
  id: number; return_number: string; quantity: string; business_date: string;
  credit_number?: string; credit_total?: string; credited?: string;
};
type CaseBill = {
  id: number; bill_number: string; allocated: string; refunded: string; reversed: string; net_refund: string; due: string;
};
export type CaseDetail = {
  item: CaseRow; admin: boolean;
  events: {
    revision: number; action: keyof typeof caseAction; owner: string; note: string; actor: string; created_at: string;
    due_at: string; subject: string | null; activity_id: number | null;
    shipment_line_id: number | null; replacement_line_id: number | null;
  }[];
  hasOlder: boolean;
  shipping: null | {
    original: ShippedLine | null; replacement: ShippedLine | null;
    returns: CaseReturn[]; bills: CaseBill[] | null;
  };
};
