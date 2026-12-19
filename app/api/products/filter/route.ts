// A read-only POST keeps user-defined field values out of URLs and access logs.
// The list handler checks the origin, tenant and read permissions for this method.
export { GET as POST } from "../route";
