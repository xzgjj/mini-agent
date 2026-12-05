// scripts/ci/check-secrets.mjs
// 密钥与本地配置守卫：仓库里永远不该出现真实 key，也不该跟踪个人配置文件。
// 只扫已跟踪文件（工作区的本地配置本来就在 .gitignore 里，不需要报）。
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fail, skip, isMain } from "./lib-ci.mjs";

/** 这些路径一旦被跟踪，就是把个人配置推到远端。 */
const FORBIDDEN_PATHS = [
  /(^|\/)config\.json$/,
  /(^|\/)\.credentials\.yaml$/,
  /(^|\/)\.dsh-min(\/|$)/,
  /(^|\/)\.env$/,
  /(^|\/)\.env\.(?!example$)[^/]+$/,
];

/** 常见厂商 key 形状；宁可误报也让人工看一眼。 */
const SECRET_PATTERNS = [
  { name: "OpenAI/DeepSeek 风格", re: /sk-[A-Za-z0-9_-]{20,}/g },
  { name: "Anthropic", re: /sk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: "GitHub token", re: /gh[pousr]_[A-Za-z0-9]{20,}/g },
  { name: "AWS access key", re: /AKIA[0-9A-Z]{16}/g },
  { name: "Google API key", re: /AIza[0-9A-Za-z_-]{35}/g },
  { name: "Slack token", re: /xox[baprs]-[A-Za-z0-9-]{10,}/g },
  { name: "私钥", re: /-----BEGIN (?:RSA |OPENSSH |EC |DSA )?PRIVATE KEY-----/g },
];

/** 二进制/大文件跳过：git grep 只索引文本，这里用扩展名兜底。 */
const TEXT_EXTENSIONS = new Set([
  ".ts", ".tsx", ".mjs", ".cjs", ".js", ".json", ".md", ".yml", ".yaml",
  ".css", ".html", ".ps1", ".sh", ".txt", ".env", ".example", "",
]);

function trackedFiles() {
  const out = execFileSync("git", ["ls-files", "-z"], { encoding: "utf8" });
  return out.split("\u0000").filter(Boolean);
}

function main() {
  let files;
  try {
    files = trackedFiles();
  } catch {
    skip("不在 git 仓库内，密钥扫描跳过");
  }
  const problems = [];
  for (const file of files) {
    const normalized = file.replace(/\\/g, "/");
    if (FORBIDDEN_PATHS.some((re) => re.test(normalized))) {
      problems.push(`个人配置被跟踪：${normalized}（请 git rm --cached 并加进 .gitignore）`);
      continue;
    }
    const dot = normalized.lastIndexOf(".");
    const ext = dot === -1 ? "" : normalized.slice(dot);
    if (!TEXT_EXTENSIONS.has(ext)) continue;
    let text;
    try {
      text = readFileSync(file, "utf8");
    } catch {
      continue;
    }
    for (const { name, re } of SECRET_PATTERNS) {
      re.lastIndex = 0;
      const match = re.exec(text);
      if (match === null) continue;
      const line = text.slice(0, match.index).split("\n").length;
      problems.push(`${normalized}:${String(line)} 疑似 ${name}（${match[0].slice(0, 8)}…），请改用环境变量或凭据文件`);
    }
  }
  if (problems.length > 0) fail(problems);
  console.log(`secrets: 通过（${String(files.length)} 个已跟踪文件）`);
}

if (isMain(import.meta.url)) main();
