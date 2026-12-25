"use client";

import { useEffect, useState, type MutableRefObject } from "react";

import { useIsMobile } from "@/hooks/useIsMobile";
import type { CreateProjectOutcome, CreateProjectRequestOptions } from "@/hooks/useProjectCuration";
import { useLocale } from "@/lib/i18n";

import { createErrorText, FolderPreview, useCreateTarget, useDirectorySuggestions, WorkspaceChoice } from "./createProjectParts";
import { DirectoryPicker, splitDirectoryPath } from "./DirectoryPicker";

const FOCUS = "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-accent/40";

export type CreateDraft = "none" | "name" | "taken";

/** The sidebar's create form, also the setup guide's "New project" step
    (#2166 §3.2): the same form and the same `/api/projects/create`.

    The name is the only required field (docs/design/create-project-by-name.md):
    the server picks, creates and binds the folder. Binding a folder that
    already exists stays one tap away, collapsed, and only for the owner —
    a project root becomes a read root, so a member never gets the picker. */
export function CreateProjectForm({
  onCreate,
  onCreated,
  onCancel,
  className = "mx-2.5 mb-1 rounded-[10px] border border-border bg-canvas/60 p-2",
  cancellable = true,
  inWindow = false,
  actionRef,
  onDraftChange,
}: {
  onCreate: (name: string, root: string | null, options?: CreateProjectRequestOptions) => Promise<CreateProjectOutcome>;
  /** The new project's key, with the name and folder it was created with; the
      folder is null when an existing project without a known folder was opened. */
  onCreated: (project: string, created: { name: string; root: string | null }) => void;
  onCancel: () => void;
  /** Where the form sits and its frame: the phone's sheet insets and frames
      it; the sidebar's window and the guide's step already do. */
  className?: string;
  /** The guide's form with nothing else to pick has no Cancel. */
  cancellable?: boolean;
  /** The sidebar's window: the New agent window's sizes and foot, Cancel and
      then the one filled button at the lower right. */
  inWindow?: boolean;
  /** Filled with the form's main action: create the project, or open the
      project that already carries the name. The guide's Continue presses it;
      the promise says whether the form ended with a project selected. */
  actionRef?: MutableRefObject<(() => Promise<boolean>) | null>;
  /** What the form holds, for a host whose own button should act on it: a
      typed name, or a name another project already carries. */
  onDraftChange?: (draft: CreateDraft) => void;
}) {
  const { t } = useLocale();
  const isMobile = useIsMobile();
  const target = useCreateTarget();
  const [name, setName] = useState("");
  /* Once the operator has written a name it is theirs; until then the chosen
     directory names the project (issue #1223). Clearing the field hands the
     default back. */
  const [nameEdited, setNameEdited] = useState(false);
  /* The collapsed secondary path: an existing folder to bind. Closed, the
     picker is not drawn and its suggestions are not requested. */
  const [existingOpen, setExistingOpen] = useState(false);
  const [root, setRoot] = useState("");
  const [openSignal, setOpenSignal] = useState(0);
  const [error, setError] = useState<string | null>(null);
  /* DUPLICATE_NAME: the project that already carries this name, offered as «Open it». */
  const [twin, setTwin] = useState<{ project: string; name: string; root: string | null } | null>(null);
  /* Set on a MISSING_DIRECTORY refusal: the error line turns into a notice
     and the mkdir-and-create action renders below it (issue #1122). */
  const [offerCreateRoot, setOfferCreateRoot] = useState(false);
  const [busy, setBusy] = useState(false);

  const { dirs, wsl, setQuery: setSuggestQuery, onQueryChange } = useDirectorySuggestions(existingOpen);

  const chooseRoot = (next: string) => {
    setRoot(next);
    setOfferCreateRoot(false);
    setError(null);
    if (nameEdited) return;
    const { tail } = splitDirectoryPath(next);
    if (tail && tail !== "/") setName(tail);
  };

  const toggleExisting = () => {
    setError(null);
    setTwin(null);
    setOfferCreateRoot(false);
    if (existingOpen) {
      setRoot("");
      setSuggestQuery("");
    }
    setExistingOpen(!existingOpen);
  };

  /**
   * The refusal about a root that was never made absolute (RELATIVE_ROOT). It
   * says what is missing and then answers with the completion rather than with
   * a rejection (issue #1223).
   *
   * It does not keep what was refused. The picker puts the value it holds at
   * the head of its list, highlighted and badged "current", so leaving it there
   * would open the completion on the very input the completion exists to
   * replace; and the suggestions go back to the browse, since a query narrowed
   * to what was just refused opens the list on nothing.
   */
  const askForADirectory = () => {
    setRoot("");
    setOfferCreateRoot(false);
    setError(t("rail.relativeRoot"));
    setSuggestQuery("");
    setOpenSignal((value) => value + 1);
  };
  const height = isMobile ? "min-h-11" : inWindow ? "h-8" : "py-1.5";
  const inputClass = `w-full border border-border bg-canvas outline-none focus-visible:ring-2 focus-visible:ring-accent/40 ${inWindow ? "rounded-control px-3 text-body" : "rounded-[9px] px-2.5 text-[12px]"} ${isMobile ? "min-h-11" : inWindow ? "h-9" : "py-1.5"}`;
  const openTwin = () => {
    if (twin) onCreated(twin.project, { name: twin.name, root: twin.root });
  };
  const submit = async (createRoot = false): Promise<boolean> => {
    if (busy) return false;
    /* A taken name only opens its project; creating again would be refused. */
    if (twin) {
      openTwin();
      return true;
    }
    if (!name.trim()) {
      setError(t("rail.invalidName"));
      return false;
    }
    /* An opened section with nothing chosen still creates by name. */
    const chosenRoot = existingOpen && !target.member ? root.trim() : "";
    setBusy(true);
    setError(null);
    setTwin(null);
    setOfferCreateRoot(false);
    const options: CreateProjectRequestOptions = {
      ...(createRoot && chosenRoot ? { createRoot: true } : {}),
      ...(target.workspaceId ? { workspaceId: target.workspaceId } : {}),
    };
    const outcome = await onCreate(name.trim(), chosenRoot || null, Object.keys(options).length ? options : undefined);
    setBusy(false);
    if (outcome.ok) {
      onCreated(outcome.project, { name: name.trim(), root: outcome.root ?? (chosenRoot || null) });
      return true;
    }
    if (outcome.code === "MISSING_DIRECTORY") {
      /* An absent directory is recoverable, and says so in the same words the
         pipeline preflight uses for it (issue #1223) — the two surfaces no
         longer disagree about whether this is fatal. */
      setOfferCreateRoot(true);
      setError(t("rail.missingRoot", { path: chosenRoot }));
      return false;
    }
    if (outcome.code === "RELATIVE_ROOT") {
      askForADirectory();
      return false;
    }
    if (outcome.code === "DUPLICATE_NAME" && outcome.project) {
      setTwin({ project: outcome.project, name: outcome.displayName ?? name.trim(), root: outcome.root ?? null });
    }
    if (outcome.code === "PARENT_IN_REPOSITORY" && !target.member) {
      /* The default folder cannot hold a project; the way out is the section. */
      setExistingOpen(true);
    }
    setError(createErrorText(t, outcome, name, target.member));
    return false;
  };
  const shape = inWindow ? "rounded-control text-ui" : "rounded-[9px] text-[12px]";
  const buttonClass = `${shape} border border-border bg-card font-semibold hover:bg-canvas ${FOCUS} disabled:opacity-60 ${height}`;
  const filledClass = `${shape} bg-brand font-semibold text-on-brand hover:opacity-90 ${FOCUS} disabled:opacity-60 ${height} ${inWindow ? "px-3.5" : "flex-1"}`;
  /* The folder control stands in the window as tall and as round as the name field above it. */
  const spacing = inWindow ? "gap-3 [&_[data-directory-trigger]]:min-h-9 [&_[data-directory-trigger]]:rounded-control [&_[data-directory-trigger]]:bg-canvas [&_[data-directory-trigger]]:px-3" : "gap-1.5";
  const draft: CreateDraft = twin ? "taken" : name.trim() ? "name" : "none";
  useEffect(() => {
    onDraftChange?.(draft);
    return () => onDraftChange?.("none");
  }, [draft, onDraftChange]);
  useEffect(() => {
    if (!actionRef) return;
    actionRef.current = () => submit();
    return () => {
      actionRef.current = null;
    };
  });
  /* A taken name puts «Open it» where Create stood, so Cancel keeps its place beside it. */
  const main = twin ? (
    <button type="button" data-create-open-existing="" className={filledClass} onClick={openTwin}>
      {t("rail.openExisting")}
    </button>
  ) : (
    <button type="submit" disabled={busy} className={inWindow ? filledClass : `flex-1 ${buttonClass}`}>
      {busy ? t("rail.creating") : t("rail.create")}
    </button>
  );
  const cancel = cancellable ? (
    <button
      type="button"
      className={inWindow ? `${shape} px-3 text-secondary hover:text-primary ${FOCUS} ${height}` : `${shape} px-2.5 font-semibold text-muted hover:bg-canvas ${FOCUS} ${height}`}
      onClick={onCancel}
    >
      {t("common.cancel")}
    </button>
  ) : null;
  const existing = target.member ? null : (
    <button
      type="button"
      data-create-existing-toggle=""
      aria-expanded={existingOpen}
      disabled={busy}
      className={`self-start rounded-[7px] px-0.5 text-left underline-offset-2 hover:text-primary hover:underline disabled:opacity-60 ${FOCUS} ${
        inWindow ? "text-ui text-secondary" : "text-[11px] font-semibold text-muted"
      } ${isMobile ? "min-h-11" : "py-0.5"}`}
      onClick={toggleExisting}
    >
      {existingOpen ? t("rail.useNewFolder") : t("rail.useExistingFolder")}
    </button>
  );
  return (
    <form
      data-create-project-form=""
      className={`${className} flex flex-col ${spacing}`}
      onSubmit={(event) => {
        event.preventDefault();
        void submit();
      }}
    >
      <input
        className={inputClass}
        placeholder={t("rail.newProjectName")}
        aria-label={t("rail.newProjectName")}
        value={name}
        maxLength={80}
        readOnly={busy}
        autoFocus
        onChange={(event) => {
          setName(event.target.value);
          setNameEdited(Boolean(event.target.value.trim()));
          setTwin(null);
          setError(null);
        }}
      />
      {/* No line promises a folder while a refusal or a taken name says there
          will be none. */}
      {error || twin || existingOpen ? null : <FolderPreview name={name} />}
      <WorkspaceChoice target={target} className={`${inputClass} bg-canvas`} labelClass="px-0.5 text-[11px] font-semibold text-muted" />
      {/* Above the picker, because the popup drops out of the trigger and
          covers everything under it — and two of these refusals open that popup
          in the same commit that sets the message, so underneath it the
          explanation was drawn and immediately hidden (issue #1223). */}
      {error ? (
        <div role="alert" className={`px-0.5 text-[11px] font-semibold ${offerCreateRoot ? "text-warning" : "text-danger"}`}>{error}</div>
      ) : null}
      {existingOpen && !target.member ? (
        <DirectoryPicker
          id="rail-create-root"
          value={root}
          dirs={dirs}
          disabled={busy}
          ariaLabel={t("rail.newProjectRoot")}
          openSignal={openSignal}
          wsl={wsl}
          onQueryChange={onQueryChange}
          onChange={chooseRoot}
        />
      ) : null}
      {/* Under the open section the line sits with the picker and names what
          is empty: no folder chosen still creates the new one. */}
      {existingOpen && !target.member && !(error || twin || root.trim()) ? <FolderPreview name={name} optional /> : null}
      {offerCreateRoot ? (
        <button type="button" disabled={busy} className={`w-full ${buttonClass}`} onClick={() => void submit(true)}>
          {t("rail.createRootAndProject")}
        </button>
      ) : null}
      {inWindow ? <>{existing}<div className="flex justify-end gap-2 pt-1">{cancel}{main}</div></> : <><div className="flex gap-1.5">{main}{cancel}</div>{existing}</>}
    </form>
  );
}
