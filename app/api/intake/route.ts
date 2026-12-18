import { processIntake } from "../../../lib/intake-service";

export async function POST(request: Request) { return processIntake(request); }
