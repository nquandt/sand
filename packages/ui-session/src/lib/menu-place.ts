// The place of a popover menu next to its button.

export interface MenuPlace {
  side: "top" | "bottom";
  align: "start" | "end";
}

/** Where a menu opens: below the button if it fits there or has more space there than above; the wanted alignment if it fits. */
export function menuPlace(
  button: { top: number; bottom: number; left: number; right: number },
  menu: { width: number; height: number },
  viewport: { width: number; height: number },
  align: "start" | "end",
): MenuPlace {
  const below = viewport.height - button.bottom;
  const side = below >= menu.height + 4 || below >= button.top ? "bottom" : "top";
  const fitsEnd = button.right - menu.width >= 0;
  const fitsStart = button.left + menu.width <= viewport.width;
  const fixed = align === "end" ? (fitsEnd || !fitsStart ? "end" : "start") : (fitsStart || !fitsEnd ? "start" : "end");
  return { side, align: fixed };
}
