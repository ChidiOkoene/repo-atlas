const URL_PASSWORD = /([a-z][a-z0-9+.-]*:\/\/)([^/\s?#]*:[^/\s?#]*)@/gi;
const HTTP_TOKEN_USER = /(https?:\/\/)([^/\s?#:@]+)@/gi;
const SCP_PASSWORD = /\b([^@\s/:]+):([^@\s/]+)@([^:\s]+):/g;
const SENSITIVE_QUERY = /([?&](?:token|access_token|key|secret|password|auth)=)([^&#\s]*)/gi;

/** Strip embedded credentials from git URLs and free-form log text. */
export function redactSecrets(text: string): string {
  return text
    .replace(URL_PASSWORD, "$1***@")
    .replace(HTTP_TOKEN_USER, "$1***@")
    .replace(SCP_PASSWORD, "***@$3:")
    .replace(SENSITIVE_QUERY, "$1***");
}

export function redactUrl(url: string): string {
  return redactSecrets(url);
}
