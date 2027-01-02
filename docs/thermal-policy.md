# Thermal policy

Heavy checks stop when the CPU runs hot. The thresholds belong to the machine,
so they come from its own hardware and each machine can override them. The
policy is resolved in `src/lib/runtime/thermalPolicy.ts`, and every reader
asks that module:

- release helpers and watchdogs run `bun scripts/thermal-policy.ts`;
- seats and Legatus read the `thermal` section of the `resources` MCP answer.

## Default: derived from the critical temperature

The critical temperature is the lowest `temp*_crit` of a CPU package sensor
(`coretemp` `Package id N`, or `k10temp`/`zenpower` `Tctl`/`Tdie`). Without
one, the critical trip point of a CPU thermal zone (`x86_pkg_temp`,
`cpu-thermal`) is used, and without that an assumed 100 °C (`critSource`
says which).

| Stop | Rule | At crit 100 °C |
| --- | --- | --- |
| `sampleStopC` | one package reading at or above `crit − 1` | 99 °C |
| `rollingStopC` | average over `windowSeconds` above `crit − 8` | 92 °C |
| `windowSeconds` | the rolling window | 90 s |
| `throttleDeltaStop` | package throttle events growing by more than this within the window | 50 |
| `load1Stop` | one-minute load average at or above this | 20 |

The rolling stop applies once the samples cover the whole window. A throttle
counter that goes backwards was reset, and the window restarts from it. A
sensor that answers nothing never stops anything.

## Override per machine

Put `thermal-policy.json` in the state directory of the account's own home
(`~/.config/delegatus/state/`, or `~/.config/agent-log-viewer/state/` on an
older install). Helpers find it from the passwd home, so an agent with a
sandboxed `HOME` or state directory reads the same file as the Viewer.
`LLV_THERMAL_POLICY_FILE` names another file.

```json
{
  "version": 1,
  "default": { "load1Stop": 20 },
  "machines": {
    "<machine id or hostname>": { "critC": 95, "throttleDeltaStop": 80 }
  }
}
```

`default` applies on every machine that reads the file, and the section whose
key is this machine's `/etc/machine-id` (or, failing that, its hostname)
applies over it. Each field is optional: `critC` replaces the measured
critical temperature and the offsets derive from it; any threshold named
overrides its derived value. The file is read on every call, so an edit
applies at the next read. A file that does not parse or names an unknown or
out-of-range field is ignored as a whole: the derived policy applies and
`override.status` is `invalid` with the reason.

`bun scripts/thermal-policy.ts show` prints the machine id, the effective
values, their `source` (`derived` or `override`) and the override's status.

## Stops and receipts

`bun scripts/thermal-policy.ts check [--seconds N] [--interval-ms M] [--receipt FILE]`
samples once, or every M ms (default 1000) for N seconds. It exits 0 when
nothing tripped. On the first stop it prints the receipt and exits 3:

```json
{ "kind": "thermal-stop", "version": 1, "at": "…", "rule": "sample", "reason": "package 99 °C reached the 99 °C sample stop",
  "policy": { "critC": 100, "sampleStopC": 99, "…": "the whole policy in force" },
  "reading": { "packageC": 99, "rollingAverageC": 93.4, "windowCoveredSeconds": 90, "throttleDelta": 3, "load1": 6.1, "…": "…" } }
```

The policy decides and records stops. Pausing and resuming heavy work in
response belongs to the cooling regulator, which reads the same policy.
