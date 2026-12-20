import { BookOpen, Info } from "lucide-react";
import { siGithub } from "simple-icons";
import type { Kind } from "../api";
import { t } from "../i18n";
import { AboutBrand, ResourceButton, useAppVersion } from "./AboutBrand";
import { DbIcon } from "./DbIcon";
import { Modal } from "./Modal";

const KINDS: Kind[] = ["mysql", "postgres", "sqlite", "redis", "mongodb", "d1"];

export function AboutDialog({ onClose }: { onClose: () => void }) {
  const version = useAppVersion();
  return <Modal className="about" title={<><Info size={16} />{t("About")}</>} onClose={onClose}
    footer={<>
      <ResourceButton command="open_help"><BookOpen size={14} />{t("Help")}</ResourceButton>
      <ResourceButton command="open_github">
        <svg viewBox="0 0 24 24" width={14} height={14} aria-hidden="true">
          <path d={siGithub.path} fill="currentColor" />
        </svg>GitHub
      </ResourceButton>
    </>}>
    <AboutBrand version={version} />
    <p className="about-tagline">{t("A database client for the stores you actually use, with SSH built in.")}</p>
    <div className="about-kinds">{KINDS.map(kind => <DbIcon key={kind} kind={kind} size={28} />)}</div>
    <p className="about-link">github.com/dofy/DBDock</p>
  </Modal>;
}
