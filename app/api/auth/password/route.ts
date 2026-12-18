// Canonical account-settings endpoint. Keep /change-password as a backwards-
// compatible alias for clients built during the authentication rollout.
export { POST as PUT, POST } from "../change-password/route";
