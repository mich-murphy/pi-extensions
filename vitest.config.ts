import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { configDefaults, defineConfig } from "vitest/config";

const piTuiSharedWithPiCodingAgent = createRequire(
  import.meta.resolve("@earendil-works/pi-coding-agent"),
).resolve("@earendil-works/pi-tui");

const piAiExtensionView = new URL(
  "node_modules/@earendil-works/pi-coding-agent/dist/core/extensions/pi-ai-extension-view.js",
  import.meta.url,
).pathname;

if (!existsSync(piAiExtensionView)) {
  throw new Error(
    `Pi moved its pi-ai extension view; tests would load a different pi-ai than Pi gives extensions: ${piAiExtensionView}`,
  );
}

export default defineConfig({
  resolve: {
    alias: [
      { find: "@earendil-works/pi-tui", replacement: piTuiSharedWithPiCodingAgent },
      { find: /^@earendil-works\/pi-ai$/u, replacement: piAiExtensionView },
    ],
  },
  test: {
    include: ["packages/*/test/**/*.test.ts"],
    exclude: [...configDefaults.exclude, "**/onboarding-entry-native-properties.test.ts"],
    setupFiles: ["test-support/isolate-git.ts"],
    maxWorkers: 2,
    coverage: {
      provider: "istanbul",
      reporter: ["text", "json", "json-summary"],
      reportsDirectory: "coverage",
      include: ["packages/**/*.ts"],
      exclude: ["packages/*/test/**"],
      thresholds: {
        branches: 80,
        lines: 80,
        statements: 80,
      },
    },
  },
});
