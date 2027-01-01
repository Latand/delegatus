export const FILES_CHANGED_EVENT = "llv:files-changed";

export function requestFilesRefresh(): void {
  if (typeof window !== "undefined") window.dispatchEvent(new Event(FILES_CHANGED_EVENT));
}

export const PROJECT_REMOVED_EVENT = "llv:project-removed";

export function notifyProjectRemoval(projects: string[]): void {
  if (typeof window !== "undefined") window.dispatchEvent(new window.CustomEvent(PROJECT_REMOVED_EVENT, { detail: projects }));
}
