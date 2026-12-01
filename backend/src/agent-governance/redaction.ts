// The same rules as python-agent/app/agent/governance/redaction.py and
// app/observability/guardrails.py.

const REDACTED = '[redacted]';

const PATTERNS: [RegExp, string][] = [
  [/sk-ant-[a-zA-Z0-9\-_]{20,}/g, REDACTED],
  [/sk-[a-zA-Z0-9]{20,}/g, REDACTED],
  [/AKIA[0-9A-Z]{16}/g, REDACTED],
  [/eyJ[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}\.[a-zA-Z0-9_-]{10,}/g, REDACTED],
  [/\b(bearer|basic)\s+[A-Za-z0-9._~+/=\-]{8,}/gi, REDACTED],
  [/\b(password|passwd|pwd|secret|token|api[_\-]?key)\b(\s*[:=]\s*)[^\s,;&"']+/gi, `$1$2${REDACTED}`],
  [/\bpat_[A-Za-z0-9]{16,}/g, REDACTED],
  [/\b(mongodb(?:\+srv)?|redis|https?):\/\/[^/\s:@]+:[^/\s@]+@/gi, `$1://${REDACTED}@`],
  [/\b(?:\d[ -]?){13,19}\b/g, REDACTED],
];
const EMAIL = /\b([A-Za-z0-9._%+-])[A-Za-z0-9._%+-]*@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;

export function secretsOnly(text: string): string {
  return PATTERNS.reduce((result, [pattern, replacement]) => result.replace(pattern, replacement), text);
}

/** For the audit trail: also masks email addresses, and is shortened. */
export function forLog(text: unknown, limit = 300): string {
  return secretsOnly(String(text ?? '')).replace(EMAIL, '$1***@$2').slice(0, limit);
}
