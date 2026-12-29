import { expect, test } from "bun:test";
import { Window } from "happy-dom";
import { installScrollbars } from "../src/lib/scrollbars";

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function setup() {
  const win = new Window({ url: "http://localhost/" });
  const doc = win.document as unknown as Document;
  doc.body.innerHTML = `<div id="page"><pre id="code"></pre></div>`;
  const page = doc.getElementById("page")!;
  // 100×100 with 10px of scroll bar at the right, over 500px of content.
  Object.defineProperties(page, {
    clientWidth: { value: 90 }, clientHeight: { value: 100 }, scrollWidth: { value: 90 }, scrollHeight: { value: 500 },
    getBoundingClientRect: { value: () => ({ left: 0, top: 0, right: 100, bottom: 100 }) },
  });
  const fire = (el: Element, type: string, init = {}) =>
    el.dispatchEvent(new win.MouseEvent(type, { bubbles: type !== "scroll", ...init }) as unknown as Event);
  return { doc, page, code: doc.getElementById("code")!, fire };
}

test("only what scrolls shows its bar, and it fades once at rest", async () => {
  const { doc, page, code, fire } = setup();
  const stop = installScrollbars(doc, 40);
  expect(page.hasAttribute("data-scroll")).toBe(false);
  fire(page, "scroll");
  expect(page.getAttribute("data-scroll")).toBe("on");
  expect(code.hasAttribute("data-scroll")).toBe(false);
  await wait(25);
  fire(page, "scroll"); // still going
  await wait(25);
  expect(page.getAttribute("data-scroll")).toBe("on");
  await wait(40);
  expect(page.getAttribute("data-scroll")).toBe("off");
  stop();
  fire(page, "scroll");
  expect(page.getAttribute("data-scroll")).toBe("off");
});

test("the pointer on the bar's strip shows and holds it; over the content it does not", async () => {
  const { doc, page, fire } = setup();
  const stop = installScrollbars(doc, 20);
  fire(page, "pointermove", { clientX: 50, clientY: 50 });
  expect(page.hasAttribute("data-scroll")).toBe(false);
  fire(page, "pointermove", { clientX: 95, clientY: 50 });
  await wait(50);
  expect(page.getAttribute("data-scroll")).toBe("on");
  fire(page, "pointermove", { clientX: 50, clientY: 50 });
  await wait(50);
  expect(page.getAttribute("data-scroll")).toBe("off");
  stop();
});
