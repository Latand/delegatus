import { secretTargetParts } from "@/lib/secretRequests/view";

/** What a request writes to on one line: a long variable name gives way first, with an ellipsis,
    and «→ file» stays whole after it, so a narrow row still says where the secret goes. Alone,
    a long filename shrinks and ends in an ellipsis before the time beside it. */
export function SecretTarget({ target, className, ...data }: { target: string; className: string } & Record<`data-${string}`, string>) {
  const { key, filename } = secretTargetParts(target);
  return (
    <span {...data} className={`flex min-w-0 overflow-hidden whitespace-nowrap ${className}`} title={target}>
      {key ? <span className="min-w-[2ch] truncate">{key}</span> : null}
      {key ? <span className="max-w-[70%] shrink-0 truncate">{`\u00a0→\u00a0${filename}`}</span>
        : <span className="min-w-0 truncate">{filename}</span>}
    </span>
  );
}
