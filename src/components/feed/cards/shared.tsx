import { artifactContentUrl } from "@/components/preview/artifactResource";
import { openArtifactPreview } from "@/components/preview/previewBus";
import { useContext } from "react";
import { LocalFilesContext, useFileGrant } from "../fileGrant";
import { resolveLink } from "@/lib/artifact/linkTarget";

export function FileRef({ file, line }: { file: string; line?: number }) {
  const grant = useFileGrant();
  const label = line ? `${file}:${line}` : file;
  const cls = "inline-block min-w-0 max-w-full truncate rounded-md bg-sunken px-1.5 py-0.5 align-bottom font-mono text-[11.5px]";
  /* The feed's one link resolver decides: a transcript deep-links to its
     conversation, any other absolute path opens the file preview at the line.
     Repo-relative paths in a finding have no base here and stay code chips. */
  const target = useContext(LocalFilesContext) ? resolveLink(label) : null;
  if (target?.kind === "viewer") {
    return (
      <a href={target.hash} className={`${cls} text-accent underline decoration-dotted`} title={label}>
        {label}
      </a>
    );
  }
  if (target?.kind === "file") {
    return (
      <a
        href={artifactContentUrl(target.path, { grant })}
        className={`${cls} text-accent underline decoration-dotted`}
        title={label}
        data-file-link
        onClick={(event) => {
          if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
          event.preventDefault();
          openArtifactPreview(label, target, { grant });
        }}
      >
        {label}
      </a>
    );
  }
  return (
    <code className={cls} title={label}>
      {label}
    </code>
  );
}
