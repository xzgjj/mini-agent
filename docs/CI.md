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
| 语法 | `node scripts/check.mjs` | `src/**` 每个 TS 文件能否被 Node strip-only 加载器真实 import |
| 四层测试 | `npm run test` | unit / contract / integration / e2e + vitest 历史层 |
| 契约 | `cli contract --json` | 8 错误码 / 11 事件闭集合 |
| 提问契约 | `scripts/questions-gate.mjs` | 9 码 + schema 固定 |
| 文档策略 | `node scripts/docs-policy.mjs` | docs 追踪边界 |
| 分层方向 | `node scripts/ci/check-import-boundaries.mjs` | 越层 import（白名单见 `ci-config.importBoundaries`） |
| TS 复杂度 | `node scripts/ci/check-complexity-ts.mjs` | 新函数 > 10；已登记基线只降不升；陈旧条目必须收紧 |
| 类型剥离 | `npm run check:strip` | node 直跑 `.ts` 时的语法兼容 |
| 密钥 | `npm run check:secrets` | 已跟踪文件里的 key/token 形态 |
| 测试保护 | `npm run check:guard` | `test/`、`tests/` 禁删；契约层改动须批准；规则文件改动须批准 |
| 打包冒烟 | `npm pack --dry-run --json` + `bin/dsh-min.mjs help` | 发布产物含 bin、入口可执行 |
| 总闸门 | `scripts/ci.mjs` | 以上顺序执行，首错即停 |

远端四个 job 只调用同一组命令，不另写检查：docs=`check:docs`；quality=`typecheck, lint, unused, check:imports, check:complexity, check:strip, test:registry, test`；smoke=`check:agent`；governance=`check:secrets, check:diff, check:guard`。本地 `npm run ci` 就是这些命令的并集，因此「本地绿、远端红」只可能来自环境差异，不会是门禁集合不同。

两道新闸门都读 `ci-config.json`，不复制阈值：

- **分层**：`runtime` 只能 import `runtime`；`tui` 不能 import `cli`。相对导入必须落在分层根（`src/`）之内——`../../desktop/main.mjs` 这种越出根目录的写法一律判违规，不会被「未登记层」放过。想越层先在配置里讨论，不在代码里绕。
- **复杂度**：`eslint` 的 `complexity` 规则读不到 `.ts`（没有 TS parser），所以用已安装的 `typescript` 编译器 API 直接算分支数。超阈值的函数登记在 `scripts/ci/complexity-baseline.json`（47 条历史欠账），`npm run complexity:update` 只能收紧、拒绝放宽；显式 `--allow-regression` 才可动，且须在 PR 说明理由。

## 3 分支与提交

- 主线工作分支：`branch-1`（从 `main` 创建）。
- 一次提交一个意图；每个阶段结束先更新 `docs/testing.md` 与本节，再提交。
- 2026-12 六项 P0/P1 修复在 `07-six-issue-hardening` 上推进：运行时契约 → CI 门禁 → 子代理控制面 → 桌面路由 → 资源热点，逐阶段单测 + `npm run ci` 后提交；终端版本保持 0.5.0。
- 0.5.0 回合内核重构在 `refactor/p0-p2-turn-core` 上推进，按 P0（回合成为一等对象）、P1（边界/复杂度闸门 + 公共面）、P2（事件管道 / 仓储 / 回合状态）分阶段提交，每阶段先过 `npm run check` 再 commit。
- 过程卡（P10）在 `feat/process-card` 上推进：模型/DOM/单测/演示页与桌面接入分两次提交，E2E 随接入走。
- **推送需要用户批准**，本地提交不等于发布。
- 触及 `scripts/ci/**`、`ci-config.json`、`tests/contract/**`、`SPEC.md` 的提交属于受保护规则变更：本地复核用 `node scripts/ci.mjs --approved`（等价 `PR_LABELS=approved-rules-change` + `CI_PROTECTED_APPROVED=1`），远端 PR 须带同名标签。

## 4 数字来源

所有阈值以 `scripts/ci/ci-config.json` 为唯一事实来源；代码里的超时/上限必须能指回上游（DSH 常量）或实测记录（见各阶段 SPEC 的「配置」表）。

## 5 0.4.0 产品化分支的 diff 预算

0.4.0 把 P0–P4 合在一个分支交付，对 `origin/main` 的差异是 **57 个非 docs 文件、5316 行**。D1–D4 桌面壳又新增 24 个文件、约 5500 行。经仓库 owner（用户）2026-12-03 批准，迁移期预算调整为 **100 文件 / 14000 行**。P5 工具/模型对齐完成后累计 **119 个非 docs 文件、18461 行**；owner 同日再次批准到 **120 文件 / 19000 行**，契约测试硬上限同步为 120/19000，并保留以下约束：

- 本次是第三次、也是 P5 收口前的最后一次调大；继续调整须重新走 owner 批准。
- 不允许删除或弱化 `tests/contract/ci-contract.test.mjs` 的硬上限断言。
- 本次改动触及受保护规则文件，本地复核需同时设置 `PR_LABELS=approved-rules-change` 与 `CI_PROTECTED_APPROVED=1`（`--approved` 等价）；远端 PR 须带同名标签。
- 0.4.0 合并后的新功能分支应通过独立提交把预算恢复到 40/3000。
- 不再采用 stacked PR 作为默认方案；迁移期单分支是可审计的例外，不是常态。

## 6 桌面壳（0.4.0）

| 项 | 规则 |
| --- | --- |
| 单测 | `test/unit/desktop-*.test.mjs` 由根 `npm test` 的 node:test 层执行 |
| 真实窗口 | `test/e2e/desktop-smoke.test.mjs` 默认 skip；`DESKTOP_E2E=1` 才启动 Electron |
| 静态检查 | ESLint 覆盖 `desktop/**/*.mjs|js`；`knip` 把 `main.mjs`、`preload.cjs`、`renderer/app.js`、`scripts/*.mjs` 作为 entry |
| 生成物 | `desktop/node_modules/`、`desktop/renderer/vendor/`、`desktop/build/`、`release/` 均不入库 |
| 打包 | `npm run dist` 先复制 Node 与 native prebuild，再跑 electron-builder；CI 不构建安装包，避免下载 Electron/NSIS |

## 7 构建产物自检（0.5.0）

`scripts/build.mjs` 在压缩前先跑两件事，失败即中止（避免发布一个起不来的 zip）：

1. `node dist/bin/dsh-min.mjs version` 退出码为 0，且输出里的版本号与 `package.json` 一致——版本三处（`package.json`、`src/version.ts`、`desktop/package.json`）不一致会在这里被抓住；
2. `node dist/bin/dsh-min.mjs help` 能加载整条 CLI 链——新增文件漏拷或相对 import 断掉时，冒烟先于用户发现。

桌面安全回归（`desktop-contracts`/`desktop-paths`/`desktop-cli`）锁 allowlist、密钥不进 argv、realpath 边界。

## 8 日志规范

根目录不放任何运行副产物。开发期需要留证据的命令统一走入口，输出同时进终端和 `logs/<kind>/`（`logs/` 整体 gitignore）：

```
npm run log -- ci    -- npm run ci
npm run log -- build -- npm run build
npm run logs:clean                按保留策略清理
```

| 项 | 规则 |
|---|---|
| 命名 | `logs/<ci\|build\|test\|audit\|dev>/<YYYYMMDD-HHMMSS>-<任务>.log`，不再用 `-a` / `-final2` 后缀 |
| 单次上限 | 5 MB，超出截断并写 `[truncated at 5MB]` |
| 份数 | 每类最近 3 份 |
| 寿命 | 7 天 |
| 总量 | `logs/` 50 MB，超出从最旧的删 |
| 运行时 | 只记 warn 及以上，`<home>/logs/main-YYYYMMDD.log`；只留当天，单文件 10 MB 重置，不做历史轮转 |
| 守卫 | `npm run check:root` 拒绝根目录的 `*.log/*.err/*.tmp` 与非配置 `*.json`，挂在 `check:guard` 与本地 `check:agent` |

发布证据不存日志：产物摘要（commit、工具版本、sha256）写 `release/build-info.json`。
