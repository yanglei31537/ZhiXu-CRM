import { migrationWorkspaceMutation } from "../../../../../../lib/migration-workspace-http";
export const runtime = "nodejs";
export async function POST(request: Request, context: { params: Promise<{ id: string }> }) { return migrationWorkspaceMutation(request, context, "validate"); }
