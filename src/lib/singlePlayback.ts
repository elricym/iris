/**
 * One medium plays at a time: when any `<video>` or `<audio>` in the window
 * starts playing, every other one that is playing pauses. Pausing keeps each
 * player's position (`currentTime` is never touched), so resuming continues
 * where it stopped. `play` does not bubble, so the listener sits in the
 * capture phase of the document and covers every player: the continuous
 * reader, media in Markdown documents and the single-file viewer. Media inside
 * embedded HTML pages live in their own documents and are not affected.
 */

interface MediaLike {
  tagName: string;
  paused: boolean;
  pause: () => void;
}

function isMedia(node: unknown): node is MediaLike {
  const el = node as Partial<MediaLike> | null;
  return Boolean(el && typeof el.pause === "function" && (el.tagName === "VIDEO" || el.tagName === "AUDIO"));
}

/** Pauses every playing medium in `doc` except `current`. */
export function pauseOtherMedia(doc: Pick<Document, "querySelectorAll">, current: unknown): void {
  for (const el of Array.from(doc.querySelectorAll("video, audio"))) {
    if (el !== current && isMedia(el) && !el.paused) el.pause();
  }
}

/** Installs the single-playback rule on a document; returns its removal. */
export function installSingleMediaPlayback(doc: Document): () => void {
  const onPlay = (e: Event) => {
    if (isMedia(e.target)) pauseOtherMedia(doc, e.target);
  };
  doc.addEventListener("play", onPlay, true);
  return () => doc.removeEventListener("play", onPlay, true);
}
