import js from "@eslint/js";
import globals from "globals";

export default [
  {
    ignores: [
      "node_modules/**",
      "desktop/node_modules/**",
      "desktop/renderer/vendor/**",
      "desktop/release/**",
      "release/**",
      "coverage/**",
      "dist/**",
      ".workbuddy/**",
      ".snapshots/**",
      // TypeScript 源码由 `tsc --noEmit` + knip + 四层测试把关；
      // eslint 只承担 JS/CI 脚本的复杂度闸门（与 ci-config.codeQuality 一致）。
      "src/**/*.ts",
      "test/**/*.ts",
      "tests/**/*.ts",
      "scripts/**/*.ts",
    ],
  },
  js.configs.recommended,
  {
    files: ["**/*.mjs"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "module",
      globals: { ...globals.node },
    },
    rules: {
      // 复杂度上限：代码能跑，但读不懂 → CI 拦（阈值见 scripts/ci/ci-config.json 的声明，
      // eslint 规则里只能写常量，契约测试负责校验两边一致）
      complexity: ["error", 10],
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
  {
    files: ["desktop/renderer/**/*.js"],
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: "script",
      globals: {
        ...globals.browser,
        Terminal: "readonly",
        FitAddon: "readonly",
      },
    },
    rules: {
      complexity: ["error", 12],
      "no-unused-vars": ["error", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
];
