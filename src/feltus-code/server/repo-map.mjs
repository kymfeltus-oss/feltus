import { constants as fsConstants } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { assertNoSymlinkTraversal, isSensitivePath } from "./security.mjs";

const PARSEABLE_EXTENSIONS = new Set([
  ".js", ".mjs", ".cjs", ".ts", ".tsx", ".jsx",
  ".py", ".sql", ".json", ".md", ".yaml", ".yml",
  ".toml", ".html", ".css", ".go", ".rs", ".java", ".cs",
  ".rb", ".php", ".sh", ".ps1"
]);
const ALWAYS_IGNORED_DIRECTORIES = new Set([".git", "node_modules", ".next", "dist", "build", "coverage"]);
const MAX_FILE_PARSE_BYTES = 500 * 1024;
const DEFAULT_MAX_FILES = 1200;

function globExpression(pattern) {
  let source = "";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index];
    if (character === "\\" && index + 1 < pattern.length) {
      source += pattern[++index].replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    } else if (character === "*") {
      if (pattern[index + 1] === "*") {
        index += 1;
        if (pattern[index + 1] === "/") {
          index += 1;
          source += "(?:.*/)?";
        } else {
          source += ".*";
        }
      } else {
        source += "[^/]*";
      }
    } else if (character === "?") {
      source += "[^/]";
    } else if (character === "[" && pattern.indexOf("]", index + 1) !== -1) {
      const end = pattern.indexOf("]", index + 1);
      let characterClass = pattern.slice(index + 1, end);
      if (characterClass.startsWith("!")) characterClass = `^${characterClass.slice(1)}`;
      source += `[${characterClass.replaceAll("/", "")}]`;
      index = end;
    } else {
      source += character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    }
  }
  return source;
}

function trimTrailingUnescapedSpaces(value) {
  let end = value.length;
  while (value[end - 1] === " ") {
    let backslashes = 0;
    for (let index = end - 2; index >= 0 && value[index] === "\\"; index -= 1) {
      backslashes += 1;
    }
    if (backslashes % 2 === 1) break;
    end -= 1;
  }
  return value.slice(0, end);
}

function parseIgnoreRules(contents, basePath) {
  const rules = [];
  for (const rawLine of contents.split(/\r?\n/)) {
    let pattern = trimTrailingUnescapedSpaces(rawLine.replace(/\r$/, ""));
    if (!pattern || pattern.startsWith("#")) continue;
    if (pattern.startsWith("\\#")) pattern = pattern.slice(1);
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    } else if (pattern.startsWith("\\!")) {
      pattern = pattern.slice(1);
    }
    if (!pattern || pattern === ".") continue;

    const directoryOnly = pattern.endsWith("/");
    const anchored = pattern.startsWith("/");
    pattern = pattern.replace(/^\/+|\/+$/g, "");
    if (!pattern) continue;
    const hasSlash = anchored || pattern.includes("/");
    const glob = globExpression(pattern);
    const expression = hasSlash
      ? new RegExp(`^${glob}(?:$|/)`)
      : new RegExp(`(?:^|/)${glob}(?:$|/)`);
    rules.push({ basePath, directoryOnly, expression, negated });
  }
  return rules;
}

async function readIgnoreRules(root, relativePath, basePath) {
  const absolutePath = path.join(root, ...relativePath.split("/"));
  await assertNoSymlinkTraversal(root, relativePath);
  let stat;
  try {
    stat = await fs.lstat(absolutePath);
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
  if (!stat.isFile()) return [];
  if (stat.size > MAX_FILE_PARSE_BYTES) {
    throw Object.assign(new Error("An ignore template exceeds the 500 KiB parsing limit."), {
      code: "CODE_IGNORE_FILE_TOO_LARGE"
    });
  }
  const contents = await readFileWithinParseLimit(root, relativePath, absolutePath);
  if (contents === null) {
    throw Object.assign(new Error("An ignore template could not be read within the parsing limit."), {
      code: "CODE_IGNORE_FILE_TOO_LARGE"
    });
  }
  return parseIgnoreRules(contents, basePath);
}

function matchesIgnoreRule(relativePath, isDirectory, rule) {
  if (rule.directoryOnly && !isDirectory) return false;
  const pathFromBase = rule.basePath
    ? relativePath.startsWith(`${rule.basePath}/`)
      ? relativePath.slice(rule.basePath.length + 1)
      : null
    : relativePath;
  return pathFromBase !== null && rule.expression.test(pathFromBase);
}

function isIgnored(relativePath, isDirectory, rules) {
  let ignored = false;
  for (const rule of rules) {
    if (matchesIgnoreRule(relativePath, isDirectory, rule)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function extractSymbols(text, maximum = 20) {
  const symbols = [];
  const regexes = [
    /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s+([A-Za-z0-9_$]+)/gm,
    /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z0-9_$]+)/gm,
    /^\s*(?:export\s+)?(?:const|let|var)\s+([A-Za-z0-9_$]+)\s*=/gm,
    /^\s*(?:async\s+)?def\s+([A-Za-z0-9_]+)/gm,
    /^\s*class\s+([A-Za-z0-9_]+)/gm,
    /^\s*func\s+(?:\([^)]*\)\s*)?([A-Za-z0-9_]+)/gm,
    /^\s*(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z0-9_]+)/gm,
    /^\s*(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z0-9_]+)/gm,
    /^\s*type\s+([A-Za-z0-9_]+)\s+struct\b/gm,
    /^\s*type\s+([A-Za-z0-9_]+)\s+interface\b/gm
  ];

  for (const expression of regexes) {
    for (const match of text.matchAll(expression)) {
      if (!symbols.includes(match[1])) symbols.push(match[1]);
      if (symbols.length >= maximum) return symbols;
    }
  }
  return symbols;
}

async function readFileWithinParseLimit(root, relativePath, absolutePath) {
  await assertNoSymlinkTraversal(root, relativePath);
  const noFollowFlag = process.platform === "win32" ? 0 : fsConstants.O_NOFOLLOW || 0;
  const flags = fsConstants.O_RDONLY | noFollowFlag;
  const handle = await fs.open(absolutePath, flags);
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > MAX_FILE_PARSE_BYTES) return null;

    const buffer = Buffer.alloc(stat.size);
    let bytesRead = 0;
    while (bytesRead < buffer.length) {
      const result = await handle.read(buffer, bytesRead, buffer.length - bytesRead, bytesRead);
      if (!result.bytesRead) break;
      bytesRead += result.bytesRead;
    }
    return buffer.subarray(0, bytesRead).toString("utf8");
  } finally {
    await handle.close();
  }
}

async function buildRepoEntries(repoRoot, {
  maxFiles = DEFAULT_MAX_FILES,
  maxSymbols = 20,
  skipOversizedFiles = false
} = {}) {
  const root = path.resolve(repoRoot || "");
  const rootStat = await fs.lstat(root);
  if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) {
    throw Object.assign(new Error("The project workspace root must be a real directory."), {
      code: "CODE_WORKSPACE_UNSAFE"
    });
  }
  await assertNoSymlinkTraversal(root, ".");

  const fileLimit = Number.isInteger(maxFiles)
    ? Math.max(1, Math.min(maxFiles, 5000))
    : DEFAULT_MAX_FILES;
  const files = [];
  let scannedFiles = 0;
  const rootRules = [
    ...await readIgnoreRules(root, ".gitignore", ""),
    ...await readIgnoreRules(root, ".dockerignore", "")
  ];

  async function walk(absoluteDirectory, relativeDirectory, inheritedRules) {
    if (scannedFiles >= fileLimit) return;
    await assertNoSymlinkTraversal(root, relativeDirectory || ".");
    let rules = inheritedRules;
    if (relativeDirectory) {
      const nestedIgnorePath = `${relativeDirectory}/.gitignore`;
      if (!isIgnored(nestedIgnorePath, false, inheritedRules)) {
        rules = [...inheritedRules, ...await readIgnoreRules(root, nestedIgnorePath, relativeDirectory)];
      }
    }

    const directory = await fs.opendir(absoluteDirectory);
    for await (const entry of directory) {
      if (scannedFiles >= fileLimit) break;
      const relativePath = relativeDirectory
        ? `${relativeDirectory}/${entry.name}`
        : entry.name;
      if (entry.isSymbolicLink() || isSensitivePath(relativePath)) continue;

      const isDirectory = entry.isDirectory();
      if (isDirectory && ALWAYS_IGNORED_DIRECTORIES.has(entry.name.toLowerCase())) continue;
      if (isIgnored(relativePath, isDirectory, rules)) continue;

      const absolutePath = path.join(absoluteDirectory, entry.name);
      if (isDirectory) {
        await walk(absolutePath, relativePath, rules);
        continue;
      }
      if (!entry.isFile()) continue;

      const stat = await fs.lstat(absolutePath);
      if (!stat.isFile() || stat.isSymbolicLink()) continue;
      scannedFiles += 1;
      if (skipOversizedFiles && stat.size > MAX_FILE_PARSE_BYTES) continue;

      let symbols = [];
      if (PARSEABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
        const text = await readFileWithinParseLimit(root, relativePath, absolutePath);
        if (text !== null) {
          symbols = extractSymbols(text, maxSymbols);
        }
      }
      files.push({
        path: relativePath,
        name: entry.name,
        size: stat.size,
        exportsAndFunctions: symbols
      });
    }
  }

  await walk(root, "", rootRules);
  return files.sort((left, right) => left.path.localeCompare(right.path));
}

export async function buildRepoIndex(repoRoot, { maxFiles = DEFAULT_MAX_FILES } = {}) {
  return buildRepoEntries(repoRoot, {
    maxFiles,
    maxSymbols: 30,
    skipOversizedFiles: true
  });
}

export async function buildRepoMap(repoRoot, { maxFiles = DEFAULT_MAX_FILES } = {}) {
  const files = await buildRepoEntries(repoRoot, { maxFiles });
  return files.map(file =>
    `${file.path}${file.exportsAndFunctions.length ? ` symbols: ${file.exportsAndFunctions.join(", ")}` : ""}`
  ).join("\n");
}
