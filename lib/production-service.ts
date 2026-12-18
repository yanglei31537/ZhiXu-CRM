// One implementation for production workflows; the compatibility entry point
// keeps existing integrations and scripts on the same audited service.
export { getProduction, getProductionBom, getProductionWorkOrder, mutateProduction, PRODUCTION_ACTIONS } from "./production-workflow-service";
