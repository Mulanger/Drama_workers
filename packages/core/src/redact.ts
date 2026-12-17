const SENSITIVE_KEY =
  /authorization|token|secret|password|api[_-]?key|service[_-]?role|signature|credential|cookie/i;

export function redact(value: unknown, secrets: readonly string[] = [], depth = 0): unknown {
  if (depth > 8) return "[MAX_DEPTH]";
  if (typeof value === "string") return redactString(value, secrets);
  if (typeof value === "number" || typeof value === "boolean" || value === null || value === undefined) {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => redact(item, secrets, depth + 1));
  }
  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(value)) {
      out[key] = SENSITIVE_KEY.test(key) ? "[REDACTED]" : redact(inner, secrets, depth + 1);
    }
    return out;
  }
  return "[UNSERIALIZABLE]";
}

export function redactString(input: string, secrets: readonly string[] = []): string {
  let out = input;
  for (const secret of secrets) {
    if (secret.length < 8) continue;
    out = out.split(secret).join("[REDACTED]");
  }
  out = out.replace(/X-Amz-Signature=[^&\s"]+/gi, "X-Amz-Signature=[REDACTED]");
  out = out.replace(/X-Amz-Credential=[^&\s"]+/gi, "X-Amz-Credential=[REDACTED]");
  out = out.replace(/Bearer\s+[A-Za-z0-9._~+/-]+=*/gi, "Bearer [REDACTED]");
  return out;
}
