"use client";

import { useLocale } from "@/lib/i18n";
import { ProjectSettingRow } from "@/components/ProjectSettingRow";

import { useShareProject } from "./useShareProject";

export function ShareProjectRow({ project, variant }: { project: string; variant: "menu" | "sheet" }) {
  const { t } = useLocale();
  const share = useShareProject(project);
  const hint = share.failed ? t("links.shareFailed") : share.eligible ? t(share.enabled ? "links.shareOn" : "links.shareOff") : t("links.cannotShare");
  return <><ProjectSettingRow label={t("links.shareProject")} hint={hint}
    enabled={share.enabled} disabled={share.disabled} failed={share.failed} variant={variant}
    rowProps={{ "data-share-project": share.enabled ? "on" : "off" }} switchProps={{ "data-share-project-switch": "", onClick: () => void share.toggle() }} />
    {share.failed && !share.view ? <button type="button" className={`${variant === "sheet" ? "px-4" : "px-2"} text-left text-ui text-accent`} onClick={share.retry}>{t("links.retryShare")}</button> : null}</>;
}
