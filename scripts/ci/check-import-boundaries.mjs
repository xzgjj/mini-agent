// scripts/ci/check-import-boundaries.mjs
// 分层方向守卫：每层只允许 import 自己与更下层（白名单见 ci-config.importBoundaries）。
// 用 TypeScript 编译器 API 解析 import/export/动态 import，正则只做兜底。
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ROOT, fail, isMain, loadConfig } from "./lib-ci.mjs";

/** 相对 src/ 的路径 → 层名；`null` 表示不在任何已登记层里（src 根、脚本、测试）。 */
export function layerOf(relativePath, config) {
  const normalized = relativePath.replace(/\\/g, "/");
  for (const layer of config.importBoundaries.layers) {
    if (normalized === layer.dir || normalized.startsWith(`${layer.dir}/`)) return layer.name;
  }
  return normalized.startsWith("src/") ? "root" : null;
}

/** 收集被 import 的说明符：静态 import / re-export / 动态 import()。 */
function specifiersOf(sourceFile) {
  const found = [];
  const visit = (node) => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      const spec = node.moduleSpecifier;
      if (spec && ts.isStringLiteral(spec)) found.push(spec.text);
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      const [argument] = node.arguments;
      if (argument && ts.isStringLiteral(argument)) found.push(argument.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

/**
 * 检查一份源码的分层违规。
 * @returns 违规列表，每条形如 `{ spec, target }`
 */
export function analyzeSource(file, text, config) {
  const fromLayer = layerOf(path.relative(ROOT, file), config);
  if (fromLayer === null) return [];
  const allowed = config.importBoundaries.allow[fromLayer] ?? [];
  const roots = config.importBoundaries.watch;
  const outsideLabel = `outside ${roots.map((root) => `${root}/`).join(" | ")}`;
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const violations = [];
  for (const spec of specifiersOf(sourceFile)) {
    if (!spec.startsWith(".")) continue; // 包外依赖（node:、npm）不在分层图里
    const target = path
      .relative(ROOT, path.resolve(path.dirname(file), spec))
      .replace(/\\/g, "/");
    // 只有分层根（src/）在分层图里。越出它的相对导入不能被「未登记层」放过：
    // src/runtime 直接 import desktop/ 或 scripts/ 同样是越层依赖。
    if (!roots.some((root) => target.startsWith(`${root}/`))) {
      violations.push({ spec, target: outsideLabel });
      continue;
    }
    const targetLayer = layerOf(target, config);
    // layerOf 对分层根内路径恒有归属；这里的 null 分支只作失败即拒绝的兜底。
    if (!allowed.includes(targetLayer)) violations.push({ spec, target: targetLayer ?? "unknown" });
  }
  return violations;
}

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts")) files.push(full);
  }
  return files;
}

function main() {
  const config = loadConfig();
  const roots = config.importBoundaries.watch;
  const problems = [];
  for (const root of roots) {
    const directory = path.join(ROOT, root);
    for (const file of walk(directory)) {
      const violations = analyzeSource(file, readFileSync(file, "utf8"), config);
      for (const violation of violations) {
        problems.push(`${path.relative(ROOT, file).replace(/\\/g, "/")} → ${violation.target}（${violation.spec}）`);
      }
    }
  }
  if (problems.length > 0) {
    fail([
      `分层越界 ${String(problems.length)} 处（白名单见 ci-config.json → importBoundaries）：`,
      ...problems.map((line) => `  - ${line}`),
    ]);
  }
  console.log(`import-boundaries: 通过（${String(roots.length)} 个根目录）`);
}

if (isMain(import.meta.url)) main();
