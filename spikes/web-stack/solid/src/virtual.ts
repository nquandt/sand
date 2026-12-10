// A small Solid 2 adapter for @tanstack/virtual-core (MIT). Written for the spike:
// @tanstack/solid-virtual 3.13 supports only solid-js 1.x, and @solid-primitives/virtual 1.0 has only a fixed row height.
import { createSignal, flush, onSettled, type Accessor } from "solid-js";
import { Virtualizer, elementScroll, observeElementOffset, observeElementRect, type VirtualItem } from "@tanstack/virtual-core";

export function createVirtualList(opts: {
  count: Accessor<number>;
  scroller: Accessor<HTMLElement | undefined>;
  estimateSize: (i: number) => number;
  getItemKey: (i: number) => string;
  overscan?: number;
}) {
  const [version, setVersion] = createSignal(0);
  const base = {
    getScrollElement: () => opts.scroller() ?? null,
    estimateSize: opts.estimateSize,
    getItemKey: opts.getItemKey,
    overscan: opts.overscan ?? 6,
    scrollToFn: elementScroll,
    observeElementRect,
    observeElementOffset,
    onChange: (_v: Virtualizer<HTMLElement, Element>, sync: boolean) => {
      setVersion((n) => n + 1);
      if (sync) flush(); // as the React adapter does with flushSync on a scroll
    },
  };
  const v = new Virtualizer<HTMLElement, Element>({ ...base, count: 0 });
  let lastCount = -1;
  const sync = (n: number) => {
    if (n === lastCount) return;
    lastCount = n;
    v.setOptions({ ...base, count: n });
    v._willUpdate();
    setVersion((x) => x + 1);
  };
  onSettled(() => {
    const off = v._didMount();
    sync(opts.count());
    return off;
  });
  return {
    /** Call when the count changes (outside a computation). */
    sync,
    items: (): VirtualItem[] => (version(), v.getVirtualItems()),
    totalSize: () => (version(), v.getTotalSize()),
    /** A ref for each row. The element must be in the document when it is measured. */
    measure: (el: HTMLElement) => queueMicrotask(() => { if (el.isConnected) v.measureElement(el); }),
  };
}
