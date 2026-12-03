# CI 与文档策略（P0 基线）

> 本文件与 `docs/testing.md` 是 `docs/` 下**仅有的两份允许入库**的文档（`.gitignore` 规则 + `scripts/docs-policy.mjs` 双重保证）。其余文档只留在本地工作区。

## 1 文档策略（一个事实一个家）

| 规则 | 事实来源 | 自动检查 |
| --- | --- | --- |
| `docs/` 下只有 `testing.md`、`CI.md` 可被 git 追踪 | `.gitignore` 的 `docs/*` + 两条 `!` 例外 | `scripts/docs-policy.mjs`（`git ls-files docs` 与 `git check-ignore` 交叉验证） |
| 新文档第一件事是确认被忽略 | 本文件 §1 | 同上：未被忽略且未追踪的文件会直接失败 |
| 重复段落只允许出现一次 | `scripts/ci/ci-config.json` | `scripts/ci/check-doc-duplicates.mjs`（只扫描 git 追踪的 markdown） |
| 规划文档 ≤3000 字 | `ci-config.json` | `scripts/ci/check-doc-budget.mjs` |

失败时不要改 `.gitignore` 放行，而是把文档留在本地（或在允许清单内新增一行并同步本文件）。

## 2 检查矩阵（每次提交自动发生）

| 步骤 | 命令 | 抓什么 |
| --- | --- | --- |
| 语法 | `node scripts/check.mjs` | 所有 TS/MJS 能否被 Node 解析 |
| 四层测试 | `npm run test` | unit / contract / integration / e2e + vitest 历史层 |
| 契约 | `cli contract --json` | 8 错误码 / 11 事件闭集合 |
| 提问契约 | `scripts/questions-gate.mjs` | 9 码 + schema 固定 |
| 文档策略 | `node scripts/docs-policy.mjs` | docs 追踪边界 |
| 打包冒烟 | `npm pack --dry-run --json` + `bin/dsh-min.mjs help` | 发布产物含 bin、入口可执行 |
| 总闸门 | `scripts/ci.mjs` | 以上顺序执行，首错即停 |

## 3 分支与提交

- 工作分支：`branch-1`（从 `main` 创建）。
- 一次提交一个意图；每个阶段结束先更新 `docs/testing.md` 与本节，再提交。
- **推送需要用户批准**，本地提交不等于发布。

## 4 数字来源

所有阈值以 `scripts/ci/ci-config.json` 为唯一事实来源；代码里的超时/上限必须能指回上游（DSH 常量）或实测记录（见各阶段 SPEC 的「配置」表）。
