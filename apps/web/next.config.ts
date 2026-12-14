import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["exceljs", "imapflow", "mailparser", "nodemailer"],
  reactStrictMode: true,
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
