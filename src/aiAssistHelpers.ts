export interface InlineSegment {
  kind: "text" | "code";
  value: string;
}

export type AnswerBlock =
  | { kind: "paragraph"; text: string }
  | { kind: "code"; lang: string; code: string }
  | { kind: "list"; ordered: boolean; start?: number; items: string[] };

const SQL_LANGUAGES = new Set([
  "sql",
  "postgresql",
  "postgres",
  "pgsql",
  "mysql",
  "sqlite",
  "mariadb",
  "tsql",
  "plsql",
]);

const SQL_LEAD_RE =
  /^\s*(?:--[^\n]*\n\s*|\/\*[\s\S]*?\*\/\s*)*(?:SELECT|WITH|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|EXPLAIN|SHOW|PRAGMA|DESCRIBE|DESC|MERGE|VALUES)\b/i;

export function parseInlineCode(text: string): InlineSegment[] {
  const parts = text.split(/(`[^`\n]+`)/g);
  const out: InlineSegment[] = [];
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    if (i % 2 === 1) {
      out.push({ kind: "code", value: part.slice(1, -1) });
    } else {
      out.push({ kind: "text", value: part });
    }
  }
  return out;
}

export function isSqlFenceLanguage(lang: string, code: string): boolean {
  const normalized = lang.trim().toLowerCase();
  if (normalized) return SQL_LANGUAGES.has(normalized);
  return SQL_LEAD_RE.test(code);
}

/**
 * Safely parse model answer text into paragraphs, fenced code blocks, and
 * ordered/unordered lists. Never produces HTML; callers render pure React nodes.
 */
export function parseAnswerBlocks(raw: string): AnswerBlock[] {
  const text = raw.replace(/\r\n?/g, "\n");
  if (!text) return [];

  const lines = text.split("\n");
  const blocks: AnswerBlock[] = [];
  let i = 0;

  // Match 3+ backticks with optional whitespace before the info string (e.g. ``` sql).
  // Reject info strings containing backticks per CommonMark so inline code is never misparsed.
  const matchFenceStart = (line: string) => {
    const match = /^\s*(`{3,})[ \t]*([^`\n]*)$/.exec(line);
    if (!match) return null;
    const ticks = match[1].length;
    const info = match[2].trim();
    const lang = info ? info.split(/\s+/)[0] : "";
    return { ticks, lang };
  };
  const isFenceEnd = (line: string, minTicks: number) => {
    const match = /^\s*(`{3,})\s*$/.exec(line);
    return !!match && match[1].length >= minTicks;
  };
  const unorderedMatch = (line: string) => /^\s{0,3}[-*+]\s+(.+)$/.exec(line);
  const orderedMatch = (line: string) => /^\s{0,3}(\d+)\.\s+(.+)$/.exec(line);

  const nextNonBlankIndex = (from: number) => {
    let cursor = from;
    while (cursor < lines.length && !lines[cursor].trim()) cursor++;
    return cursor;
  };

  while (i < lines.length) {
    const line = lines[i];

    // Skip blank separator lines between blocks
    if (!line.trim()) {
      i++;
      continue;
    }

    // Fenced code block
    const fence = matchFenceStart(line);
    if (fence) {
      i++;
      const codeLines: string[] = [];
      while (i < lines.length && !isFenceEnd(lines[i], fence.ticks)) {
        codeLines.push(lines[i]);
        i++;
      }
      if (i < lines.length && isFenceEnd(lines[i], fence.ticks)) i++;
      blocks.push({ kind: "code", lang: fence.lang, code: codeLines.join("\n") });
      continue;
    }

    // Unordered list (supports loose lists separated by blank lines)
    const ul = unorderedMatch(line);
    if (ul) {
      const items: string[] = [];
      while (i < lines.length) {
        const match = unorderedMatch(lines[i]);
        if (match) {
          items.push(match[1]);
          i++;
          continue;
        }
        if (!lines[i].trim()) {
          const next = nextNonBlankIndex(i + 1);
          if (next < lines.length && unorderedMatch(lines[next])) {
            i = next;
            continue;
          }
        }
        break;
      }
      blocks.push({ kind: "list", ordered: false, items });
      continue;
    }

    // Ordered list (preserves initial start number and joins loose blank-line items)
    const ol = orderedMatch(line);
    if (ol) {
      const start = Number(ol[1]);
      const items: string[] = [];
      while (i < lines.length) {
        const match = orderedMatch(lines[i]);
        if (match) {
          items.push(match[2]);
          i++;
          continue;
        }
        if (!lines[i].trim()) {
          const next = nextNonBlankIndex(i + 1);
          if (next < lines.length && orderedMatch(lines[next])) {
            i = next;
            continue;
          }
        }
        break;
      }
      blocks.push({ kind: "list", ordered: true, start, items });
      continue;
    }

    // Plain text paragraph (stops on blank line, fence, or list start)
    const paraLines: string[] = [];
    while (
      i < lines.length &&
      lines[i].trim() &&
      !matchFenceStart(lines[i]) &&
      !unorderedMatch(lines[i]) &&
      !orderedMatch(lines[i])
    ) {
      paraLines.push(lines[i]);
      i++;
    }
    if (paraLines.length) {
      blocks.push({ kind: "paragraph", text: paraLines.join("\n") });
    }
  }

  return blocks;
}

export interface PreservedDraft {
  prompt: string;
  sql: string;
  standaloneSql: string;
  summary: string;
  validation?: { context: string[]; readQuery: boolean };
  title: string;
  reason: string;
  acknowledged?: boolean;
}

export function buildPreservedDraft(input: {
  prompt: string;
  sql: string;
  standaloneSql: string;
  summary: string;
  validation?: { context: string[]; readQuery: boolean };
  title?: string;
  reason: string;
}): PreservedDraft {
  return {
    prompt: input.prompt,
    sql: input.sql.trim(),
    standaloneSql: input.standaloneSql,
    summary: input.summary,
    validation: input.validation,
    title: input.title ?? "Draft kept after query changed",
    reason: input.reason,
    acknowledged: false,
  };
}

export function isNearBottom(
  metrics: { scrollTop: number; clientHeight: number; scrollHeight: number },
  threshold = 32,
): boolean {
  if (metrics.scrollHeight <= metrics.clientHeight) return true;
  return metrics.scrollHeight - (metrics.scrollTop + metrics.clientHeight) <= threshold;
}

const SETTINGS_ERROR_RE =
  /configure an ai model|choose a model|api[\s_-]?key|unauthorized|forbidden|http\s*(?:401|403|404)|authentication|invalid[\s_-]?key|no key|missing key|keychain|service url|model\s+not\s+found|未配置|未设置|密钥|金鑰|認証|モデル/i;

export function needsAiSettings(error: string, model: string): boolean {
  if (!model.trim()) return true;
  return SETTINGS_ERROR_RE.test(error);
}

/**
 * Ask the host shell to open Settings directly at the AI service section via
 * the PR-A3 cancelable event contract; fall back once to generic Settings when
 * unclaimed.
 */
export function openAiSettings(onOpenSettings?: () => void): void {
  if (onOpenSettings) {
    onOpenSettings();
    return;
  }
  const claimed = !window.dispatchEvent(
    new CustomEvent("dbdock:open-settings-section", {
      cancelable: true,
      detail: { section: "ai" },
    }),
  );
  if (!claimed) {
    window.dispatchEvent(new CustomEvent("dbdock:menu", { detail: "settings" }));
  }
}
