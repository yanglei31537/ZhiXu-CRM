/** Explicit loopback-only standalone edition. Never inferred from request headers. */
export function isLocalDesktopRuntime(env: NodeJS.ProcessEnv = process.env) {
  return env.APP_ENV === "production" && env.ZHIXU_LOCAL_DESKTOP === "1" && env.HOSTNAME === "127.0.0.1";
}
