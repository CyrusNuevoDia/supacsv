import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: cloudflare.env,
  ignorePatterns: [
    ...(cloudflare.ignorePatterns ?? []),
    "dist/**",
    "src/parse/wasm-simd-bytes.ts",
    "scripts/legacy-3.6.4.cjs",
  ],
  rules: {
    // tsconfig enables noUncheckedIndexedAccess; hot byte/column loops use `!`
    // after bounds checks to avoid per-element undefined guards.
    "typescript/no-non-null-assertion": "off",
    // Generic parse<T>() APIs, WASM exports, and worker payloads narrow
    // dynamic CSV rows and typed-array views across module boundaries.
    "typescript/no-unsafe-type-assertion": "off",
    // Public CSV APIs intentionally accept and return Record<string, unknown>
    // and unknown cell values for untyped/dynamic schemas.
    "quality/no-unsafe-dictionary-type": "off",
    "quality/no-unknown-returns": "off",
    // Hot paths distinguish Uint8Array, Float64Array, StringColumn,
    // BooleanColumn, Blob, ReadableStream, and Error via instanceof.
    "@nkzw/no-instanceof": "off",
  },
  overrides: [
    {
      files: ["scripts/**"],
      rules: {
        "no-console": "off",
      },
    },
    {
      files: ["tests/**/*.test.ts"],
      rules: {
        // @types/bun types expect(...).rejects.toThrow() as void even though it
        // returns a Promise at runtime that must be awaited.
        "typescript/await-thenable": "off",
        // Match @cloudflare/oxlint-config's other test relaxations for dynamic
        // dist bundle smoke tests (require/import of dist/*.{cjs,mjs}).
        "typescript/no-unsafe-call": "off",
        // Tests intentionally cast invalid inputs (as unknown as T), define
        // test-local helpers, and build synthetic fixture arrays.
        "quality/no-chained-type-assertions": "off",
        "quality/no-known-value-widening": "off",
        "unicorn/consistent-function-scoping": "off",
        "unicorn/no-array-fill-with-reference-type": "off",
      },
    },
  ],
});
