import type { Evidence } from "../domain/types.js";
import { LineIndex } from "../util/fs.js";

export type CommentStyle = "proto" | "graphql" | "hcl" | "source";

/**
 * Replace comments with spaces while preserving newlines and string contents.
 * Single linear pass; safe for large files.
 */
export function maskComments(source: string, style: CommentStyle): string {
  const out: string[] = new Array(source.length);
  let i = 0;
  let inLine = false;
  let inBlock = false;
  let inString: '"' | "'" | "`" | undefined;
  let escape = false;
  const allowHash = style === "graphql" || style === "hcl";
  const allowSlash = style === "proto" || style === "hcl" || style === "source";
  const allowBacktick = style === "source";

  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";

    if (inLine) {
      if (ch === "\n" || ch === "\r") {
        inLine = false;
        out[i] = ch;
      } else {
        out[i] = " ";
      }
      i += 1;
      continue;
    }

    if (inBlock) {
      if (ch === "*" && next === "/") {
        out[i] = " ";
        out[i + 1] = " ";
        i += 2;
        inBlock = false;
        continue;
      }
      out[i] = ch === "\n" || ch === "\r" ? ch : " ";
      i += 1;
      continue;
    }

    if (inString) {
      out[i] = ch;
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === inString) {
        inString = undefined;
      }
      i += 1;
      continue;
    }

    if (ch === '"' || ch === "'" || (allowBacktick && ch === "`")) {
      inString = ch;
      out[i] = ch;
      i += 1;
      continue;
    }

    if (allowHash && ch === "#") {
      inLine = true;
      out[i] = " ";
      i += 1;
      continue;
    }

    if (allowSlash && ch === "/" && next === "/") {
      inLine = true;
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      continue;
    }

    if (allowSlash && ch === "/" && next === "*") {
      inBlock = true;
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      continue;
    }

    out[i] = ch;
    i += 1;
  }

  return out.join("");
}

export function makeEvidence(file: string, line: number, snippet: string, extractor: string): Evidence {
  return {
    file,
    line,
    snippet: snippet.trim().slice(0, 240),
    extractor,
  };
}

export function evidenceAt(file: string, lines: LineIndex, index: number, extractor: string): Evidence {
  const line = lines.lineAt(index);
  return makeEvidence(file, line, lines.snippet(line), extractor);
}

export function isIdentStart(ch: string): boolean {
  return (ch >= "A" && ch <= "Z") || (ch >= "a" && ch <= "z") || ch === "_";
}

export function isIdentPart(ch: string): boolean {
  return isIdentStart(ch) || (ch >= "0" && ch <= "9");
}

export function skipWs(text: string, index: number): number {
  let i = index;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      i += 1;
      continue;
    }
    break;
  }
  return i;
}

export function readIdent(text: string, index: number): { ident: string; next: number } | undefined {
  if (!isIdentStart(text[index] ?? "")) {
    return undefined;
  }
  let i = index + 1;
  while (i < text.length && isIdentPart(text[i] ?? "")) {
    i += 1;
  }
  return { ident: text.slice(index, i), next: i };
}

export function findMatchingBrace(text: string, openIndex: number): number {
  let depth = 0;
  let inString: '"' | "'" | undefined;
  let escape = false;
  for (let i = openIndex; i < text.length; i += 1) {
    const ch = text[i] ?? "";
    if (inString) {
      if (escape) {
        escape = false;
      } else if (ch === "\\") {
        escape = true;
      } else if (ch === inString) {
        inString = undefined;
      }
      continue;
    }
    if (ch === '"' || ch === "'") {
      inString = ch;
      continue;
    }
    if (ch === "{") {
      depth += 1;
    } else if (ch === "}") {
      depth -= 1;
      if (depth === 0) {
        return i;
      }
    }
  }
  return -1;
}
