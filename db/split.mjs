#!/usr/bin/env node
// 把 db/schema.sql 切成若干段，每段不超过 MAX 字符。
//
// 为什么需要：控制台 SQL 编辑器对单次执行的文本长度有上限，而 schema.sql
// 随功能增长已经超过那个上限。手写多份 SQL 必然发散，所以这里只做"切"，
// 真正的唯一来源仍是 schema.sql——切完会原样拼回去校验一遍，不一致就报错。
//
// 用法：
//   node db/split.mjs            # 默认每段 ≤ 4000 字符
//   node db/split.mjs 6000       # 自定义上限
//   node db/split.mjs --check    # 只校验 db/sql 是否与 schema.sql 同步（不写文件）
import { readFileSync, writeFileSync, mkdirSync, rmSync, readdirSync } from "node:fs";
import { createHash } from "node:crypto";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const SRC = join(here, "schema.sql");
const OUT_DIR = join(here, "sql");
const args = process.argv.slice(2);
const CHECK_ONLY = args.includes("--check");
const sizeArg = args.find((arg) => Number(arg) > 0);
const MAX = Number(sizeArg) > 0 ? Number(sizeArg) : 4000;

const raw = readFileSync(SRC, "utf8");

// 先统一换行再算指纹、再切分。
//
// 仓库里存的是 LF（.gitattributes 的 `* text=auto eol=lf`），但 Windows 工作副本
// 常是 CRLF；指纹若按工作副本的字节算，同一份文件在两个平台上就是两个指纹，
// `db:check` 在全新 clone 上必然失败（实测：LF 版 4499340fd5af / CRLF 版 597eda21365b，
// 内容一字不差）。而且 CR 会让每条语句多算一个字符，段边界也跟着漂，
// 于是"重新切分"还会产生一份无意义的大 diff。
const source = raw.replace(/\r\n/g, "\n");

/**
 * 按顶层分号切语句。
 *
 * 不能简单地 split(";")：函数体写在 $$ ... $$ 里，里面每一行都有分号；
 * 引号里的分号和注释里的分号同理。所以这里走一遍字符扫描，维护
 * "是否在单引号/行注释/块注释/美元引号里"的状态。
 */
function splitStatements(text) {
  const units = [];
  let buffer = "";
  let i = 0;
  let inSingle = false;
  let inLineComment = false;
  let inBlockComment = false;
  let dollarTag = null;

  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];

    if (inLineComment) {
      buffer += ch;
      if (ch === "\n") inLineComment = false;
      i += 1;
      continue;
    }
    if (inBlockComment) {
      buffer += ch;
      if (ch === "*" && next === "/") {
        buffer += next;
        i += 2;
        inBlockComment = false;
        continue;
      }
      i += 1;
      continue;
    }
    if (dollarTag) {
      if (text.startsWith(dollarTag, i)) {
        buffer += dollarTag;
        i += dollarTag.length;
        dollarTag = null;
        continue;
      }
      buffer += ch;
      i += 1;
      continue;
    }
    if (inSingle) {
      buffer += ch;
      // 单引号里的 '' 是转义，不结束字符串
      if (ch === "'" && next === "'") {
        buffer += next;
        i += 2;
        continue;
      }
      if (ch === "'") inSingle = false;
      i += 1;
      continue;
    }

    if (ch === "-" && next === "-") {
      buffer += ch + next;
      i += 2;
      inLineComment = true;
      continue;
    }
    if (ch === "/" && next === "*") {
      buffer += ch + next;
      i += 2;
      inBlockComment = true;
      continue;
    }
    if (ch === "'") {
      buffer += ch;
      i += 1;
      inSingle = true;
      continue;
    }
    if (ch === "$") {
      // $$ 或 $tag$ 形式的美元引号
      const match = /^\$[A-Za-z_]*\$/.exec(text.slice(i, i + 40));
      if (match) {
        buffer += match[0];
        i += match[0].length;
        dollarTag = match[0];
        continue;
      }
    }
    if (ch === ";") {
      buffer += ch;
      units.push(buffer);
      buffer = "";
      i += 1;
      continue;
    }

    buffer += ch;
    i += 1;
  }

  if (buffer.trim()) units.push(buffer);
  return units;
}

// 把语句按顺序装进若干段，只做加法、不改原字符——切完才能逐字拼回原文件。
// 每段的开头是一串注释（属于它下面那条语句），所以一段读起来仍然自成一体。
function packUnits(units, max) {
  const chunks = [];
  let current = "";
  for (const unit of units) {
    if (current && current.length + unit.length > max) {
      chunks.push(current);
      current = unit;
    } else {
      current += unit;
    }
  }
  if (current.trim()) chunks.push(current);
  return chunks;
}

// 每段开头都会加一行表头，而粘贴时它也算长度——所以真正能装语句的额度要先把
// 它扣掉。之前没扣：段文件实际 4108 字符、日志却写着"上限 4000"，这个标称值
// 是假的（和"注释说撤销了其实没撤"同一类问题）。
const HEADER_RESERVE = 90;
const BUDGET = MAX - HEADER_RESERVE;

const units = splitStatements(source);
const chunks = packUnits(units, BUDGET);

// 单条语句无法再切：一条 create function 就是一个执行单位。
// 如果它本身就超了上限，只能改函数（或删注释），所以这里必须报出来，
// 免得用户按"每段都不超"的预期去粘贴，结果偏偏有一段贴不进去。
const largest = units.reduce(
  (acc, unit) => (unit.length > acc.length ? unit : acc),
  "",
);
const largestName =
  /function public\.(\w+)/.exec(largest)?.[1] ||
  /table (?:if not exists )?public\.(\w+)/.exec(largest)?.[1] ||
  "（无法识别）";

// 校验：拼回去必须与原文件逐字相等（只允许行尾空白差异）
const rebuilt = chunks.join("");
if (rebuilt !== source) {
  console.error("✗ 切分校验失败：拼接结果与 schema.sql 不一致");
  process.exit(1);
}

const hash = createHash("sha256").update(source).digest("hex").slice(0, 12);

if (CHECK_ONLY) {
  const files = readdirSync(OUT_DIR).sort();
  if (files.length === 0) {
    console.error("✗ db/sql 为空，请先执行 npm run db:split");
    process.exit(1);
  }
  const first = readFileSync(join(OUT_DIR, files[0]), "utf8");
  if (!first.includes(`源指纹 ${hash}`)) {
    console.error(`✗ db/sql 已过期（schema.sql 指纹 ${hash}），请重新执行 npm run db:split`);
    process.exit(1);
  }
  console.log(`✓ db/sql 与 schema.sql 同步（指纹 ${hash}，${files.length} 段）`);
  process.exit(0);
}

rmSync(OUT_DIR, { recursive: true, force: true });
mkdirSync(OUT_DIR, { recursive: true });

let index = 0;
for (const chunk of chunks) {
  index += 1;
  const name = `${String(index).padStart(2, "0")}.sql`;
  // 表头压成一行：它算在每段的长度里，写三行等于白占 45 个字符的额度。
  const header = `-- 第 ${index}/${chunks.length} 段 · 源指纹 ${hash} · 勿直接改，改 schema.sql 后跑 npm run db:split\n\n`;
  writeFileSync(join(OUT_DIR, name), header + chunk, "utf8");
}

const sizes = readdirSync(OUT_DIR)
  .sort()
  .map((file) => `${file}: ${readFileSync(join(OUT_DIR, file), "utf8").length}`);
console.log(`✓ 已切成 ${chunks.length} 段（上限 ${MAX} 字符，源文件 ${source.length} 字符，指纹 ${hash}）`);
for (const line of sizes) console.log(`  ${line}`);
console.log(`  单条语句最大：${largestName} ${largest.length} 字符（含表头后余量 ${BUDGET - largest.length}）`);
if (largest.length > BUDGET) {
  console.warn(
    `⚠ ${largestName} 单条就有 ${largest.length} 字符，超过可用额度 ${BUDGET}，它自己占一段且仍然贴不进去`,
  );
  console.warn("  对策：把编辑器上限调到 ≥ 该值，或删掉该函数里的注释再切");
}
