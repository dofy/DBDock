// Every line that reaches a report, log or terminal passes through a redactor.

const MASK = "«redacted»";

const PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "«private key»"],
  [/\b(ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]{16,}/g, "$1 «key»"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^:/?#\s@]*):[^@\s/]+@/gi, `$1:${MASK}@`],
  [/\b(password|passwd|pwd|secret|token|passphrase|MYSQL_PWD|MYSQL_ROOT_PASSWORD|POSTGRES_PASSWORD|TUNNEL_PASSWORD)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, `$1$2${MASK}`],
  [/\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => (ip === "0.0.0.0" ? ip : "«ip»")],
];

export function createRedactor({ secrets = [], home = "", user = "" } = {}) {
  const literals = secrets.filter((s) => typeof s === "string" && s.length >= 4).sort((a, b) => b.length - a.length);
  return function redact(value) {
    let text = typeof value === "string" ? value : JSON.stringify(value);
    if (text === undefined) return "";
    for (const secret of literals) text = text.split(secret).join(MASK);
    for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement);
    if (home && home.length > 1) text = text.split(home).join("~");
    if (user && user.length > 2) text = text.replace(new RegExp(`\\b${escape(user)}\\b`, "g"), "<user>");
    return text;
  };
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
