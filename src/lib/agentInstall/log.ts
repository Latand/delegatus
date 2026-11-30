import fs from "node:fs";

/**
 * The install job's log: the installer's own output, written by the installer
 * through the descriptor the job hands it, and the few lines the job adds
 * about what it did before and after. A row's Details shows its last lines.
 */

export const LOG_TAIL_LINES = 12;
const LOG_TAIL_BYTES = 8 * 1024;
const LOG_LINE_LENGTH = 200;

/* Colour and cursor sequences, and the other control bytes a terminal program writes. */
const ANSI = /\u001b\[[0-9;?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)|\u001b[@-Z\\-_]/g;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g;

/** Output as a row shows it: no terminal sequences, and the home folder as `~`, so a line carries no user name. */
export function cleanInstallerOutput(text: string, home: string): string {
  const plain = text.replace(ANSI, "").replace(/\r\n/g, "\n").replace(/[^\n]*\r(?!\n)/g, "").replace(CONTROL, "");
  return home.length > 1 ? plain.split(home).join("~") : plain;
}

/** The last lines of a log file, read from a bounded tail of it. A missing file has none. */
export function readLogTail(file: string, home: string, lines = LOG_TAIL_LINES): string[] {
  let descriptor: number;
  try { descriptor = fs.openSync(file, "r"); } catch { return []; }
  try {
    const size = fs.fstatSync(descriptor).size;
    const length = Math.min(size, LOG_TAIL_BYTES);
    const buffer = Buffer.alloc(length);
    fs.readSync(descriptor, buffer, 0, length, size - length);
    const text = cleanInstallerOutput(buffer.toString("utf8"), home);
    /* A tail that starts mid-file starts mid-line: that first piece is dropped. */
    const all = text.split("\n");
    const whole = size > length ? all.slice(1) : all;
    return whole.map((line) => line.trimEnd()).filter((line) => line.trim()).slice(-lines).map((line) => line.length > LOG_LINE_LENGTH ? `${line.slice(0, LOG_LINE_LENGTH - 1)}…` : line);
  } catch {
    return [];
  } finally {
    fs.closeSync(descriptor);
  }
}

/** One line of the job's own, beside the installer's. */
export function appendLogLine(file: string, line: string): void {
  try { fs.appendFileSync(file, `delegatus: ${line}\n`, { mode: 0o600 }); } catch { /* The log is evidence, never a reason to fail an install. */ }
}
