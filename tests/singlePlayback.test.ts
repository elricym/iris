import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { installSingleMediaPlayback } from "../src/lib/singlePlayback";

type Media = HTMLMediaElement;

function setup() {
  const win = new Window({ url: "http://localhost/" });
  const doc = win.document as unknown as Document;
  // As in the app: a player in the continuous stream, one nested inside a
  // Markdown section, and an audio player.
  doc.body.innerHTML = `
    <section class="cr-doc"><video id="a" src="a.mp4"></video></section>
    <section class="cr-doc"><article class="markdown-prose"><div class="media-embed"><video id="b" src="b.mov"></video></div></article></section>
    <audio id="c" src="c.mp3"></audio>`;
  const get = (id: string) => doc.getElementById(id) as unknown as Media;
  return { win, doc, a: get("a"), b: get("b"), c: get("c") };
}

test("starting a second player pauses the first without resetting its position", async () => {
  const { win, doc, a, b, c } = setup();
  const uninstall = installSingleMediaPlayback(doc);

  a.currentTime = 42;
  await a.play();
  expect(a.paused).toBe(false);

  await b.play();
  expect(b.paused).toBe(false);
  expect(a.paused).toBe(true);
  expect(a.currentTime).toBe(42); // keeps its place

  // Audio and video share the rule.
  b.currentTime = 7;
  await c.play();
  expect(c.paused).toBe(false);
  expect(b.paused).toBe(true);
  expect(b.currentTime).toBe(7);

  // Resuming the first continues from where it was and pauses the audio.
  await a.play();
  expect(a.currentTime).toBe(42);
  expect(c.paused).toBe(true);
  expect([a, b, c].filter((m) => !m.paused)).toEqual([a]);

  uninstall();
  await win.happyDOM.close();
});

test("players added later are covered, and uninstalling stops the rule", async () => {
  const { win, doc, a } = setup();
  const uninstall = installSingleMediaPlayback(doc);
  const late = doc.createElement("audio") as unknown as Media;
  doc.body.appendChild(late as unknown as Node);

  await a.play();
  await late.play();
  expect(a.paused).toBe(true);

  uninstall();
  await a.play();
  expect(late.paused).toBe(false); // no longer coordinated
  await win.happyDOM.close();
});
