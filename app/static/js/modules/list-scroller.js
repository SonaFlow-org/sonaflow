/**
 * What a list scrolls in: the page, or the box marked data-scroller around it
 * (the queue panel). Rects are visual px, scroll offsets layout px: see uiZoom().
 */
import { uiZoom } from "./ui-utils.js";

const boxOf = (el) => el?.closest?.("[data-scroller]") || null;

/** The visible part of the list, in client coordinates. */
export function listView(el) {
  const box = boxOf(el);
  if (box) {
    const { top, bottom, left, right } = box.getBoundingClientRect();
    return { top, bottom, left, right, boxed: true };
  }
  const top = document.querySelector(".topbar")?.getBoundingClientRect().bottom ?? 0;
  const bar = document.getElementById("playerBar")?.getBoundingClientRect();
  const bottom = bar && bar.height && bar.top > window.innerHeight / 2 ? bar.top : window.innerHeight;
  return { top, bottom, left: 0, right: window.innerWidth, boxed: false };
}

/** Returns false at the end of the way. */
export function scrollListBy(el, dy) {
  const box = boxOf(el);
  const at = () => (box ? box.scrollTop : window.scrollY);
  const before = at();
  (box || window).scrollBy({ top: box ? dy / uiZoom() : dy, behavior: "instant" });
  return at() !== before;
}

export function scrollListToTop(el, behavior = "auto") {
  (boxOf(el) || window).scrollTo({ top: 0, behavior });
}
