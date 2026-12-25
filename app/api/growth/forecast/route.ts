import { ensureDatabase, jsonError } from "../../../../db/runtime";
import { requireCompanyPermission } from "../../../../lib/auth";
import { noStore } from "../../../../lib/enterprise-api-security";
import { getForecast, parseForecastQuery } from "../../../../lib/forecast-service";

export async function GET(request: Request) {
  try {
    const input = parseForecastQuery(new URL(request.url).searchParams);
    const auth = await requireCompanyPermission(request, input.companyId, "crm.read");
    return noStore(Response.json(await getForecast(await ensureDatabase(), input, auth.permissions)));
  } catch (error) {
    return noStore(jsonError(error));
  }
}
