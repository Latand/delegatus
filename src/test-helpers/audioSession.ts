/** Record even a momentary return to ambient between overlapping owners. */
export function fakeAudioSession() {
  const previous = Object.getOwnPropertyDescriptor(navigator, "audioSession");
  const changes = ["auto"];
  const session = {
    get type() { return changes.at(-1)!; },
    set type(type: string) { changes.push(type); },
  };
  Object.defineProperty(navigator, "audioSession", { configurable: true, value: session });
  return { session, changes, restore() {
    if (previous) Object.defineProperty(navigator, "audioSession", previous);
    else Reflect.deleteProperty(navigator, "audioSession");
  } };
}
