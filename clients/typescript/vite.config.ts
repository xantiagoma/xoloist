import { defineConfig } from "vite-plus";

export default defineConfig({
  test: {
    include: ["test/**/*.test.ts"],
    exclude: ["tmp/**", "node_modules/**", "dist/**", "examples/**"],
    globalSetup: ["./test/global-setup.ts"],
    testTimeout: 10_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      reporter: ["text", "html", "lcov"],
    },
  },
  lint: {
    ignorePatterns: ["tmp/**", "dist/**"],
  },
  fmt: {},
  staged: {
    "*.ts": ["vp fmt", "vp lint"],
  },
  pack: {
    entry: ["src/index.ts", "src/entry-node.ts", "src/entry-daemon.ts"],
    dts: true,
    format: ["esm", "cjs"],
    sourcemap: true,
  },
});
