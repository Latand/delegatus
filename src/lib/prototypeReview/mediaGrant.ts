import { createHmac, randomBytes } from "node:crypto";
import { tokensMatch } from "@/lib/authToken";
import type { legatusFormTarget } from "./legatusRead";
import { PrototypeError } from "./input";

type Form = ReturnType<typeof legatusFormTarget>;
const keys = globalThis as typeof globalThis & { __delegatusFormMediaKey?: Buffer };
const fields = ["caller", "epoch", "project", "task", "review", "media", "kind", "until", "authority"] as const;

function sign(value: string) {
  return createHmac("sha256", keys.__delegatusFormMediaKey ??= randomBytes(32)).update(value).digest("hex");
}

function signature(query: URLSearchParams) {
  const values = fields.map(field => query.get(field) ?? "");
  return sign(JSON.stringify(values));
}

export function nativeFormMediaUrl(caller: string, form: Form, media: string, kind: "image" | "video") {
  const query = new URLSearchParams({ caller, epoch: String(form.seatEpoch), project: form.project,
    task: form.taskId ?? "", review: form.round.id, media, kind, until: String(Date.now() + 5 * 60_000),
    authority: sign(form.mediaAuthority) });
  query.set("proof", signature(query));
  return `/api/prototype-reviews/media?${query}`;
}

export function verifyNativeFormMedia(query: URLSearchParams) {
  if ([...fields, "proof"].some(key => query.getAll(key).length !== 1)
    || [...query.keys()].some(key => key !== "proof" && !fields.some(field => field === key)))
    throw new PrototypeError("form media access denied", 403);
  const kind = query.get("kind");
  const expiresAt = Number(query.get("until"));
  if ((kind !== "image" && kind !== "video") || !(expiresAt > Date.now()) || !tokensMatch(signature(query), query.get("proof") ?? ""))
    throw new PrototypeError("form media access denied", 403);
  return { caller: query.get("caller")!, epoch: Number(query.get("epoch")), project: query.get("project")!,
    taskId: query.get("task") || null, review: query.get("review")!, media: query.get("media")!, kind, expiresAt,
    matchesAuthority: (form: Form) => tokensMatch(sign(form.mediaAuthority), query.get("authority") ?? "") } as const;
}
