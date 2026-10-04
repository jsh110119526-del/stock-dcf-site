import type { Metadata } from "next";
import "./globals.css";
import "./result-spotlight.css";
import "./dcf-v2.css";
import "./assumption-path.css";

export const metadata: Metadata = {
  title: "估值研究所 | A股财报与DCF估值",
  description: "输入A股代码，自动读取财报，分析现金流并用可调整的DCF模型估算每股内在价值。",
  other: {
    "codex-preview": "development",
  },
  icons: {
    icon: "/favicon.svg",
    shortcut: "/favicon.svg",
  },
};

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode;
}>) {
  return (
    <html lang="zh-CN">
      <body className="antialiased">{children}</body>
    </html>
  );
}
