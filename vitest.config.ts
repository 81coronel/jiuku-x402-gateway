import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    // Integration tests spin up local HTTP servers and import viem, which can
    // be slow on cold starts / busy CI machines.
    testTimeout: 15000,
    hookTimeout: 20000,
  },
});
