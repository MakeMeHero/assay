const patterns: RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/g,
  /\bsk-[A-Za-z0-9_-]{16,}\b/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /((?:password|passwd|secret|token|api[_-]?key|authorization)\s*[=:]\s*)([^\s,;]{4,})/gi,
];

export function redactText(input: string): { text: string; redacted: boolean } {
  let output = input;
  for (const pattern of patterns) output = output.replace(pattern, (match, prefix?: string) => {
    if (typeof prefix === 'string') return `${prefix}<redacted>`;
    return '<redacted>';
  });
  return { text: output, redacted: output !== input };
}
