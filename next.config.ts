import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // Development remains available without exposing its floating N menu to users.
  devIndicators: false,
  // Keep isolated HTTP regression runs from overwriting the user's live dev cache.
  distDir: process.env.ZHIXU_VALIDATION_MODE === "1" ? ".next-validation" : ".next",
  output: "standalone",
  // 开发机的 work 目录可能包含离线包、诊断日志和本地存储；生产服务使用
  // LOCAL_STORAGE_PATH，因此绝不能把它跟随文件追踪打进客户离线包。
  outputFileTracingExcludes: {
    "/*": ["./work/**", "./native/**"],
  },
  poweredByHeader: false,
  serverExternalPackages: ["ali-oss", "pg", "imapflow", "postal-mime", "yjs"],
  experimental: {
    serverActions: {
      bodySizeLimit: "20mb",
    },
  },
  async headers() {
    const securityHeaders = [
      { key: "X-Content-Type-Options", value: "nosniff" },
      { key: "X-Frame-Options", value: "DENY" },
      { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
      { key: "Permissions-Policy", value: "camera=(), microphone=(), geolocation=()" },
      { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    ];
    if (process.env.APP_ENV === "production") {
      securityHeaders.push({ key: "Strict-Transport-Security", value: "max-age=31536000; includeSubDomains" });
    }
    return [
      { source: "/(.*)", headers: securityHeaders },
      { source: "/api/:path*", headers: [{ key: "Cache-Control", value: "no-store" }] },
    ];
  },
};

export default nextConfig;
