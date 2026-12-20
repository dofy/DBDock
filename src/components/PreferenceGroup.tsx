import type { ReactNode } from "react";
import type { LucideIcon } from "lucide-react";

export function PreferenceGroup({ title, children }: { title: string; children: ReactNode }) {
  return <section className="preference-group"><h3>{title}</h3><div className="preference-card">{children}</div></section>;
}

export function PreferenceRow({ icon: Icon, title, detail, children, htmlFor }: {
  htmlFor?: string; icon: LucideIcon; title: string; detail?: string; children?: ReactNode;
}) {
  return <div className="preference-row">
    <Icon className="preference-symbol" size={20} aria-hidden="true" />
    <div className="preference-copy"><strong>{htmlFor ? <label htmlFor={htmlFor}>{title}</label> : title}</strong>{detail && <p>{detail}</p>}</div>
    <div className="preference-control">{children}</div>
  </div>;
}
