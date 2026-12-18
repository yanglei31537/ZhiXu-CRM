import { historicalOrderMigrationCommit } from "../../../../../../../lib/historical-order-migration-http";

export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) {
  return historicalOrderMigrationCommit(request, context);
}
