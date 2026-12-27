// How long a row the list just moved ignores presses. A click that was already
// on its way when the row slid under the pointer lands within this window.
const MOVED_ROW_PRESS_DELAY_MS = 500;
// Moves this soon after the user's own press or key are theirs, such as the next
// row sliding up after Settle. Same window as Cumulative Layout Shift's
// hadRecentInput.
const OWN_INPUT_WINDOW_MS = 500;

const PRESS_FOLLOW_UPS = ["click", "auxclick", "dblclick", "contextmenu"] as const;

// Editing text cannot move rows. Enter and modified keys in a field can, such as
// sending a message or a shortcut.
function editsText(event: KeyboardEvent) {
  const target = event.target;
  const editable =
    target instanceof HTMLElement &&
    (target.isContentEditable ||
      target instanceof HTMLInputElement ||
      target instanceof HTMLTextAreaElement);
  return editable && event.key !== "Enter" && !event.ctrlKey && !event.metaKey && !event.altKey;
}

function offsetTopRelativeToList(node: HTMLElement, list: HTMLElement): number {
  let top = 0;
  let current: HTMLElement | null = node;
  while (current !== null && current !== list) {
    top += current.offsetTop;
    const parent: Element | null = current.offsetParent;
    if (!(parent instanceof HTMLElement) || !list.contains(parent)) break;
    current = parent;
  }
  return list.offsetTop + top;
}

function rowThresholdHeight(row: HTMLElement): number {
  if (!row.hasAttribute("data-delegated-expanded")) return row.offsetHeight;
  // An expanded parent <li> includes its delegated subtree; sample the primary row surface so
  // single-row shifts above it still clear the half-row threshold.
  const surface = row.querySelector<HTMLElement>("[data-sidebar-row]");
  return surface !== null && surface.offsetHeight > 0 ? surface.offsetHeight : row.offsetHeight;
}

function readTops(list: HTMLElement) {
  const tops = new Map<HTMLElement, { top: number; height: number }>();
  // Include list.offsetTop so hiding the empty state above the list keeps bottom-aligned rows invariant.
  const listTop = list.offsetTop;
  for (const child of list.children) {
    if (!(child instanceof HTMLElement)) continue;
    tops.set(child, { top: listTop + child.offsetTop, height: rowThresholdHeight(child) });
    if (!child.hasAttribute("data-delegated-expanded")) continue;
    for (const delegated of child.querySelectorAll<HTMLElement>("[data-delegated-child-key]")) {
      tops.set(delegated, {
        top: offsetTopRelativeToList(delegated, list),
        height: delegated.offsetHeight,
      });
    }
  }
  return tops;
}

/**
 * Drops presses on rows that something other than the user just moved, so a
 * thread settling, waking or arriving above the pointer cannot hand its click
 * to the neighbouring row. Call `update` after each commit that can move rows.
 * The list must be positioned so every direct child's offsetTop shares its origin.
 */
export function createSidebarShiftGuard(list: HTMLElement) {
  const view = list.ownerDocument.defaultView;
  let tops = readTops(list);
  const movedAt = new WeakMap<Element, number>();
  let lastInputAt = Number.NEGATIVE_INFINITY;
  // Pointers still down on a dropped press. Only their own release or cancel ends the drop, so
  // a key or another pointer meanwhile cannot hand that press's click to the row.
  const heldDrops = new Set<number>();
  let pressDropped = false;
  let releasedDrop: number | null = null;

  const rowOf = (target: EventTarget | null) => {
    let node = target instanceof Node ? target : null;
    while (node !== null && node.parentNode !== list) node = node.parentNode;
    return node instanceof Element ? node : null;
  };
  const delegatedChildOf = (target: EventTarget | null) => {
    const child =
      target instanceof Element ? target.closest<HTMLElement>("[data-delegated-child-key]") : null;
    return child !== null && list.contains(child) ? child : null;
  };
  const swallow = (event: Event) => {
    event.preventDefault();
    event.stopPropagation();
  };
  const onPointerDown = (event: PointerEvent) => {
    // A new press from the same pointer means its earlier release was missed.
    heldDrops.delete(event.pointerId);
    if (releasedDrop === event.pointerId) releasedDrop = null;
    const now = performance.now();
    const row = rowOf(event.target);
    const delegatedChild = delegatedChildOf(event.target);
    const rowMoved = row === null ? undefined : movedAt.get(row);
    const childMoved = delegatedChild === null ? undefined : movedAt.get(delegatedChild);
    const moved =
      rowMoved !== undefined && childMoved !== undefined
        ? Math.max(rowMoved, childMoved)
        : (childMoved ?? rowMoved);
    if (moved !== undefined && now - moved < MOVED_ROW_PRESS_DELAY_MS) {
      heldDrops.add(event.pointerId);
      pressDropped = true;
      swallow(event);
      return;
    }
    pressDropped = false;
    lastInputAt = now;
  };
  const onPointerUp = (event: PointerEvent) => {
    const dropped = heldDrops.delete(event.pointerId);
    releasedDrop = dropped ? event.pointerId : null;
    pressDropped = dropped;
    if (dropped) {
      if (rowOf(event.target) !== null) swallow(event);
      return;
    }
    lastInputAt = performance.now();
  };
  const onPointerCancel = (event: PointerEvent) => {
    heldDrops.delete(event.pointerId);
  };
  const onKeyDown = (event: KeyboardEvent) => {
    pressDropped = false;
    if (!editsText(event)) lastInputAt = performance.now();
  };
  const onPressFollowUp = (event: MouseEvent) => {
    // Keyboard activation clicks carry no click count; only pointer presses are dropped.
    if (event.type === "click" && event.detail === 0) return;
    const dropped =
      event instanceof PointerEvent && event.pointerId >= 0
        ? heldDrops.has(event.pointerId) || releasedDrop === event.pointerId
        : pressDropped;
    if (dropped && rowOf(event.target) !== null) swallow(event);
  };

  // Window capture runs before React and dnd-kit see the press.
  view?.addEventListener("pointerdown", onPointerDown, { capture: true });
  view?.addEventListener("pointerup", onPointerUp, { capture: true });
  view?.addEventListener("pointercancel", onPointerCancel, { capture: true });
  view?.addEventListener("keydown", onKeyDown, { capture: true });
  for (const type of PRESS_FOLLOW_UPS) {
    view?.addEventListener(type, onPressFollowUp, { capture: true });
  }

  return {
    update() {
      const next = readTops(list);
      const now = performance.now();
      // A list filling from empty slid nothing under the pointer.
      const ownMove = tops.size === 0 || now - lastInputAt < OWN_INPUT_WINDOW_MS;
      for (const [row, { top, height }] of next) {
        const previous = tops.get(row)?.top;
        if (previous === top) continue;
        // A nudge of under half a row, such as a header settling, still leaves the row the pointer
        // aimed at under it.
        if (previous !== undefined && Math.abs(top - previous) * 2 < height) continue;
        // The latest move decides: one the user caused clears an earlier mark.
        if (ownMove) movedAt.delete(row);
        else movedAt.set(row, now);
      }
      tops = next;
    },
    dispose() {
      view?.removeEventListener("pointerdown", onPointerDown, { capture: true });
      view?.removeEventListener("pointerup", onPointerUp, { capture: true });
      view?.removeEventListener("pointercancel", onPointerCancel, { capture: true });
      view?.removeEventListener("keydown", onKeyDown, { capture: true });
      for (const type of PRESS_FOLLOW_UPS) {
        view?.removeEventListener(type, onPressFollowUp, { capture: true });
      }
    },
  };
}
