// scripts/ci/check-protected-tests.mjs
// 测试保护：任何受保护测试目录下的文件被删除 → 失败（改测试让失败消失是经典作弊）；
// 契约层（approvalDirs）的受保护回归测试被修改 → 除非带 --approved / 环境声明，一律失败。
// 目录清单只从 ci-config.protectedTests 读：test/ 与 tests/ 同等看待，避免两套口径漂移。
import { changedFiles, resolveBase, fail, skip, isMain, loadConfig } from "./lib-ci.mjs";

/** Path (posix separators) under any of the configured directory prefixes. */
function under(path, dirs) {
  return dirs.some((dir) => path.startsWith(dir));
}

function main() {
  const { noDeletionDirs, approvalDirs } = loadConfig().protectedTests;
  const approved = process.argv.includes("--approved") || process.env.CI_PROTECTED_APPROVED === "1";
  const base = resolveBase(process.argv.filter((a) => a !== "--approved"));
  if (!base) skip("无 git 基线，测试保护不适用");
  const entries = changedFiles(base);
  if (entries === null) skip("无法读取 git 变更集");

  const problems = [];
  for (const e of entries) {
    const p = e.path.replace(/\\/g, "/");
    const isDeleted = e.status === "D";
    if (isDeleted && under(p, noDeletionDirs)) {
      problems.push(`测试被删除：${p}（不允许改测试让失败消失；如属行为变更，请走人工评审并在提交说明中记录）`);
      continue;
    }
    if (under(p, approvalDirs) && !approved) {
      problems.push(`受保护回归测试被修改：${p}（${approvalDirs.join('、')} 的变更必须由维护者批准，CI 侧需带 --approved 或 CI_PROTECTED_APPROVED=1）`);
    }
  }
  if (problems.length) fail(problems);
  console.log("protected-tests: 通过");
}

if (isMain(import.meta.url)) main();
