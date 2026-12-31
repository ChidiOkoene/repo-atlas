export interface GitignoreRule {
  negated: boolean;
  directoryOnly: boolean;
  regex: RegExp;
}

export function parseGitignore(text: string): GitignoreRule[] {
  const rules: GitignoreRule[] = [];
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) {
      continue;
    }
    let pattern = line;
    let negated = false;
    if (pattern.startsWith("!")) {
      negated = true;
      pattern = pattern.slice(1);
    }
    let directoryOnly = false;
    if (pattern.endsWith("/")) {
      directoryOnly = true;
      pattern = pattern.slice(0, -1);
    }
    if (pattern.startsWith("/")) {
      pattern = pattern.slice(1);
    }
    rules.push({
      negated,
      directoryOnly,
      regex: globToRegExp(pattern),
    });
  }
  return rules;
}

export function isIgnored(relPath: string, isDirectory: boolean, rules: readonly GitignoreRule[]): boolean {
  const posix = relPath.replace(/\\/g, "/").replace(/^\.\//, "");
  const base = posix.split("/").pop() ?? posix;
  let ignored = false;
  for (const rule of rules) {
    if (rule.directoryOnly && !isDirectory) {
      continue;
    }
    if (rule.regex.test(posix) || rule.regex.test(base)) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

function globToRegExp(pattern: string): RegExp {
  let source = "";
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i] ?? "";
    if (char === "*" && pattern[i + 1] === "*") {
      source += ".*";
      i += 1;
      if (pattern[i + 1] === "/") {
        i += 1;
      }
      continue;
    }
    if (char === "*") {
      source += "[^/]*";
      continue;
    }
    if (char === "?") {
      source += "[^/]";
      continue;
    }
    source += char.replace(/[.+^${}()|[\]\\]/g, "\\$&");
  }
  return new RegExp(`(?:^|/)${source}(?:/.*)?$`);
}
