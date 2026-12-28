"use client";

import { OnboardingDialog } from "@/components/onDemand/dialogs";
import type { CreateProjectOutcome, CreateProjectRequestOptions } from "@/hooks/useProjectCuration";

import type { GuideProject } from "./ProjectStep";
import { useOnboarding } from "./useOnboarding";

/** Mounted once in the Viewer: opens by itself on a first run and from the menus. */
export function OnboardingHost({ projects, currentProject, onCreateProject }: {
  projects?: readonly GuideProject[];
  currentProject?: string | null;
  onCreateProject?: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
}) {
  const { mode, step, opening, marker, markerStatus, legacyState, selfOpened, hostPlatform, hostWsl, checkMinutes, close } = useOnboarding();
  if (!mode) return null;
  return (
    <OnboardingDialog
      key={`${mode}:${opening}`}
      mode={mode}
      initialStep={step}
      marker={marker}
      markerStatus={markerStatus}
      legacyState={legacyState}
      selfOpened={selfOpened}
      hostPlatform={hostPlatform}
      hostWsl={hostWsl}
      onClose={close}
      projects={projects}
      currentProject={currentProject}
      checkMinutes={checkMinutes ?? undefined}
      onCreateProject={onCreateProject}
    />
  );
}
