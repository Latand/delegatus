import type { ImageSource, Item } from "../parse";

/** A picture of a conversation: from the transcript or a file, or one a
    person attached, which Delegatus stored. */
export type Picture = ImageSource | { name: string; path: string };

/* Which record a picture came from, and its place among that record's, so the
   full-screen view opens at it and steps on from there. */
const origins = new WeakMap<object, { owner: Item; at: number }>();
export const pictureOrigin = (picture: Picture) => origins.get(picture);
export function ownPicture<T extends Picture>(picture: T, owner: Item, at = 0): T {
  origins.set(picture, { owner, at });
  return picture;
}
