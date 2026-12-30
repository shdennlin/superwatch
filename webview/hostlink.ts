// The ↗ link that opens a repository on its host in the browser. Shown only where the
// checkout has a hosted remote; the host builds the URL from the snapshot, never the page.
import type { WebRemote } from '../src/backend/contracts';
import { button } from './dom';

export function hostLink(web: WebRemote, label: string, onClick: () => void): HTMLButtonElement {
  const node = button('↗', `Open ${label} on ${web.host}`, onClick, 'host-link');
  node.title = `Open ${web.owner}/${web.name} on ${web.host} in the browser`;
  return node;
}
