/**
 * Machine labels on linked installs (docs/design/linked-installs.md M.15). A
 * peer's label is the name it reports for itself, and no two machines known
 * here, this one included, share a label ignoring letter case and spaces.
 * `labelHolder` is the one place that rule is judged: linking, proposing,
 * confirming and renaming refuse on it, and a sync settles around it.
 */
import { machineName, peerLabel } from "./handoff";
import { readSelf } from "./self";
import { readGrants, readPeers, type LabelClash } from "./state";

/** How two labels are compared: without letter case or compatibility forms. */
export const labelKey = (label: string) => peerLabel(label).normalize("NFKC").toUpperCase().toLowerCase();

/** A label beside the first 8 characters of its installation id. */
export function withInstall(label: string, install: string): string {
  const suffix = ` (${install.slice(0, 8)})`;
  return label.endsWith(suffix) ? label : `${label}${suffix}`;
}

/** Names the machine other than `install` that already has `label`, as
    "label (short id)", or null while the label is free. A revoked link holds
    no name, so a reinstalled machine can link again under its own. */
export function labelHolder(label: string, install: string | null): string | null {
  const wanted = labelKey(label);
  if (!wanted) return null;
  const self = readSelf();
  const machines = [...(self ? [{ install: self.installId, label: self.label }] : []), ...readPeers().peers.filter((peer) => peer.state !== "revoked"), ...readGrants().grants]
    .map((machine) => ({ install: machine.install, label: machineName(machine.label, machine.install) }));
  const holder = machines.find((machine) => machine.install !== install && labelKey(machine.label) === wanted);
  return holder ? withInstall(holder.label, holder.install) : null;
}

/** The label a sync leaves on a link: the peer's own name; while another
    machine here has that name, the label this same clash already left, or the
    name with the short installation id. A label from before the clash is let
    go, since another machine may now call itself that. Without `reported` (a
    name crosses only when it is new, and never from an older peer) the name
    last refused here still counts. Null means nothing changes. */
export function settleLabel(row: { install: string; label: string; labelClash?: LabelClash }, reported: unknown): { label: string; labelClash?: LabelClash } | null {
  const own = typeof reported === "string" && reported.length <= 400 ? machineName(reported, row.install) : "";
  const name = own || row.labelClash?.reported || machineName(row.label, row.install);
  const holder = labelHolder(name, row.install);
  if (!holder) {
    const label = name || row.install.slice(0, 8);
    return label === row.label && !row.labelClash ? null : { label };
  }
  const suffixed = withInstall(name.slice(0, 89), row.install);
  const label = row.labelClash?.reported === name && !labelHolder(row.label, row.install) ? row.label
    : labelHolder(suffixed, row.install) ? row.install : suffixed;
  return label === row.label && row.labelClash?.reported === name && row.labelClash.holder === holder ? null
    : { label, labelClash: { reported: name, holder } };
}

/** The English sentence for a refused label, for an agent; null for any other code. */
export function labelRefusalText(code: string | undefined, detail: string | undefined, ownLabel?: string): string | null {
  if (code === "label-taken") return `The other machine's name is already used here by ${detail ?? "another machine"}. Propose the link again with a different name for it.`;
  if (code === "own-label-taken") return `This machine's name${ownLabel ? `, ${ownLabel},` : ""} is already used by ${detail ?? "the other machine"} or a machine linked to it. Give this machine a different name in Linked installs, then propose the link again.`;
  return null;
}
