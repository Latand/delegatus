/* A name in a line that has no room for all of it. Pure: the name, the room and
   a measure in, the shorter name out. */

/** The longest ending a cut name keeps, in characters. */
const LONGEST = 14;
/** What is kept of a name without a place to cut at. */
const BARE = 8;
/** The least of a beginning, in characters, that says anything by itself. */
const TELLING = 3;

/** Where the ending of a cut name may start, the longest ending first: at a
    separator, so that it begins with a whole word. */
export function endingsOf(name: string): number[] {
  const starts: number[] = [];
  for (let at = Math.max(1, name.length - LONGEST); at < name.length - 1; at += 1) if (/[-_./ ]/.test(name[at]!)) starts.push(at);
  return starts.length ? starts : [Math.max(1, name.length - BARE)];
}

/** A folder is known by its last part, which stays whole where it can. */
export function folderEndingsOf(folder: string): number[] {
  const last = folder.lastIndexOf("/");
  return last > 0 ? [last, ...endingsOf(folder).filter((start) => start > last)] : endingsOf(folder);
}

/**
 * `name` cut to `room` px: as much of its beginning as fits, an ellipsis of at
 * most `dots` px and the longest of its `endings` that leaves the beginning
 * `1 - share` of the room. It is one run of text, so the ellipsis touches what
 * stands on both sides of it. Where not even a few letters fit, it is empty: an
 * ellipsis alone names nothing. `width` gives the px from one character to another.
 */
export function shortName(name: string, { room, dots, width, endings, share }: {
  room: number;
  dots: number;
  width: (from: number, to: number) => number;
  endings: readonly number[];
  share: number;
}): string {
  const ending = endings.find((start) => width(start, name.length) <= room * share) ?? name.length;
  const free = room - dots - width(ending, name.length);
  let fits = 0;
  for (let over = ending + 1; over - fits > 1;) {
    const at = Math.floor((fits + over) / 2);
    if (width(0, at) <= free) fits = at; else over = at;
  }
  /* No separator before the ellipsis, and no half of a two-part character. */
  const start = name.slice(0, fits).replace(/[-_./\s\uD800-\uDBFF]+$/, "");
  return ending === name.length && start.length < TELLING ? "" : `${start}…${name.slice(ending)}`;
}
