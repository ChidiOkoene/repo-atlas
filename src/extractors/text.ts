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

/** Mask GraphQL comments, block strings, and quoted strings while preserving line counts. */
export function maskGraphql(source: string): string {
  const out: string[] = new Array(source.length);
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    const next2 = source[i + 2] ?? "";

    if (ch === "#") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }

    if (ch === '"' && next === '"' && next2 === '"') {
      out[i] = " ";
      out[i + 1] = " ";
      out[i + 2] = " ";
      i += 3;
      while (i < source.length) {
        if (source[i] === '"' && source[i + 1] === '"' && source[i + 2] === '"') {
          out[i] = " ";
          out[i + 1] = " ";
          out[i + 2] = " ";
          i += 3;
          break;
        }
        out[i] = source[i] === "\n" || source[i] === "\r" ? (source[i] ?? " ") : " ";
        i += 1;
      }
      continue;
    }

    if (ch === '"') {
      out[i] = " ";
      i += 1;
      let escape = false;
      while (i < source.length) {
        const current = source[i] ?? "";
        out[i] = current === "\n" || current === "\r" ? current : " ";
        if (escape) {
          escape = false;
        } else if (current === "\\") {
          escape = true;
        } else if (current === '"') {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    out[i] = ch;
    i += 1;
  }
  return out.join("");
}

/** Mask HCL comments and heredocs across an entire Terraform file. */
export function maskTerraform(source: string): string {
  return maskHeredocs(maskComments(source, "hcl"));
}

export function maskHeredocs(source: string): string {
  const out = source.split("");
  let i = 0;
  let inString: '"' | "'" | undefined;
  let escape = false;

  while (i < source.length) {
    const ch = source[i] ?? "";
    if (inString) {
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
    if (ch === '"' || ch === "'") {
      inString = ch;
      i += 1;
      continue;
    }
    if (ch === "<" && source[i + 1] === "<") {
      const header = readHeredocHeader(source, i);
      if (header) {
        const end = findHeredocEnd(source, header.contentStart, header.marker, header.indented);
        const stop = end < 0 ? source.length : end;
        for (let j = i; j < stop; j += 1) {
          const current = source[j] ?? "";
          out[j] = current === "\n" || current === "\r" ? current : " ";
        }
        i = stop;
        continue;
      }
    }
    i += 1;
  }
  return out.join("");
}

function readHeredocHeader(
  source: string,
  index: number,
): { marker: string; indented: boolean; contentStart: number } | undefined {
  let i = index + 2;
  let indented = false;
  if ((source[i] ?? "") === "-") {
    indented = true;
    i += 1;
  }
  const marker = readIdent(source, i);
  if (!marker) {
    return undefined;
  }
  i = marker.next;
  while (i < source.length && source[i] !== "\n") {
    i += 1;
  }
  if (source[i] === "\n") {
    i += 1;
  }
  return { marker: marker.ident, indented, contentStart: i };
}

function findHeredocEnd(source: string, from: number, marker: string, indented: boolean): number {
  let i = from;
  while (i <= source.length) {
    const lineStart = i;
    while (i < source.length && source[i] !== "\n") {
      i += 1;
    }
    const line = source.slice(lineStart, i);
    const trimmed = indented ? line.trim() : line.replace(/\r$/, "");
    if (trimmed === marker) {
      return i < source.length ? i + 1 : i;
    }
    if (i >= source.length) {
      return -1;
    }
    i += 1;
  }
  return -1;
}

export type SourceLanguage = "python" | "clike";

/**
 * Mask comments, docstrings, and string literals for gRPC stub scanning.
 * Channel-call scanning should use maskSourceComments() so target hosts remain visible.
 */
export function maskSourceForStubs(source: string, language: SourceLanguage): string {
  return maskSource(source, language, true);
}

export function maskSourceComments(source: string, language: SourceLanguage): string {
  return maskSource(source, language, false);
}

function maskSource(source: string, language: SourceLanguage, maskStrings: boolean): string {
  const out: string[] = new Array(source.length);
  let i = 0;
  while (i < source.length) {
    const ch = source[i] ?? "";
    const next = source[i + 1] ?? "";
    const next2 = source[i + 2] ?? "";

    if (language === "python" && (ch === '"' || ch === "'") && next === ch && next2 === ch) {
      const quote = ch;
      out[i] = " ";
      out[i + 1] = " ";
      out[i + 2] = " ";
      i += 3;
      while (i < source.length) {
        if (source[i] === quote && source[i + 1] === quote && source[i + 2] === quote) {
          out[i] = " ";
          out[i + 1] = " ";
          out[i + 2] = " ";
          i += 3;
          break;
        }
        const current = source[i] ?? "";
        out[i] = current === "\n" || current === "\r" ? current : " ";
        i += 1;
      }
      continue;
    }

    if (ch === '"' || ch === "'" || (language === "clike" && ch === "`")) {
      const quote = ch;
      out[i] = maskStrings ? " " : ch;
      i += 1;
      let escape = false;
      while (i < source.length) {
        const current = source[i] ?? "";
        if (maskStrings) {
          out[i] = current === "\n" || current === "\r" ? current : " ";
        } else {
          out[i] = current;
        }
        if (escape) {
          escape = false;
        } else if (current === "\\") {
          escape = true;
        } else if (current === quote) {
          i += 1;
          break;
        }
        i += 1;
      }
      continue;
    }

    if (language === "python" && ch === "#") {
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }

    if (language === "clike" && ch === "/" && next === "/") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < source.length && source[i] !== "\n" && source[i] !== "\r") {
        out[i] = " ";
        i += 1;
      }
      continue;
    }

    if (language === "clike" && ch === "/" && next === "*") {
      out[i] = " ";
      out[i + 1] = " ";
      i += 2;
      while (i < source.length) {
        if (source[i] === "*" && source[i + 1] === "/") {
          out[i] = " ";
          out[i + 1] = " ";
          i += 2;
          break;
        }
        const current = source[i] ?? "";
        out[i] = current === "\n" || current === "\r" ? current : " ";
        i += 1;
      }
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
