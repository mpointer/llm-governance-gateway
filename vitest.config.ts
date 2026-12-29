import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  // Examples import the package by name, as an adopter's copy would. Resolve
  // that to the source, so an example's test runs against the same classes
  // the suite does (mirrors `paths` in tsconfig.examples.json).
  resolve: {
    alias: { "llm-governance-gateway": fileURLToPath(new URL("./src/index.ts", import.meta.url)) },
  },
  test: {
    include: ["src/**/*.test.ts", "examples/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/*.test.ts"],
      reporter: ["text-summary", "text"],
      reportsDirectory: "coverage",
      // A floor, about one point under where the suite stood when it was set
      // (87.1 / 80.8 / 88.8 / 88.3 on 2026-11-26). `npm run test:coverage`
      // fails below it, which is what CI runs. Raise it as coverage rises;
      // lowering it is a decision to make in review, not a way to get green.
      thresholds: {
        statements: 86,
        branches: 79,
        functions: 87,
        lines: 87,
      },
    },
  },
});
