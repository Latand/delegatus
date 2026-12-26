/** Where a picture a person attached is read from: Delegatus keeps it, and the
    transcript carries only its path. A workspace member reads it for the task
    that shows it. */
export const inboxImageSrc = (name: string, taskId: string | null = null) =>
  `/api/inbox?name=${encodeURIComponent(name)}${taskId ? `&taskId=${encodeURIComponent(taskId)}` : ""}`;
