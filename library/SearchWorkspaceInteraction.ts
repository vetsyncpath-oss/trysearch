import type { Workspace } from 'obsidian';

let isBusy: (() => boolean) | undefined;

export function isSearchWorkspaceBusy(): boolean {
    return isBusy?.() === true;
}

/** Observe activity in all Obsidian windows, including existing and future popouts. */
export function trackSearchWorkspaceInteraction(workspace: Workspace, mainWindow: Window): () => void {
    const windows = new Set<Window>();
    const events = ['wheel', 'scroll', 'pointerdown', 'keydown', 'input', 'focus'] as const;
    const listenerOptions = { capture: true, passive: true };
    let lastActivity = Number.NEGATIVE_INFINITY;
    let reading = false;
    const noteActivity = () => { lastActivity = Date.now(); };
    const refreshLeaf = () => {
        const viewType = workspace.activeLeaf?.view.getViewType();
        reading = viewType === 'pdf' || viewType === 'markdown';
        noteActivity();
    };
    const attach = (win: Window) => {
        if (windows.has(win)) return;
        windows.add(win);
        for (const event of events) win.addEventListener(event, noteActivity, listenerOptions);
    };
    const detach = (win: Window) => {
        if (!windows.delete(win)) return;
        for (const event of events) win.removeEventListener(event, noteActivity, listenerOptions);
    };

    attach(mainWindow);
    workspace.iterateAllLeaves(leaf => {
        const owner = leaf.view.containerEl.ownerDocument.defaultView;
        if (owner) attach(owner);
    });
    const openRef = workspace.on('window-open', (_workspaceWindow, win) => attach(win));
    const closeRef = workspace.on('window-close', (_workspaceWindow, win) => detach(win));
    const leafRef = workspace.on('active-leaf-change', refreshLeaf);
    refreshLeaf();

    const current = () => reading || Date.now() - lastActivity < 180;
    isBusy = current;
    return () => {
        if (isBusy === current) isBusy = undefined;
        for (const win of windows) detach(win);
        for (const ref of [openRef, closeRef, leafRef]) workspace.offref(ref);
    };
}
