import { useId, type ReactNode } from "react";
import { X } from "lucide-react";
import { t } from "../i18n";
import { topLayer, useLayer } from "../layers";
import { useFeedbackDialog } from "./FeedbackDialog";

interface Props {
  title: ReactNode;
  children: ReactNode;
  className?: string;
  bodyClassName?: string;
  actions?: ReactNode;
  footerClassName?: string;
  footer?: ReactNode | ((dismiss: () => void) => ReactNode);
  busy?: boolean;
  dirty?: boolean;
  onClose: () => void;
}

export function Modal({ title, children, className = "", bodyClassName = "", actions, footer, footerClassName = "", busy, dirty, onClose }: Props) {
  const id = useId();
  const { ask } = useFeedbackDialog();
  const dismiss = async () => {
    if (busy || topLayer() !== layer.current) return;
    if (dirty && !await ask(t("Discard unsaved changes?"), {
      title: t("Discard changes"), kind: "danger", okLabel: t("Discard"),
    })) return;
    onClose();
  };
  const layer = useLayer(dismiss);

  return <div ref={layer} className="modal-backdrop" onMouseDown={event => {
    if (event.target === event.currentTarget) {
      event.preventDefault();
      void dismiss();
    }
  }}>
    <div className={`modal shell-modal ${className}`} role="dialog" aria-modal="true" aria-labelledby={id} aria-busy={busy} tabIndex={-1}>
      <div className="modal-head">
        <h2 id={id}>{title}</h2>
        <div className="row">
          {actions}
          <button type="button" className="icon-btn" disabled={busy} onClick={dismiss} aria-label={t("Close")}><X size={14} /></button>
        </div>
      </div>
      <div className={`modal-body ${bodyClassName}`}>{children}</div>
      {footer && <div className={`modal-footer actions ${footerClassName}`}>{typeof footer === "function" ? footer(dismiss) : footer}</div>}
    </div>
  </div>;
}
