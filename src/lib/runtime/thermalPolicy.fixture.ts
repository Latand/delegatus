import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/** A synthetic `/sys`, `/proc` and `/etc` for the thermal policy readers. */
export interface ThermalFixture {
  machineId?: string | null;
  hostname?: string;
  /** hwmon devices: driver name and `tempN` sensors. */
  hwmon?: { name: string; sensors: { n: number; label?: string; inputC?: number; critC?: number }[] }[];
  /** Thermal zones with their trip points. */
  zones?: { type: string; trips: { type: string; tempC: number }[] }[];
  /** Package throttle counts per CPU, with the package each CPU belongs to. */
  cpus?: { packageId: number; throttleCount: number }[];
  load1?: number;
}

const milli = (celsius: number) => String(Math.round(celsius * 1000));

/** Atomic, so a reader polling the tree never sees a half-written value. */
function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, `${text}\n`);
  fs.renameSync(`${file}.tmp`, file);
}

/** Build the tree under a fresh directory below `parent` and return its root. */
export function thermalFixture(fixture: ThermalFixture, parent = os.tmpdir()): string {
  const root = fs.mkdtempSync(path.join(parent, "thermal-"));
  updateThermalFixture(root, fixture);
  return root;
}

/** Rewrite the readings of an existing tree (temperatures, counters, load). */
export function updateThermalFixture(root: string, fixture: ThermalFixture): void {
  if (fixture.machineId !== undefined && fixture.machineId !== null) write(path.join(root, "etc", "machine-id"), fixture.machineId);
  write(path.join(root, "etc", "hostname"), fixture.hostname ?? "fixture-host");
  (fixture.hwmon ?? []).forEach((device, index) => {
    const dir = path.join(root, "sys", "class", "hwmon", `hwmon${index}`);
    write(path.join(dir, "name"), device.name);
    for (const sensor of device.sensors) {
      if (sensor.label !== undefined) write(path.join(dir, `temp${sensor.n}_label`), sensor.label);
      if (sensor.inputC !== undefined) write(path.join(dir, `temp${sensor.n}_input`), milli(sensor.inputC));
      if (sensor.critC !== undefined) write(path.join(dir, `temp${sensor.n}_crit`), milli(sensor.critC));
    }
  });
  (fixture.zones ?? []).forEach((zone, index) => {
    const dir = path.join(root, "sys", "class", "thermal", `thermal_zone${index}`);
    write(path.join(dir, "type"), zone.type);
    zone.trips.forEach((trip, tripIndex) => {
      write(path.join(dir, `trip_point_${tripIndex}_type`), trip.type);
      write(path.join(dir, `trip_point_${tripIndex}_temp`), milli(trip.tempC));
    });
  });
  (fixture.cpus ?? []).forEach((cpu, index) => {
    const dir = path.join(root, "sys", "devices", "system", "cpu", `cpu${index}`);
    write(path.join(dir, "thermal_throttle", "package_throttle_count"), String(cpu.throttleCount));
    write(path.join(dir, "topology", "physical_package_id"), String(cpu.packageId));
  });
  if (fixture.load1 !== undefined) write(path.join(root, "proc", "loadavg"), `${fixture.load1} 1.00 1.00 2/300 4242`);
}

/** An Intel desktop: one package sensor plus per-core sensors with the same crit. */
export function intelMachine(options: { critC: number; packageC: number; coreC?: number; throttleCount?: number; load1?: number; machineId?: string }): ThermalFixture {
  return {
    machineId: options.machineId ?? "0123456789abcdef0123456789abcdef",
    hwmon: [
      { name: "nvme", sensors: [{ n: 1, label: "Composite", inputC: 120, critC: 30 }] },
      { name: "coretemp", sensors: [
        { n: 1, label: "Package id 0", inputC: options.packageC, critC: options.critC },
        { n: 2, label: "Core 0", inputC: options.coreC ?? options.packageC + 5, critC: options.critC },
      ] },
    ],
    zones: [{ type: "x86_pkg_temp", trips: [{ type: "passive", tempC: 0 }] }],
    cpus: [0, 0, 0, 0].map((packageId) => ({ packageId, throttleCount: options.throttleCount ?? 1000 })),
    load1: options.load1 ?? 1.5,
  };
}
