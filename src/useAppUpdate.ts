import { invoke } from "./invoke";
import { isTauri } from "@tauri-apps/api/core";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { useCallback, useEffect, useRef, useState } from "react";
import { useToast } from "./components/Toast";
import { resolveLocale, t, tf } from "./i18n";
import { getSettings, savedSettings } from "./settings";

const STARTUP_DELAY = 10_000;
const CHECK_INTERVAL = 24 * 60 * 60 * 1000;

type UpdatePolicy = "unsupported" | "local" | "supported";
const localUpdate = {
  en: { label: "Local development build", notice: "To keep the local signature, update DBDock with pnpm install:local." },
  "zh-CN": { label: "本地开发版", notice: "为保留本地签名，请运行 pnpm install:local 更新 DBDock。" },
  "zh-TW": { label: "本機開發版", notice: "為保留本機簽章，請執行 pnpm install:local 更新 DBDock。" },
  ja: { label: "ローカル開発版", notice: "ローカル署名を維持するには、pnpm install:local を実行して DBDock を更新してください。" },
};

export function useAppUpdate(automatic: boolean, restart: () => Promise<void>) {
  const toast = useToast();
  const [policy, setPolicy] = useState<UpdatePolicy>("unsupported");
  const supported = policy === "supported";
  const [available, setAvailable] = useState<Update | null>(null);
  const [installed, setInstalled] = useState(false);
  const [status, setStatus] = useState<"checking" | "installing" | null>(null);
  const busy = useRef(false);
  const [notice, setNotice] = useState("");
  const report = useCallback((kind: Parameters<typeof toast>[0], text: string) => {
    setNotice(text);
    toast(kind, text);
  }, [toast]);

  useEffect(() => {
    if (!isTauri()) return;
    let active = true;
    void invoke<UpdatePolicy>("app_update_policy").then((value) => {
      if (active) setPolicy(value);
    }).catch(() => {});
    return () => { active = false; };
  }, []);

  const checkForUpdates = useCallback(async (manual: boolean) => {
    if (!supported || busy.current) return;
    if (!manual && !savedSettings().automaticallyCheckForUpdates) return;
    busy.current = true;
    setStatus("checking");
    setNotice("");
    try {
      const update = await check({ timeout: 20_000 });
      if (!update) {
        if (manual) report("info", t("DBDock is up to date."));
        return;
      }
      if (!manual && !savedSettings().automaticallyCheckForUpdates) {
        await update.close();
        return;
      }
      setAvailable(update);
      report("info", tf("DBDock {version} is available.", { version: update.version }));
    } catch {
      if (manual) report("error", t("Could not check for updates. Try again later."));
    } finally {
      busy.current = false;
      setStatus(null);
    }
  }, [supported, report]);

  useEffect(() => {
    if (!supported || !automatic || available || installed) return;
    const run = () => { void checkForUpdates(false); };
    const startup = window.setTimeout(run, STARTUP_DELAY);
    const daily = window.setInterval(run, CHECK_INTERVAL);
    return () => {
      window.clearTimeout(startup);
      window.clearInterval(daily);
    };
  }, [supported, automatic, available, installed, checkForUpdates]);

  if (policy === "local") {
    const { label, notice } = localUpdate[resolveLocale(getSettings().language)];
    const explain = () => toast("info", notice);
    return { policy, label, notice, pending: false, busy: false, run: explain, checkManually: explain };
  }

  const checkManually = () => {
    if (!supported || busy.current) return;
    if (installed) report("info", t("Update installed. Restart DBDock to finish."));
    else if (available) report("info", tf("DBDock {version} is available.", { version: available.version }));
    else return checkForUpdates(true);
  };

  const run = async () => {
    if (!supported || busy.current) return;
    if (installed) {
      await restart();
      return;
    }
    if (!available) {
      await checkForUpdates(true);
      return;
    }

    busy.current = true;
    setStatus("installing");
    try {
      await available.downloadAndInstall(undefined, { timeout: 120_000 });
      setInstalled(true);
      setAvailable(null);
      report("ok", t("Update installed. Restart DBDock to finish."));
      await available.close().catch(() => {});
    } catch {
      report("error", t("Could not install the update. Try again later."));
    } finally {
      busy.current = false;
      setStatus(null);
    }
  };

  const label = status === "checking" ? t("Checking for updates…")
    : status === "installing" ? t("Installing update…")
    : installed ? t("Restart to finish update")
    : available ? tf("Install {version}", { version: available.version })
    : t("Check for Updates");

  return { policy, notice, pending: !!available || installed, busy: status !== null, label, run,
    checkManually: supported && status === null ? checkManually : undefined };
}
