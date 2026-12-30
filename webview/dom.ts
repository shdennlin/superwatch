/** Safe DOM primitives: every Git-derived string goes through `textContent`. */
export function text(tag: string, value: string, className = ''): HTMLElement {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = value;
  return node;
}

export function element<K extends keyof HTMLElementTagNameMap>(
  tag: K, className = '', children: (Node | null)[] = [],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  node.className = className;
  for (const child of children) if (child) node.append(child);
  return node;
}

export function button(label: string, accessibleName: string, onClick: () => void, className = ''): HTMLButtonElement {
  const node = element('button', className);
  node.type = 'button';
  node.textContent = label;
  node.setAttribute('aria-label', accessibleName);
  // Stable identity so focus can be restored after a re-render (data refreshes).
  node.dataset.focusKey = `button:${accessibleName}`;
  node.addEventListener('click', onClick);
  return node;
}

/** Entering the box selects what it holds, so typing replaces it. A click into a box that
 * does not have the focus would otherwise drop that selection when the button is released;
 * dragging over part of the text, or clicking again, works as usual. */
export function selectOnFocus(input: HTMLInputElement): void {
  let entering = false;
  input.addEventListener('focus', () => input.select());
  input.addEventListener('mousedown', () => { entering = document.activeElement !== input; });
  input.addEventListener('mouseup', (event) => {
    const partial = input.selectionStart !== input.selectionEnd
      && (input.selectionStart !== 0 || input.selectionEnd !== input.value.length);
    if (entering && !partial) {
      event.preventDefault();
      input.select();
    }
    entering = false;
  });
}

/** The one icon of every way into a diff: a file with ± (as in VS Code's own views). */
export const CHANGES_PATH = 'M4 1.5h5.5l3 3v10H4zM6 8h4M8 6v4M6 12h4';

export function changesIcon(size = 14): SVGSVGElement {
  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('viewBox', '0 0 16 16');
  icon.setAttribute('width', String(size));
  icon.setAttribute('height', String(size));
  icon.setAttribute('aria-hidden', 'true');
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
  path.setAttribute('d', CHANGES_PATH);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', '1.3');
  path.setAttribute('stroke-linejoin', 'round');
  path.setAttribute('stroke-linecap', 'round');
  icon.append(path);
  return icon;
}

/** The toolbar's icons, also shown beside their keyboard shortcuts. */
export const TOOL_ICONS: Record<string, string> = {
  checkout: 'M8 1.5a6.5 6.5 0 1 0 0 13 6.5 6.5 0 0 0 0-13ZM8 3a5 5 0 1 1 0 10A5 5 0 0 1 8 3Zm0 2.5a2.5 2.5 0 1 0 0 5 2.5 2.5 0 0 0 0-5Z',
  pointer: 'M8 1.5 14.5 8 8 14.5 1.5 8 8 1.5Zm0 2.1L3.6 8 8 12.4 12.4 8 8 3.6Z',
  find: 'M6.5 1.5a5 5 0 0 1 3.96 8.05l3.75 3.74-1.06 1.06-3.74-3.75A5 5 0 1 1 6.5 1.5Zm0 1.5a3.5 3.5 0 1 0 0 7 3.5 3.5 0 0 0 0-7Z',
  refresh: 'M8 2.5a5.5 5.5 0 0 1 4.9 3H11v1.5h4.5V2.5H14v1.8A7 7 0 1 0 15 8h-1.5A5.5 5.5 0 1 1 8 2.5Z',
};
