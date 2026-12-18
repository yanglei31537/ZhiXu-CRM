import { historicalOrderMigrationGet } from "../../../../../../lib/historical-order-migration-http";

export const runtime = "nodejs";
export async function GET(request: Request, context: { params: Promise<{ id: string }> }) {
  return historicalOrderMigrationGet(request, context);
}
