# SPEC.md — CI 规则（v1，准备阶段）

> CI 拦可判定的问题，例外由人批准。阈值唯一事实来源：`scripts/ci/ci-config.json`（一个事实一个家）。
> 首次引入即基线；规则只严不松、阈值只紧不宽、判定只认实测。

## 检查矩阵（问题 → 自动检查 → 人工判断）

| 问题 | 自动检查 | 人工判断 |
|---|---|---|
| 文档堆细节、压缩后与代码脱节 | 字数预算（规划文档≤3000字，分析文档 docs/** 无上限）+ 全仓重复段落查重 | 内容是否值得保留 |
| 堆细节、造多余抽象 | 重复率（knip 未使用代码 + eslint no-unused-vars） | 抽象是否必要 |
| 小任务变成大重构 | diff 预算（阈值唯一来源 `ci-config.diffBudget`） | 超出范围是否批准 |
| 代码能跑但读不懂 | eslint（complexity≤10）+ tsc --noEmit + TS 复杂度基线（只降不升） | 命名与设计审查 |
| 分层被绕过 / 类型剥离不兼容 | `check:imports`、`check:strip` | 越界是否属于设计变更 |
| 密钥进仓库 | `check:secrets` | 泄漏处置 |
| 改测试让失败消失 | check-protected-tests：禁删 `test/`、`tests/`；契约层改须批准 | 行为变更是否合理 |
| 顺手关闭 CI 规则 | check-protected-paths：规则文件变更须带 `approved-rules-change` 标签 | 批准者与开发者分离 |

## 规划文档清单（受 3000 字预算约束）

`CLAUDE.md`、`SPEC.md`、`IMPLEMENTATION_PLAN.md`、`AGENT_EXECUTION_PROTOCOL.md`、`cli.md`。
超限内容移入 `docs/**`（分析文档不设上限），并用一行链接指回。

## 受保护路径

`.github/workflows/**`、`scripts/ci/**`、`CODEOWNERS`、`SPEC.md` ——
PR 必须带 `approved-rules-change` 标签（CODEOWNERS 审批人添加），否则 CI 失败。

## 重试纪律

CI 失败后自动修复最多 2 轮（共 3 次运行）；第 3 轮仍红必须人工介入。
workflow 内不配置任何重试步骤；每个 job 设 timeout-minutes。

## 运行方式

本地全流程：`npm run ci`（docs/typecheck/lint/knip/imports/complexity/strip/registry/test/secrets/diff/guard + `check:agent` 产品冒烟）。
远端四个 job 只调用同一条命令集合，不另写检查：docs=`check:docs`；quality=`typecheck, lint, unused, check:imports, check:complexity, check:strip, test:registry, test`；smoke=`check:agent`；governance=`check:secrets, check:diff, check:guard`。
