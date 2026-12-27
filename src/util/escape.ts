export function escapeMermaidLabel(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/"/g, "'")
    .replace(/[[\]{}()]/g, " ")
    .replace(/[|#;]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

export function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, "\\|").replace(/\r?\n/g, " ");
}

export function markdownLink(label: string, target: string): string {
  const safeLabel = label.replace(/[[\]]/g, "");
  const encoded = target
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `[${safeLabel}](${encoded})`;
}
