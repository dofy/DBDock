import { useEffect, useState, type ReactNode } from "react";
import { Check, CircleAlert, Copy, CornerDownRight } from "lucide-react";
import { t, tf } from "../i18n";
import { useToast } from "./Toast";

interface Props {
  title: string;
  /** Localized DBDock-owned error summary when recognized; omit/undefined for native driver errors. */
  summary?: string;
  /** Full raw diagnostic message from the database or runtime. */
  detail: string;
  /** Explicit override for whether raw error details start expanded. Defaults to expanding when `summary` is empty. */
  defaultExpanded?: boolean;
  /** Optional 1-based error line/column for jump-to-location button. */
  location?: { line: number; column?: number };
  onJumpToLocation?: () => void;
  /** Optional primary recovery action (e.g. Back to SQL editor). */
  action?: ReactNode;
}

/** Unified inline error card for SQL execution and execution plan failures. */
export function InlineErrorCard({
  title,
  summary,
  detail,
  defaultExpanded,
  location,
  onJumpToLocation,
  action,
}: Props) {
  const toast = useToast();
  const [copied, setCopied] = useState(false);
  const expandDetails = defaultExpanded ?? !summary;

  useEffect(() => {
    setCopied(false);
  }, [detail]);

  useEffect(() => {
    if (!copied) return;
    const timer = window.setTimeout(() => setCopied(false), 2000);
    return () => window.clearTimeout(timer);
  }, [copied]);

  const copyDetail = async () => {
    try {
      await navigator.clipboard.writeText(detail);
      setCopied(true);
      toast("ok", t("Error details copied"));
    } catch {
      toast("error", t("Could not copy the error details"));
    }
  };

  const locationLabel = location
    ? (location.column !== undefined
      ? tf("Jump to line {line}, column {column}", { line: location.line, column: location.column })
      : tf("Jump to line {line}", { line: location.line }))
    : null;

  return (
    <div className="query-feedback">
      <div className="query-error inline-error-card" role="alert">
        <div className="query-error-summary">
          <CircleAlert size={16} aria-hidden="true" />
          <div className="inline-error-heading">
            <strong>{title}</strong>
            {summary && <p>{summary}</p>}
          </div>
        </div>
        {expandDetails ? (
          <pre className="inline-error-detail">{detail}</pre>
        ) : (
          <details key={detail}>
            <summary>{t("Error details")}</summary>
            <pre className="inline-error-detail">{detail}</pre>
          </details>
        )}
        <div className="inline-error-actions">
          {locationLabel && onJumpToLocation && (
            <button type="button" className="inline-error-jump" onClick={onJumpToLocation}>
              <CornerDownRight size={14} aria-hidden="true" />
              {locationLabel}
            </button>
          )}
          <button type="button" onClick={() => void copyDetail()}>
            {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
            {copied ? t("Copied") : t("Copy details")}
          </button>
          {action}
        </div>
      </div>
    </div>
  );
}
