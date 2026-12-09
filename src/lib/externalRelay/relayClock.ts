import { isTimeZone, operatorTimeZone } from "@/lib/operator/settings";
import { voiceClock, type VoiceClock } from "@/lib/voiceCompanion/voiceClock";

/*
 * The clock every relay turn reads. Message times arrive from the service as timestamps with their own offset (`sent_at`,
 * usually UTC with suffix Z); a model that reads one as the owner's wall clock is off by the difference whenever it names
 * a time. Each turn therefore carries the owner's IANA zone and the current local time, and each conversation row
 * carries its own time in that zone beside the unchanged source field. A near-limit owner prompt that cannot afford the
 * row times without losing history moves to the context file, or for a receiver that cannot read one, shows less clock.
 *
 * The zone is the installation's operator setting (the one the board and the voice companion already read), else the
 * zone this host resolves, else plain UTC said as unknown. Offsets come from the zone's rules at each instant, so a row
 * sent before a daylight-saving change keeps the offset it had.
 */

export type RelayClock = { clock: VoiceClock; now: number };

const hostTimeZone = () => new Intl.DateTimeFormat().resolvedOptions().timeZone;
export function relayTimeZone(setting: () => string | null = operatorTimeZone, host: () => string | undefined = hostTimeZone): string | null {
  const configured = setting();
  if (isTimeZone(configured)) return configured;
  const resolved = host();
  return isTimeZone(resolved) ? resolved : null;
}

export function relayClock(now = Date.now(), zone: string | null = relayTimeZone()): RelayClock {
  return { clock: zone ? voiceClock(zone) : voiceClock("UTC", false), now };
}

/** The same instant in the owner's zone with its offset, or undefined when the value is no time. The input's fraction
 * of a second is kept digit for digit (the wire allows microseconds); zone offsets are whole minutes, so only the
 * whole-second part moves. */
export function relayLocalTime(value: unknown, { clock }: RelayClock): string | undefined {
  if (typeof value !== "string") return undefined;
  const at = Date.parse(value);
  if (!Number.isFinite(at)) return undefined;
  const fraction = /T\d{2}:\d{2}:\d{2}(\.\d+)/u.exec(value)?.[1] ?? "";
  const local = clock.iso(Math.floor(at / 1000) * 1000);
  const seconds = local.indexOf("T") + 9; // after hh:mm:ss
  return local.slice(0, seconds) + fraction + local.slice(seconds);
}

const weekday = new Map<string, Intl.DateTimeFormat>();
function weekdayOf(zone: string, at: number): string {
  let format = weekday.get(zone);
  if (!format) weekday.set(zone, format = new Intl.DateTimeFormat("en-US", { timeZone: zone, weekday: "long" }));
  return format.format(at);
}

/** The section and the one rule every relay prompt carries. It stays outside each static digest: now moves every turn. */
export function relayClockSection({ clock, now }: RelayClock): string {
  const at = Math.floor(now / 1000) * 1000;
  const body = { time_zone: clock.known ? clock.timeZone : null, utc_offset: clock.offset(at), now_local: clock.iso(at),
    weekday: weekdayOf(clock.timeZone, at), now_utc: new Date(at).toISOString() };
  const zone = clock.known ? `the owner's time zone, ${clock.timeZone}` : "UTC, because the owner's time zone is unknown; say so when you name a time";
  return `<owner_clock>\n${JSON.stringify(body)}\n</owner_clock>\n[Times for people are stated and computed in ${zone}. sent_at in <conversation> is the source timestamp with its own offset (Z means UTC), never the owner's local time; sent_at_local, where a row has it, is the same moment in that zone. State any time you tell people in that zone.]`;
}
