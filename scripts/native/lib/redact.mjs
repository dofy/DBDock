// Every line that reaches a report, log or terminal passes through a redactor.

const MASK = "«redacted»";

const PATTERNS = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z0-9 ]*PRIVATE KEY-----/g, "«private key»"],
  [/\b(ssh-(?:ed25519|rsa|dss)|ecdsa-sha2-nistp\d+) [A-Za-z0-9+/=]{16,}/g, "$1 «key»"],
  [/\b([a-z][a-z0-9+.-]*:\/\/[^:/?#\s@]*):[^@\s/]+@/gi, `$1:${MASK}@`],
  [/\b(password|passwd|pwd|secret|token|passphrase|MYSQL_PWD|MYSQL_ROOT_PASSWORD|POSTGRES_PASSWORD|TUNNEL_PASSWORD)(\s*[=:]\s*)("[^"]*"|'[^']*'|[^\s,;]+)/gi, `$1$2${MASK}`],
  [/\b(?!127\.)(?:\d{1,3}\.){3}\d{1,3}\b/g, (ip) => (ip === "0.0.0.0" ? ip : "«ip»")],
];

/** Any value becomes a string: cycles, BigInt, functions and undefined never throw. */
function toText(value) {
  if (typeof value === "string") return value;
  if (value === undefined) return "";
  try {
    const json = JSON.stringify(value, (_k, v) => (typeof v === "bigint" ? v.toString() : v));
    return json === undefined ? String(value) : json;
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/** `aliases` maps literal values (paths, account names) to fixed labels before the patterns run. */
export function createRedactor({ secrets = [], home = "", user = "", aliases = [] } = {}) {
  const forms = (s) => [s, JSON.stringify(s).slice(1, -1)];
  const literals = [...new Set(secrets.filter((s) => typeof s === "string" && s.length >= 4).flatMap(forms))].sort((a, b) => b.length - a.length);
  const named = aliases
    .filter(([from]) => typeof from === "string" && from.length >= 4)
    .flatMap(([from, to]) => forms(from).map((f) => [f, to]))
    .sort((a, b) => b[0].length - a[0].length);
  return function redact(value) {
    let text = toText(value);
    for (const secret of literals) text = text.split(secret).join(MASK);
    for (const [from, to] of named) text = text.split(from).join(to);
    for (const [pattern, replacement] of PATTERNS) text = text.replace(pattern, replacement);
    if (home && home.length > 1) text = text.split(home).join("~");
    if (user && user.length > 2) text = text.replace(new RegExp(`\\b${escape(user)}\\b`, "g"), "<user>");
    return text;
  };
}

function escape(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
