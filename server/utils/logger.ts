const SENSITIVE_PARAM_PATTERN =
  /([?&](?:token|key|api_key|apikey|sig|signature|auth|password|secret|cookie|cookies|session)=)[^&\s]+/gi;

export function redactUrl(rawUrl: string): string {
  return rawUrl.replace(SENSITIVE_PARAM_PATTERN, "$1[REDACTED]");
}

function serializeMeta(meta?: Record<string, unknown>): string {
  if (!meta) return "";
  const safe: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(meta)) {
    if (/token|secret|password|key|auth|cookie|session/i.test(key)) {
      safe[key] = "[REDACTED]";
    } else if (typeof value === "string") {
      safe[key] = redactUrl(value);
    } else {
      safe[key] = value;
    }
  }
  return ` ${JSON.stringify(safe)}`;
}

export const logger = {
  info(message: string, meta?: Record<string, unknown>): void {
    console.info(`[relay] ${message}${serializeMeta(meta)}`);
  },
  warn(message: string, meta?: Record<string, unknown>): void {
    console.warn(`[relay] WARN: ${message}${serializeMeta(meta)}`);
  },
  error(message: string, meta?: Record<string, unknown>): void {
    console.error(`[relay] ERROR: ${message}${serializeMeta(meta)}`);
  },
};
