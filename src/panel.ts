/** The single Superwatch editor panel and its focus wiring.
 *
 * Live = the panel is shown (in any editor group) AND the workspace is trusted: reads
 * run. Focused = also the active editor tab of a focused window: reads run at full pace
 * and GitHub may be asked. The `superwatch.active` context key (for page shortcuts)
 * needs the active panel and trust, but not window focus. */
import { randomBytes } from 'node:crypto';
import * as vscode from 'vscode';
import type { ViewState } from './controller';
import { validateAction, type BrowserAction, type MessageContext } from './messages';
import type { PagesView } from './pages/model';
import type { HistoryMessageEntry, HostMessage, Summary } from './protocol';
import { DEFAULT_BRANCH_GROUPS, type BranchGroups } from './branches';
import { ticketSetting, type TicketSetting } from './features';
import type { HistoryEntry } from './snapshot';
import { dashboardHtml } from './webview-html';

/** One frame: histories that land within it are sent as one message. */
const HISTORY_FRAME_MS = 16;

export interface PanelHooks {
  focusChanged(live: boolean, focused: boolean): void;
  disposed(): void;
  /** Window focus source; defaults to `vscode.window.state.focused`. */
  windowFocused?(): boolean;
  /** The registry webview messages are validated against. */
  messageContext(): MessageContext;
  /** A validated browser action. */
  action(action: BrowserAction): void;
  /** Branch colour groups from the user's settings. */
  branchGroups?(): BranchGroups;
  /** The user's ticket pattern (Group by: Feature). */
  tickets?(): TicketSetting;
}

export class DashboardPanel implements vscode.Disposable {
  static readonly viewType = 'superwatch.dashboard';
  private readonly disposables: vscode.Disposable[] = [];
  private lastFocus: string | undefined;
  private closed = false;
  /** Dropped webview messages (invalid or stale), for diagnostics and tests. */
  rejectedMessages = 0;
  /** Accepted webview messages (the bundle's `ready` proves it loaded). */
  acceptedMessages = 0;
  /** Focus transitions, with why (diagnostics for focus-gating tests). */
  readonly focusLog: string[] = [];

  constructor(readonly panel: vscode.WebviewPanel, extensionUri: vscode.Uri, private readonly hooks: PanelHooks) {
    panel.webview.html = DashboardPanel.html(panel.webview, extensionUri);
    panel.iconPath = DashboardPanel.icon(extensionUri);
    this.disposables.push(
      panel.onDidChangeViewState(() => this.updateFocus()),
      vscode.window.onDidChangeWindowState(() => this.updateFocus()),
      vscode.workspace.onDidGrantWorkspaceTrust(() => this.updateFocus()),
      panel.onDidDispose(() => this.handleDispose()),
      panel.webview.onDidReceiveMessage((raw: unknown) => this.receive(raw)),
    );
  }

  /** A new panel, or one VS Code restored after a reload (`restored`), which is taken
   * over: its options are reset to ours before any content loads. */
  static create(extensionUri: vscode.Uri, hooks: PanelHooks, restored?: vscode.WebviewPanel): DashboardPanel {
    const options = {
      enableScripts: true,
      localResourceRoots: [vscode.Uri.joinPath(extensionUri, 'media')],
    };
    if (restored?.options.retainContextWhenHidden) {
      restored.webview.options = options;
      return new DashboardPanel(restored, extensionUri, hooks);
    }
    // VS Code restores a panel with the options it was first created with, and those
    // cannot be changed: a panel from before retainContextWhenHidden would still be
    // rebuilt each time it is hidden (traced after the update). Such a panel is
    // replaced by a new one in the same place, created first so its group stays, and
    // pinned again if it was pinned.
    const pinned = restored ? DashboardPanel.isPinned(restored) : false;
    const panel = vscode.window.createWebviewPanel(
      DashboardPanel.viewType,
      'Superwatch',
      { viewColumn: restored?.viewColumn ?? vscode.ViewColumn.Active, preserveFocus: false },
      // Kept alive while hidden: opening a diff over the tab and coming back no longer
      // rebuilds the page and re-reads every history (traced: 3 reloads in 3 round
      // trips before, decided 2026-11-18). Costs the page's memory while hidden.
      { ...options, retainContextWhenHidden: true },
    );
    if (restored) {
      restored.dispose();
      DashboardPanel.replaced += 1;
      if (pinned) void vscode.commands.executeCommand('workbench.action.pinEditor');
    }
    return new DashboardPanel(panel, extensionUri, hooks);
  }

  /** Restored panels replaced because they lacked retainContextWhenHidden (tests). */
  static replaced = 0;

  /** Whether `panel`'s tab is pinned (found by its view type among the open tabs). */
  private static isPinned(panel: vscode.WebviewPanel): boolean {
    for (const group of vscode.window.tabGroups.all) {
      if (group.viewColumn !== panel.viewColumn) continue;
      for (const tab of group.tabs) {
        if (tab.input instanceof vscode.TabInputWebview && tab.input.viewType.endsWith(DashboardPanel.viewType) && tab.isPinned) return true;
      }
    }
    return false;
  }

  /** Whether this panel keeps its page while hidden. */
  get retainsContext(): boolean {
    return this.panel.options.retainContextWhenHidden === true;
  }

  /** The tab icon, for light and dark themes. */
  static icon(extensionUri: vscode.Uri): { light: vscode.Uri; dark: vscode.Uri } {
    return {
      light: vscode.Uri.joinPath(extensionUri, 'assets', 'tab-light.svg'),
      dark: vscode.Uri.joinPath(extensionUri, 'assets', 'tab-dark.svg'),
    };
  }

  get focused(): boolean {
    // A disposed panel throws on `active`; closing still renders once through here.
    if (this.closed) return false;
    const window = this.hooks.windowFocused?.() ?? vscode.window.state.focused;
    return this.panel.active && window && vscode.workspace.isTrusted;
  }

  get live(): boolean {
    return !this.closed && this.panel.visible && vscode.workspace.isTrusted;
  }

  updateFocus(): void {
    if (this.closed) return;
    const active = this.panel.active && vscode.workspace.isTrusted;
    void vscode.commands.executeCommand('setContext', 'superwatch.active', active);
    const { live, focused } = this;
    if (`${live} ${focused}` !== this.lastFocus) {
      this.lastFocus = `${live} ${focused}`;
      const window = this.hooks.windowFocused?.() ?? vscode.window.state.focused;
      this.focusLog.push(`${new Date().toISOString().slice(11, 23)} ${focused ? 'focused' : live ? 'shown' : 'hidden'}`
        + ` (active=${this.panel.active} visible=${this.panel.visible} window=${window})`);
      if (this.focusLog.length > 50) this.focusLog.shift();
      this.hooks.focusChanged(live, focused);
    }
  }

  /** A message from the page; public so Test mode can send one through the same checks. */
  receive(raw: unknown): void {
    if (this.closed) return;
    const result = validateAction(raw, this.hooks.messageContext());
    if (result.kind === 'action') {
      this.acceptedMessages += 1;
      this.hooks.action(result.action);
    } else this.rejectedMessages += 1;
  }

  reveal(): void {
    this.panel.reveal(undefined, false);
  }

  private summary(state: ViewState | undefined): Summary {
    return {
      branches: this.hooks.branchGroups?.() ?? DEFAULT_BRANCH_GROUPS,
      tickets: this.hooks.tickets?.() ?? ticketSetting(undefined),
      root: state?.rootPath ?? null,
      revision: state?.revision ?? 'HEAD',
      lastSuccess: state?.lastSuccess ?? null,
      lastError: state?.lastError ?? null,
      live: state?.live ?? false,
    };
  }

  /** Full state for a (re)loaded webview, sent in reply to its `ready`. */
  sendInitial(state: ViewState | undefined, trusted: boolean, pages: PagesView | null): void {
    this.send({ version: 1, type: 'initialState', trusted, summary: this.summary(state),
      snapshot: state?.snapshot ?? null, pages, view: null });
  }

  render(state: ViewState): void {
    this.send({ version: 1, type: 'snapshot', summary: this.summary(state), snapshot: state.snapshot });
  }

  /** History messages posted (diagnostics and tests). */
  historyMessages = 0;

  /** Histories waiting for the frame to end. A reload finishes one per repository within
   * a few milliseconds; sent one by one, the webview would rebuild the whole page for each. */
  private historyQueue: HistoryMessageEntry[] = [];
  private historyTimer: ReturnType<typeof setTimeout> | undefined;

  renderHistory(entry: HistoryEntry): void {
    this.historyMessages += 1;
    this.historyQueue.push({
      repoId: entry.key.repoId, checkoutId: entry.key.checkoutId, mode: entry.key.mode, count: entry.key.count, radius: entry.key.radius,
      generation: entry.generation, state: entry.state, history: entry.history ?? null, error: entry.error ?? null,
    });
    this.historyTimer ??= setTimeout(() => this.flushHistories(), HISTORY_FRAME_MS);
  }

  private flushHistories(): void {
    this.historyTimer = undefined;
    const entries = this.historyQueue.splice(0);
    if (entries.length) this.send({ version: 1, type: 'histories', entries });
  }

  showTrust(trusted: boolean): void {
    this.send({ version: 1, type: 'trust', trusted });
  }

  send(message: HostMessage): void {
    if (!this.closed) void this.panel.webview.postMessage(message);
  }

  private handleDispose(): void {
    if (this.closed) return;
    this.closed = true;
    if (this.historyTimer !== undefined) clearTimeout(this.historyTimer);
    this.historyQueue = [];
    void vscode.commands.executeCommand('setContext', 'superwatch.active', false);
    for (const d of this.disposables.splice(0)) d.dispose();
    this.hooks.focusChanged(false, false);
    this.hooks.disposed();
  }

  dispose(): void {
    this.panel.dispose();
  }

  static html(webview: vscode.Webview, extensionUri: vscode.Uri): string {
    const media = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(extensionUri, 'media', file)).toString();
    return dashboardHtml({
      nonce: randomBytes(16).toString('base64'),
      cspSource: webview.cspSource,
      scriptUri: media('main.js'),
      styleUri: media('styles.css'),
    });
  }
}
