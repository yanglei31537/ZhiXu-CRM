import { operationRecoveryPost } from "../../../lib/operation-recovery-http";
export const runtime = "nodejs";
export async function POST(request: Request) { return operationRecoveryPost(request); }
