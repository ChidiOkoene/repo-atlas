const SCRIPT_UNSAFE = /[<>&\u2028\u2029]/g;

/**
 * Serialize a value as JSON that is safe to embed inside an HTML document.
 * Escapes `<`, `>`, `&`, and the JavaScript line terminators U+2028 / U+2029
 * so a payload cannot break out of a `<script>` element.
 */
export function serializeForHtml(value: unknown): string {
  return JSON.stringify(value).replace(SCRIPT_UNSAFE, (char) => {
    switch (char) {
      case "<":
        return "\\u003c";
      case ">":
        return "\\u003e";
      case "&":
        return "\\u0026";
      case "\u2028":
        return "\\u2028";
      case "\u2029":
        return "\\u2029";
      default:
        return char;
    }
  });
}

export function escapeHtmlText(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

export function escapeInlineScript(source: string): string {
  return source.replace(/<\/script/gi, "<\\/script").replace(/\u2028/g, "\\u2028").replace(/\u2029/g, "\\u2029");
}
