/** Popovers are shown on hover or keyboard focus by CSS;
 * this places them against the window, so no clipping container (a card's title row,
 * a scrolling table) hides them and they stay on screen: under their anchor and lined
 * up with it, moved left at the right edge, above it at the bottom edge. */
const MARGIN = 8;

export function placePopover(host: HTMLElement): void {
  const pop = host.querySelector<HTMLElement>(':scope > .popover');
  if (!pop) return;
  const anchor = host.getBoundingClientRect();
  // Measured where it is about to be shown.
  pop.style.setProperty('--pop-x', '0px');
  pop.style.setProperty('--pop-y', '0px');
  const { width, height } = pop.getBoundingClientRect();
  if (!width && !height) return;
  let x = anchor.left;
  if (x + width > innerWidth - MARGIN) x = anchor.right - width;
  x = Math.max(MARGIN, Math.min(x, innerWidth - width - MARGIN));
  let y = anchor.bottom + 4;
  if (y + height > innerHeight - MARGIN && anchor.top - height - 4 >= MARGIN) y = anchor.top - height - 4;
  pop.style.setProperty('--pop-x', `${Math.round(x)}px`);
  pop.style.setProperty('--pop-y', `${Math.round(y)}px`);
}

/** One listener for every popover on the page, present and future. */
export function installPopovers(root: Document): void {
  const place = (event: Event) => {
    const host = (event.target as Element | null)?.closest?.('.has-popover');
    if (host instanceof HTMLElement) placePopover(host);
  };
  root.addEventListener('pointerover', place);
  root.addEventListener('focusin', place);
  // An open popover follows its anchor when the page or a table scrolls.
  root.addEventListener('scroll', () => {
    const open = root.querySelector<HTMLElement>('.has-popover:hover, .has-popover:focus');
    if (open) placePopover(open);
  }, { capture: true, passive: true });
}
