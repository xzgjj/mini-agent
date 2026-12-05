// scripts/ci/check-complexity-ts.mjs
// TS 复杂度闸门：eslint 的 complexity 规则读不到 .ts（ESLint 没有 TS parser），
// 于是用已装的 typescript 编译器 API 自己算，阈值仍来自 ci-config.codeQuality。
// 规则只严不松：超过阈值的函数必须登记在基线里，且基线只降不升；条目变低或消失即陈旧，必须收紧。
import { readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import ts from "typescript";
import { ROOT, fail, isMain, loadConfig } from "./lib-ci.mjs";

/** 计入复杂度的分支节点（与 ESLint complexity 口径一致）。 */
const BRANCH_KINDS = new Set([
  ts.SyntaxKind.IfStatement,
  ts.SyntaxKind.ForStatement,
  ts.SyntaxKind.ForInStatement,
  ts.SyntaxKind.ForOfStatement,
  ts.SyntaxKind.WhileStatement,
  ts.SyntaxKind.DoStatement,
  ts.SyntaxKind.CaseClause,
  ts.SyntaxKind.CatchClause,
  ts.SyntaxKind.ConditionalExpression,
  ts.SyntaxKind.AmpersandAmpersandToken,
  ts.SyntaxKind.BarBarToken,
  ts.SyntaxKind.QuestionQuestionToken,
]);

function isFunctionLike(node) {
  return ts.isFunctionDeclaration(node)
    || ts.isFunctionExpression(node)
    || ts.isArrowFunction(node)
    || ts.isMethodDeclaration(node)
    || ts.isConstructorDeclaration(node)
    || ts.isGetAccessorDeclaration(node)
    || ts.isSetAccessorDeclaration(node);
}

/** 1 + 函数体内部的分支数；嵌套函数单独计分，不并入外层。 */
function complexityOf(node) {
  let score = 1;
  const visit = (child) => {
    if (child !== node && isFunctionLike(child)) return;
    // `&&`/`||`/`??` 的运算符本身就是一个 token 子节点，按 kind 记一次即可；
    // 再按 BinaryExpression 记会重复计数。
    if (BRANCH_KINDS.has(child.kind)) score += 1;
    ts.forEachChild(child, visit);
  };
  visit(node);
  return score;
}

/** `Class#method` / `function` / 匿名箭头按所属函数序号命名，保证跨次运行稳定。 */
function nameOf(node, enclosing, hint) {
  const local = typeof hint === "string" && hint !== "" ? hint : localName(node);
  if (local === null) return `${enclosing ?? "anonymous"}#<closure>`;
  return enclosing === null ? local : `${enclosing}.${local}`;
}

function localName(node) {
  if (node.name && ts.isIdentifier(node.name)) return node.name.text;
  if (ts.isConstructorDeclaration(node)) return "constructor";
  return null;
}

/**
 * 枚举一份源码里的函数及其复杂度。
 * @returns `[{ key, line, complexity }]`，key 形如 `src/a.ts#Class.method`
 */
export function functionsOf(file, text) {
  const sourceFile = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  const relative = path.relative(ROOT, file).replace(/\\/g, "/");
  const found = [];
  const counters = new Map();

  const record = (node, base) => {
    const seen = (counters.get(`${relative}#${base}`) ?? 0) + 1;
    counters.set(`${relative}#${base}`, seen);
    const key = seen === 1 ? `${relative}#${base}` : `${relative}#${base}~${String(seen)}`;
    found.push({ key, line: sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1, complexity: complexityOf(node) });
    // 函数内部继续找嵌套函数，用当前名字做作用域前缀。
    ts.forEachChild(node, child => { visit(child, base); });
  };

  const visit = (node, enclosing) => {
    const hinted = declaredName(node);
    if (hinted !== null) {
      record(hinted.node, nameOf(hinted.node, enclosing, hinted.name));
      return;
    }
    if (isFunctionLike(node)) {
      record(node, nameOf(node, enclosing));
      return;
    }
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.name) {
      ts.forEachChild(node, child => { visit(child, node.name.text); });
      return;
    }
    ts.forEachChild(node, child => { visit(child, enclosing); });
  };
  visit(sourceFile, null);
  return found;
}

/** 变量/属性声明的函数初值用声明名代替匿名编号，例如 `const run = () => {}`。 */
function declaredName(node) {
  const holder = ts.isVariableDeclaration(node) || ts.isPropertyDeclaration(node) ? node : null;
  if (holder === null || holder.initializer === undefined || !isFunctionLike(holder.initializer)) return null;
  if (!ts.isIdentifier(holder.name)) return null;
  return { node: holder.initializer, name: holder.name.text };
}

function walk(directory) {
  const files = [];
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const full = path.join(directory, entry.name);
    if (entry.isDirectory()) files.push(...walk(full));
    else if (entry.name.endsWith(".ts")) files.push(full);
  }
  return files;
}

/** 全量测量，返回 `Map<key, complexity>`。 */
function measure(roots) {
  const measured = new Map();
  for (const root of roots) {
    for (const file of walk(path.join(ROOT, root))) {
      if (file.includes(`${path.sep}test${path.sep}`)) continue;
      for (const fn of functionsOf(file, readFileSync(file, "utf8"))) {
        measured.set(fn.key, Math.max(measured.get(fn.key) ?? 0, fn.complexity));
      }
    }
  }
  return measured;
}

/**
 * 比对实测与基线。
 * @param {Map<string, number>} measured
 * @param {{threshold: number, entries: Record<string, number>}} baseline
 * @returns {{ violations: string[], stale: string[] }}
 */
export function compare(measured, baseline) {
  const violations = [];
  const stale = [];
  for (const [key, complexity] of measured) {
    const recorded = baseline.entries[key];
    if (recorded === undefined) {
      if (complexity > baseline.threshold) violations.push(`${key} 复杂度 ${String(complexity)} > ${String(baseline.threshold)}，且未登记基线`);
      continue;
    }
    if (complexity > recorded) violations.push(`${key} 复杂度 ${String(complexity)} > 基线 ${String(recorded)}（只降不升）`);
    else if (complexity < recorded) stale.push(`${key} 已降到 ${String(complexity)}（基线 ${String(recorded)}），请收紧基线`);
  }
  for (const key of Object.keys(baseline.entries)) {
    if (!measured.has(key)) stale.push(`${key} 已不存在，请从基线删除`);
  }
  return { violations, stale };
}

function loadBaseline(config) {
  try {
    return JSON.parse(readFileSync(path.join(ROOT, config.complexityBudget.baseline), "utf8"));
  } catch {
    return { version: 1, threshold: config.codeQuality.functionComplexityMax, entries: {} };
  }
}

/** `--update`：重写基线，但拒绝把已登记的函数改差（可显式 --allow-regression）。 */
function updateBaseline(config, threshold, measured) {
  const previous = loadBaseline(config);
  const entries = {};
  const regressions = [];
  for (const key of [...measured.keys()].sort()) {
    const complexity = measured.get(key);
    if (complexity <= threshold) continue;
    entries[key] = complexity;
    const before = previous.entries[key];
    if (before !== undefined && complexity > before) regressions.push(`${key}: ${String(before)} → ${String(complexity)}`);
  }
  if (regressions.length > 0 && !process.argv.includes("--allow-regression")) {
    fail([
      "以下函数复杂度相对基线上升，基线不允许放宽：",
      ...regressions.map((line) => `  - ${line}`),
      "先拆函数；确需放宽须显式传 --allow-regression 并在 PR 说明理由。",
    ]);
  }
  const payload = { version: 1, threshold, entries };
  writeFileSync(path.join(ROOT, config.complexityBudget.baseline), `${JSON.stringify(payload, null, 2)}\n`, "utf8");
  console.log(`complexity: 基线已更新（${String(Object.keys(entries).length)} 个函数 > ${String(threshold)}）`);
}

/** 常规闸门：基线阈值一致 + 无新增超标 + 无陈旧条目。 */
function verify(config, threshold, measured) {
  const baseline = loadBaseline(config);
  if (baseline.threshold !== threshold) {
    fail([`基线阈值 ${String(baseline.threshold)} 与 ci-config ${String(threshold)} 不一致，请重跑 --update`]);
  }
  const { violations, stale } = compare(measured, baseline);
  if (violations.length > 0 || stale.length > 0) {
    fail([...violations, ...stale]);
  }
  console.log(`complexity: 通过（${String(measured.size)} 个函数，上限 ${String(threshold)}，基线 ${String(Object.keys(baseline.entries).length)} 条）`);
}

function main() {
  const config = loadConfig();
  const threshold = config.codeQuality.functionComplexityMax;
  const measured = measure(config.importBoundaries.watch);
  if (process.argv.includes("--update")) updateBaseline(config, threshold, measured);
  else verify(config, threshold, measured);
}

if (isMain(import.meta.url)) main();
