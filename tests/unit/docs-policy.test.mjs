// tests/unit/docs-policy.test.mjs — docs 边界门禁的单元测试
import { describe, it, expect } from "vitest";
import { auditDocs } from "../../scripts/docs-policy.mjs";

const ignored = (set) => (p) => set.includes(p);

describe("docs-policy", () => {
  it("只追踪 testing.md、CI.md 与 CLI.md 时通过", () => {
    expect(auditDocs(["docs/testing.md", "docs/CI.md", "docs/CLI.md"], ["docs/testing.md", "docs/CI.md", "docs/CLI.md", "docs/PLAN.md"], ignored(["docs/PLAN.md"]))).toEqual([]);
  });

  it("docs 下出现未允许的追踪文件 → 失败", () => {
    const problems = auditDocs(["docs/testing.md", "docs/PLAN.md"], ["docs/testing.md", "docs/PLAN.md"], ignored(["docs/PLAN.md"]));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("docs/PLAN.md");
  });

  it("新文档未进 .gitignore → 失败（第一件事就是 ignore）", () => {
    const problems = auditDocs(["docs/testing.md"], ["docs/testing.md", "docs/NEW-SPEC.md"], ignored([]));
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("未被忽略");
  });
});
