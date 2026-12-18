import { AuthError } from "./auth";

export function assertLiveOrder(order: Record<string, unknown>, action: string) {
  if (order.migration_mode && order.migration_mode !== "live") {
    throw new AuthError(`历史迁移订单不能${action}。原单用于查询追溯；未结余额请通过期初往来承接，未完成交付请另建当前业务订单。`, 409, "historical_order_read_only");
  }
}
