/** The guardian owns the only write end. It acknowledges after opening its
 * ledger, checking its owner and arming the timer. EOF is never acceptance.
 * The bound covers interpreter startup on a busy hosted runner. */
const STARTUP_MS = 20_000;
export async function awaitGuardian(guardian: Bun.Subprocess<"ignore", "pipe", "inherit">, timeoutMs = STARTUP_MS) {
  const reader = guardian.stdout.getReader();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const ready = await Promise.race([
      reader.read().then(({ value, done }) => !done && value?.length === 1 && value[0] === 1),
      guardian.exited.then(() => false),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), Math.min(timeoutMs, STARTUP_MS)); }),
    ]);
    if (!ready || guardian.exitCode !== null || guardian.signalCode !== null) throw new Error();
    guardian.unref();
  } catch {
    guardian.kill("SIGKILL");
    await guardian.exited;
    throw new Error("guardian startup refused");
  } finally {
    clearTimeout(timer);
    reader.releaseLock();
  }
}
