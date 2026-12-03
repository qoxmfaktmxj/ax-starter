import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

export default defineConfig({
  root: fileURLToPath(new URL(".", import.meta.url)),
  publicDir: "../web/public",
  resolve: { alias: { "@": fileURLToPath(new URL("../..", import.meta.url)) } },
  build: { assetsDir: "portal-assets" },
});
