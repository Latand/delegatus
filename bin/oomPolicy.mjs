import { serviceUnitFromComponent } from "./launcher-service-proof.mjs";
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";

export function viewerServiceUnit(cgroup) {
  const line = cgroup.split("\n").find((entry) => entry.startsWith("0::"));
  if (!line || !/\/user@\d+\.service\//.test(line)) return null;
  const unit = line.slice(3).split("/").pop();
  return serviceUnitFromComponent(unit);
}
export function oomPolicyNotice(unit, policy, lang = "en") {
  if (!unit || !["stop", "kill"].includes(policy.trim())) return null;
  const intro = lang === "uk"
    ? `Delegatus: ${unit} зупинить усіх агентів після одного OOM kill. Додайте drop-in, потім виконайте daemon-reload. Перезапуск сервісу теж зупиняє всіх агентів, тож зробіть його, коли вони завершать роботу:`
    : `Delegatus: ${unit} stops every agent after one OOM kill. Add this drop-in, then daemon-reload. Restarting the service also stops every agent, so do it when they finish:`;
  return `${intro}\n# $HOME/.config/systemd/user/${unit}.d/oom.conf\n[Service]\nOOMPolicy=continue\nOOMScoreAdjust=100\n\nsystemctl --user daemon-reload\nsystemctl --user restart '${unit}'`;
}
export function detectOomPolicyNotice(lang, ports = {}) {
  if ((ports.platform ?? process.platform) !== "linux") return null;
  try {
    const unit = viewerServiceUnit((ports.readCgroup ?? (() => readFileSync("/proc/self/cgroup", "utf8")))());
    if (!unit) return null;
    const policy = (ports.policy ?? ((name) => execFileSync("systemctl", ["--user", "show", "-p", "OOMPolicy", "--value", name], { encoding: "utf8", timeout: 2000, stdio: ["ignore", "pipe", "pipe"] })))(unit);
    return oomPolicyNotice(unit, policy, lang);
  } catch { return null; }
}
