import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["exceljs", "imapflow", "mailparser", "nodemailer"],
  reactStrictMode: true,
  async rewrites() {
    const target =
      process.env.AX_CHAT_WS_TARGET ??
      (process.env.NODE_ENV === "development"
        ? "http://127.0.0.1:3011"
        : "http://ax-chat-events:3011");
    return [
      { source: "/api/chat/live", destination: `${target}/api/chat/live` },
    ];
  },
  async headers() {
    return ["/fonts/:path*", "/isu-symbol.svg"].map((source) => ({
      source,
      headers: [
        {
          key: "Cache-Control",
          value: "public, max-age=3600, must-revalidate",
        },
      ],
    }));
  },
  turbopack: { root: process.cwd() },
};

export default nextConfig;
