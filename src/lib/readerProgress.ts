// A jump needs the final height of the target and any earlier articles in
// a continuous stream. Watch only the busy flag, never Shiki or note markup.
export function afterReaderLayout(root: HTMLElement, run: () => void, through = Infinity) {
  const pending = Array.from(root.querySelectorAll<HTMLElement>('article.markdown-prose[aria-busy="true"]'))
    .filter((article) => !article.closest(".md-html-chunk") &&
      Number(article.closest<HTMLElement>("section.cr-doc")?.dataset.docIndex ?? 0) <= through);
  if (!pending.length) {
    run();
    return;
  }
  const observer = new MutationObserver(() => {
    if (pending.some((el) => root.contains(el) && el.getAttribute("aria-busy") === "true")) return;
    observer.disconnect();
    run();
  });
  for (const el of pending) observer.observe(el, { attributeFilter: ["aria-busy"] });
  return () => observer.disconnect();
}
