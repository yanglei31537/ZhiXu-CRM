import type { Metadata, Viewport } from "next";
import { headers } from "next/headers";
import "./globals.css";
import DesktopChrome from "./components/DesktopChrome";
import "./zhixu-theme.css";

export async function generateMetadata(): Promise<Metadata> {
  const requestHeaders = await headers();
  const host = requestHeaders.get("host") ?? "localhost:3000";
  const protocol = host.startsWith("localhost") || host.startsWith("127.0.0.1") ? "http" : "https";
  const metadataBase = new URL(`${protocol}://${host}`);
  return {
    metadataBase,
    applicationName: "智序企业管理系统",
    title: "智序企业管理系统",
    description: "客户、订单、税务与报表管理",
    manifest: "/manifest.webmanifest",
    icons: { icon: "/favicon.svg", shortcut: "/favicon.svg" },
    openGraph: {
      title: "智序企业管理系统",
      description: "客户、订单、税务与报表管理",
      type: "website",
    },
    twitter: {
      card: "summary_large_image",
      title: "智序企业管理系统",
      description: "客户、订单、税务与报表管理",
    },
  };
}

export const viewport: Viewport = {
  themeColor: "#174a7e",
};

export default function RootLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return <html lang="zh-CN"><body><DesktopChrome />{children}</body></html>;
}
