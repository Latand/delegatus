import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** Runs the real PDF worker without its systemd memory scope, for cases that
 * are not about that scope: hosted runners have no systemd user manager.
 * Returns the restore step. */
export function runPdfWorkerUnscoped(): () => void {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "pdf-worker-"));
  fs.writeFileSync(path.join(directory, "systemd-run"), '#!/bin/sh\nwhile [ "${1#--}" != "$1" ]; do shift; done\nexec "$@"\n', { mode: 0o755 });
  const before = process.env.PATH;
  process.env.PATH = `${directory}${path.delimiter}${before ?? ""}`;
  return () => {
    if (before === undefined) delete process.env.PATH; else process.env.PATH = before;
    fs.rmSync(directory, { recursive: true, force: true });
  };
}

/** The smallest structurally valid one-page PDF that the inbound PDF check accepts. */
export function validPdf() {
  const parts = ["%PDF-1.4\n"];
  const offsets = [0];
  for (const object of [
    "1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n",
    "2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n",
    "3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 10 10] >>\nendobj\n",
  ]) { offsets.push(Buffer.byteLength(parts.join(""))); parts.push(object); }
  const xref = Buffer.byteLength(parts.join(""));
  parts.push(`xref\n0 4\n0000000000 65535 f \n${offsets.slice(1).map(offset => `${String(offset).padStart(10, "0")} 00000 n \n`).join("")}trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return Buffer.from(parts.join(""));
}
