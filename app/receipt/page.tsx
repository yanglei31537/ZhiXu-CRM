import type { Metadata } from "next";
import ExternalReceipt from "./ExternalReceipt";

export const metadata: Metadata = {
  title: "报价确认",
  robots: { index: false, follow: false, nocache: true },
  referrer: "no-referrer",
};

export default function ReceiptPage() {
  return <ExternalReceipt />;
}
