import { resolve } from "node:path";
import { defineConfig, externalizeDepsPlugin } from "electron-vite";
import { DEFAULT_PET_STORE_ORIGIN, resolvePetStoreBaseUrl } from "./src/main/petStoreEndpoint";

const publicStoreOrigin = process.env.PENGUIN_PET_STORE_PUBLIC_ORIGIN?.trim() ?? DEFAULT_PET_STORE_ORIGIN;
const publicStoreUrl = resolvePetStoreBaseUrl(publicStoreOrigin, true);
if (publicStoreOrigin && !publicStoreUrl) throw new Error("PENGUIN_PET_STORE_PUBLIC_ORIGIN must be a public HTTPS origin");

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()],
    define: { __PENGUIN_PET_STORE_PUBLIC_ORIGIN__: JSON.stringify(publicStoreUrl?.origin ?? "") },
  },
  preload: {
    build: {
      rollupOptions: {
        input: resolve("src/main/preload.ts"),
      },
    },
    plugins: [externalizeDepsPlugin()],
  },
  renderer: {
    resolve: {
      alias: {
        "@renderer": resolve("src/renderer"),
      },
    },
  },
});
