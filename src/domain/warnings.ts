export interface IngestWarning {
  code: string;
  message: string;
  file?: string;
}

export function warning(code: string, message: string, file?: string): IngestWarning {
  return file ? { code, message, file } : { code, message };
}

export function formatWarnings(warnings: IngestWarning[]): string {
  if (warnings.length === 0) {
    return "";
  }
  const lines = warnings.map((item) => {
    const where = item.file ? ` (${item.file})` : "";
    return `- [${item.code}] ${item.message}${where}`;
  });
  return `Warnings:\n${lines.join("\n")}\n`;
}
