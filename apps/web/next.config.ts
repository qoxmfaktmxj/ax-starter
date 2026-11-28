import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  output: "standalone",
  serverExternalPackages: ["imapflow", "mailparser", "nodemailer"],
  reactStrictMode: true,
  turbopack: { root: process.cwd() },
};

export default nextConfig;
