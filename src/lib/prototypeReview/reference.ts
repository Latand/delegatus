export const ABBREVIATED_PROTOTYPE_ID = /^pr_[a-f0-9]{1,31}$/i;
export const FULL_TELEGRAM_PROTOTYPE_REFERENCE = /#proto-pr_[a-f0-9]{32}\b/gi;
export const LEGACY_TELEGRAM_PROTOTYPE_REFERENCE = /#proto-[a-f0-9]{8}\b/gi;

export function unescapeTelegramPrototypeReply(text: string): string {
  return text.normalize("NFC").replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\]^_`{|}~])/g, "$1");
}

export function hasTelegramPrototypeReference(text: string): boolean {
  return !!(text.match(FULL_TELEGRAM_PROTOTYPE_REFERENCE) || text.match(LEGACY_TELEGRAM_PROTOTYPE_REFERENCE));
}
