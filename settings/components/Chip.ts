// ============================================================================
//  settings/components/Chip.ts
//
//  Shared behavior pill (`.nai-chip`) — the toggle chip used in the prompt
//  editor's «Поведение» row (RAG / Reasoning / Preview), in «Автоматизация»
//  (Библиотекарь / Agent), and now in the Grammar card (LLM / Utility /
//  Свой промпт). Extracted from PromptsSection.chip() so the pattern has a
//  single implementation.
//
//  Usage:
//    Chip.create(row, {
//        label: 'Preview',
//        tooltip: 'Результат открывается в модальном окне…',
//        getOn: () => !!s.openInModal,
//        setOn: async on => { s.openInModal = on; await plugin.saveSettings(); },
//    });
//
//  The pill paints itself from getOn() on creation and after every toggle.
//  setOn must persist the value — the component only re-reads via getOn().
// ============================================================================

export interface ChipOptions {
    /** Pill label (keep short — it is a chip, not a button). */
    label: string;
    /** Optional tooltip (title attribute). */
    tooltip?: string;
    /** Current on/off state. */
    getOn: () => boolean;
    /** Persist the new state. */
    setOn: (on: boolean) => Promise<void> | void;
}

/**
 * One behavior pill. `repaint()` re-reads getOn() — useful when the owning
 * card re-renders dependent sub-sections (pattern: Preview/RAG pills in
 * PromptsSection call refreshBehavior() + refreshRagHost() after toggling).
 */
export interface ChipHandle {
    buttonEl: HTMLButtonElement;
    repaint(): void;
}

export function createChip(host: HTMLElement, opts: ChipOptions): ChipHandle {
    const b = host.createEl('button', { text: opts.label, cls: 'nai-chip' });
    if (opts.tooltip) b.setAttribute('title', opts.tooltip);
    const paint = () => {
        if (opts.getOn()) b.addClass('is-active');
        else b.removeClass('is-active');
    };
    paint();
    b.onclick = async (e: MouseEvent) => {
        e.preventDefault();
        await opts.setOn(!opts.getOn());
        paint();
    };
    return { buttonEl: b, repaint: paint };
}

/** Stateless helper for one-off pills (no handle needed). */
export function renderChip(host: HTMLElement, opts: ChipOptions): HTMLButtonElement {
    return createChip(host, opts).buttonEl;
}
