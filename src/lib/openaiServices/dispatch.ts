import { JevError, jevFailureCostUsd } from "@/lib/asks/jev";
import { classifierPolicy, type ClassifierFeature, type ClassifierProvider } from "./policy";

export type ClassifierTarget = { provider: ClassifierProvider; apiKey: string };
export type ResolveClassifier = (excluded?: readonly ClassifierProvider[]) => ClassifierTarget | null;
export function classifierTarget(feature: ClassifierFeature, excluded?: readonly ClassifierProvider[]): ClassifierTarget | null {
  const result = classifierPolicy(feature, excluded);
  if (!result.available) return null;
  const { effective: provider, apiKey } = result;
  return { provider, apiKey: apiKey ?? "" };
}

type Ports<T> = {
  resolve: ResolveClassifier;
  deadline: number;
  signal: AbortSignal;
  enabled(): boolean;
  ceiling(provider: ClassifierProvider): number;
  reserve(ceiling: number): boolean;
  settle(cost: number, ceiling: number, dispatched: boolean): void;
  send(target: ClassifierTarget, authorize: () => boolean): Promise<T>;
  cost(result: T): number;
};
export class ClassifierUnavailable extends Error {
  constructor(readonly reason: "noKey" | "capped" | "cancelled") { super(reason); }
}

/** Each attempt reserves independently. An ambiguous delivery never starts a second request. */
export async function dispatchClassifier<T>(ports: Ports<T>): Promise<{ provider: ClassifierProvider; value: T }> {
  const excluded: ClassifierProvider[] = [];
  let sends = 0;
  let failure: unknown = new ClassifierUnavailable("noKey");
  const check = () => {
    if (ports.signal.aborted || performance.now() >= ports.deadline) throw new JevError("timeout", "classification deadline expired");
    if (!ports.enabled()) throw new ClassifierUnavailable("cancelled");
  };
  while (sends < 2) {
    check();
    const target = ports.resolve(excluded);
    if (!target || excluded.includes(target.provider)) break;
    const ceiling = target.provider === "chatgpt-plan" ? 0 : ports.ceiling(target.provider);
    check();
    if (!ports.reserve(ceiling)) {
      failure = new ClassifierUnavailable("capped");
      excluded.push(target.provider);
      continue;
    }
    const authorize = () => {
      const current = ports.resolve(excluded);
      return current?.provider === target.provider && current.apiKey === target.apiKey && ports.enabled()
        && !ports.signal.aborted && performance.now() < ports.deadline;
    };
    if (!authorize()) {
      ports.settle(0, ceiling, false);
      failure = new ClassifierUnavailable("noKey");
      excluded.push(target.provider);
      continue;
    }
    let value: T;
    try {
      sends++;
      value = await ports.send(target, authorize);
    } catch (error) {
      ports.settle(jevFailureCostUsd(error, ceiling), ceiling, true);
      if (!(error instanceof JevError) || (error.code !== "http" && error.code !== "shape")) throw error;
      failure = error;
      excluded.push(target.provider);
      continue;
    }
    ports.settle(ports.cost(value), ceiling, true);
    if (ports.signal.aborted || performance.now() >= ports.deadline) throw new JevError("timeout", "classification deadline expired");
    return { provider: target.provider, value };
  }
  throw failure;
}
