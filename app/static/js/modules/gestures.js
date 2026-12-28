const COMMIT_MS = 120;
const SETTLE_MS = 140;
const FLICK_VELOCITY = 0.55;
const FLICK_MIN_DISTANCE = 24;
const EDGE_RESISTANCE = 0.32;

// html { zoom: var(--ui-scale) } renders style px scaled: rects and touch
// coordinates arrive in VISUAL px, while style.top/translateX are LOCAL px.
// Every rect- or finger-derived value written into a style must divide by
// uiZoom(), or at 80% scale the content trails the finger by a factor of 1.25.
import { uiZoom } from "./ui-utils.js";
import { listView, scrollListToTop } from "./list-scroller.js";

export class AppSwipe {
  constructor(element, options = {}) {
    this.element = element;
    
    this.threshold = options.threshold ?? 70;
    this.startThreshold = options.startThreshold ?? 14;
    this.axisRatio = options.axisRatio ?? 1.2;
    this.verticalLockThreshold = options.verticalLockThreshold ?? 14;
    this.maxStartVertical = options.maxStartVertical ?? Infinity;
    this.moveElement = options.moveElement !== undefined ? options.moveElement : null;

    this.getSideContent = options.getSideContent || null;
    this.onLeft = options.onLeft || null;
    this.onRight = options.onRight || null;

    this.startX = 0;
    this.startY = 0;
    this.baseX = 0;
    this.startTime = 0;
    this.isSwiping = false;
    this.verticalLocked = false;
    this.activeTarget = null;
    this.sideContent = null;
    this.touchId = null;
    this._settling = false;
    this._suspended = false;

    this._bindEvents();
  }

  /** Another gesture took the finger over (a row being dragged): drop ours until resume(). */
  suspend() {
    this._suspended = true;
    if (this.touchId === null) return;
    this.touchId = null;
    this._reset(this.activeTarget || this.element);
    this._cleanupSide();
    this.isSwiping = false;
    this.verticalLocked = false;
    this.activeTarget = null;
  }

  resume() {
    this._suspended = false;
  }

  _bindEvents() {
    // Horizontal moves are ours: iOS otherwise pans the page sideways under the
    // swipe (the off-screen side page widens it) and leaves it shifted.
    this.element.style.touchAction = 'pan-y';
    this.element.addEventListener('touchstart', (e) => this._onTouchStart(e), { passive: true });
    this.element.addEventListener('touchmove', (e) => this._onTouchMove(e), { passive: true });
    this.element.addEventListener('touchend', (e) => this._onTouchEnd(e), { passive: true });
    this.element.addEventListener('touchcancel', (e) => this._onTouchCancel(e), { passive: true });
  }

  _findTouch(list) {
    for (const t of list) if (t.identifier === this.touchId) return t;
    return null;
  }

  _onTouchStart(e) {
    // One finger owns the gesture; extra fingers and touches during the
    // commit/settle animation are ignored (they used to clobber state and
    // orphan side pages, stacking them on top of each other).
    if (this._suspended || this._settling || this.touchId !== null) return;
    // Horizontal drag zones (page scrubber etc.) own their gesture entirely.
    if (e.target.closest?.('input[type="range"]')) return;
    this.touchId = e.changedTouches[0].identifier;

    const targetSelector = this.moveElement;
    const target = (typeof targetSelector === 'string')
      ? this.element.querySelector(targetSelector) || this.element
      : (targetSelector || this.element);
    this.activeTarget = target;

    this.startX = e.touches[0].clientX;
    this.startY = e.touches[0].clientY;
    this.baseX = this.startX;
    this.startTime = Date.now();
    this.isSwiping = false;
    this.verticalLocked = false;
    this.zoom = uiZoom();

    target.style.transition = 'none';
    target.style.willChange = 'transform, opacity';
  }

  _onTouchMove(e) {
    if (this.touchId === null) return;
    const touch = this._findTouch(e.touches);
    if (!touch) return;

    const target = this.activeTarget || this.element;
    const diffX = touch.clientX - this.startX;
    const diffY = touch.clientY - this.startY;
    const absX = Math.abs(diffX);
    const absY = Math.abs(diffY);

    if (!this.isSwiping && !this.verticalLocked && absY > this.verticalLockThreshold && absY > absX * 0.85) {
      this.verticalLocked = true;
      this._reset(target);
      this._cleanupSide();
    }
    if (this.verticalLocked) return;

    if (!this.isSwiping && absX > this.startThreshold && absX > absY * this.axisRatio && absY <= this.maxStartVertical) {
      this.isSwiping = true;
      this.baseX = touch.clientX;
      this.startTime = Date.now();
      this._initSideContent(target, diffX > 0 ? 'prev' : 'next');
    }

    if (this.isSwiping) {
      this._move(target, touch.clientX - this.baseX);
    }
  }

  _onTouchEnd(e) {
    if (this.touchId === null) return;
    const touch = this._findTouch(e.changedTouches);
    if (!touch) return;
    this.touchId = null;

    const target = this.activeTarget || this.element;
    if (!this.isSwiping) {
      this._reset(target);
      this._cleanupSide();
      this.activeTarget = null;
      this.verticalLocked = false;
      return;
    }

    const dx = touch.clientX - this.baseX;
    const absX = Math.abs(dx);
    const duration = Math.max(1, Date.now() - this.startTime);
    const velocity = absX / duration;
    const success = !!this.sideContent && (absX > this.threshold || (absX > FLICK_MIN_DISTANCE && velocity > FLICK_VELOCITY));

    this._settling = true;
    const z = this.zoom || 1;
    if (success) {
      const direction = dx > 0 ? 1 : -1;
      target.style.transition = `transform ${COMMIT_MS}ms ease-out, opacity ${COMMIT_MS}ms ease-out`;
      target.style.transform = `translateX(${(direction * window.innerWidth) / z}px)`;
      target.style.opacity = '0';

      this.sideContent.style.transition = `transform ${COMMIT_MS}ms ease-out, opacity ${COMMIT_MS}ms ease-out`;
      this.sideContent.style.transform = 'translateX(0)';
      this.sideContent.style.opacity = '1';

      setTimeout(() => {
        if (this.sideContent && target && this.sideContent !== target) {
          target.replaceChildren(...this.sideContent.childNodes);
        }
        this._reset(target);
        this._cleanupSide();
        this._settling = false;
        if (direction > 0) this.onRight?.(true); else this.onLeft?.(true);
      }, COMMIT_MS);
    } else {
      // No overshoot: the 1.28 spring shot the rows past their place and the
      // right-edge buttons visibly "arrived" after the list settled.
      const ease = 'cubic-bezier(0.22, 1, 0.36, 1)';
      target.style.transition = `transform ${SETTLE_MS}ms ${ease}, opacity ${SETTLE_MS}ms ${ease}`;
      target.style.transform = 'translateX(0)';
      target.style.opacity = '1';

      if (this.sideContent) {
        const offset = dx > 0 ? -window.innerWidth : window.innerWidth;
        this.sideContent.style.transition = `transform ${SETTLE_MS}ms ${ease}, opacity ${SETTLE_MS}ms ${ease}`;
        this.sideContent.style.transform = `translateX(${offset / z}px)`;
        this.sideContent.style.opacity = '0';
      }

      setTimeout(() => {
        this._reset(target);
        this._cleanupSide();
        this._settling = false;
      }, SETTLE_MS);
    }

    this.isSwiping = false;
    this.verticalLocked = false;
    this.activeTarget = null;
  }

  _onTouchCancel(e) {
    if (this.touchId === null || !this._findTouch(e.changedTouches)) return;
    this.touchId = null;
    this._reset(this.activeTarget || this.element);
    this._cleanupSide();
    this.isSwiping = false;
    this.verticalLocked = false;
    this.activeTarget = null;
  }

  _move(target, dx) {
    const z = this.zoom || 1;
    const hasSide = !!this.sideContent;
    const eff = hasSide ? dx : dx * EDGE_RESISTANCE;
    target.style.transform = `translateX(${eff / z}px)`;
    target.style.opacity = 1 - (Math.abs(eff) / window.innerWidth) * 0.4;
    if (hasSide) {
      const offset = dx > 0 ? -window.innerWidth : window.innerWidth;
      this.sideContent.style.transform = `translateX(${(offset + dx) / z}px)`;
      this.sideContent.style.opacity = 0.4 + (Math.abs(dx) / window.innerWidth) * 0.6;
    }
  }

  _reset(el) {
    if (!el) return;
    el.style.transition = '';
    el.style.transform = '';
    el.style.opacity = '';
    el.style.willChange = '';
  }

  _cleanupSide() {
    if (this.sideContent) {
      this.sideContent.remove();
      this.sideContent = null;
    }
  }

  _initSideContent(target, direction) {
    this._cleanupSide();
    if (!this.getSideContent) return;
    const sideNode = this.getSideContent(direction);
    if (!sideNode) return;

    const parent = target.parentNode;
    const parentRect = parent.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();

    // Scrolled past the list start, the incoming page must present its FIRST
    // rows at the visible top (under the sticky topbar) — container-aligned it
    // showed the middle of the page, which read as lists sitting on top of
    // each other, then "snapping" when the commit reset the scroll.
    const visTop = Math.max(targetRect.top, listView(target).top);
    const z = this.zoom || 1;

    sideNode.style.position = 'absolute';
    sideNode.style.top = `${(visTop - parentRect.top) / z - parent.clientTop}px`;
    sideNode.style.left = `${(targetRect.left - parentRect.left) / z - parent.clientLeft}px`;
    sideNode.style.width = `${targetRect.width / z}px`;
    sideNode.style.height = 'auto';
    sideNode.style.pointerEvents = 'none';
    sideNode.style.opacity = '0';
    sideNode.style.zIndex = '1';

    const offset = direction === 'prev' ? -window.innerWidth : window.innerWidth;
    sideNode.style.transform = `translateX(${offset / z}px)`;

    parent.style.position = 'relative';
    parent.insertBefore(sideNode, target.nextSibling);

    this.sideContent = sideNode;
  }

  static attachPaged(element, {
    moveElement = null,
    getPage,
    getTotalPages,
    buildPage,
    goToPage,
    resetScroll = true,
    ...swipeOpts
  }) {
    const step = (delta) => {
      const page = getPage();
      const next = page + delta;
      if (next < 1 || next > getTotalPages()) return;
      // The swiped-in DOM is already on screen; the full re-render behind it
      // costs tens of ms, so let the last animation frame paint first.
      requestAnimationFrame(() => {
        goToPage(next, { isSwipe: true });
        if (resetScroll && listView(element).boxed) {
          scrollListToTop(element);
        } else if (resetScroll) {
          // Land where the swipe previewed the page — first rows right under
          // the topbar; a plain top:0 dropped everything by the header height.
          const anchor = (moveElement && element.querySelector(moveElement)) || element;
          const sticky = document.querySelector('.topbar')?.getBoundingClientRect().height ?? 0;
          const anchorTop = anchor.getBoundingClientRect().top + window.scrollY - sticky;
          window.scrollTo({ top: window.scrollY > anchorTop ? Math.max(0, anchorTop) : 0 });
        }
      });
    };

    return new AppSwipe(element, {
      ...swipeOpts,
      moveElement,
      getSideContent: (direction) => {
        const page = getPage() + (direction === 'next' ? 1 : -1);
        if (page < 1 || page > getTotalPages()) return null;
        return buildPage(page);
      },
      onLeft: () => step(1),
      onRight: () => step(-1),
    });
  }
}

export function attachSwipe(element, opts) {
  return new AppSwipe(element, opts);
}

export function attachPagedSwipe(element, opts) {
  return AppSwipe.attachPaged(element, opts);
}

