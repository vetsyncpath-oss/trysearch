// ============================================================================
//  settings/components/InfoBox.ts
//
//  Cross-cutting concern banner — accent-bordered info box for highlighting
//  that a setting applies to multiple subsystems.
//
//  Usage:
//    InfoBox.create(body, {
//        label: 'Применяется к',
//        text: 'Chat + Agent + Commands. Библиотекарь использует свою temperature.',
//        variant: 'info',
//    });
//
//  Variants:
//    default (accent)  — general cross-cutting info
//    success           — confirmation / recommendation
//    warning           — caution / important caveat
//    danger            — destructive action warning
//    info              — neutral informational
// ============================================================================

export type InfoBoxVariant = 'default' | 'success' | 'warning' | 'danger' | 'info';

export interface InfoBoxOptions {
    /** Small uppercase label shown above the body text. */
    label?: string;
    /** Body text (supports HTML — will be set via innerHTML). */
    text: string;
    /** Visual variant. Default: 'default' (accent blue). */
    variant?: InfoBoxVariant;
    /** Icon character (emoji or unicode). Default: derived from variant. */
    icon?: string;
}

const DEFAULT_ICONS: Record<InfoBoxVariant, string> = {
    default: 'ℹ',
    success: '✓',
    warning: '⚠',
    danger: '⚠',
    info: 'ℹ',
};

export class InfoBox {
    /**
     * Create an info box and append it to `parent`.
     */
    static create(parent: HTMLElement, opts: InfoBoxOptions): HTMLElement {
        const variant = opts.variant || 'default';
        const icon = opts.icon ?? DEFAULT_ICONS[variant];
        const cls = variant === 'default' ? '' : `is-${variant}`;

        const box = parent.createDiv({ cls: `nai-info-box ${cls}`.trim() });

        // Icon
        box.createEl('span', {
            text: icon,
            attr: { style: 'flex-shrink:0; font-size:14px; line-height:1.4;' },
        });

        // Body
        const body = box.createDiv();
        body.style.flex = '1';
        body.style.minWidth = '0';

        if (opts.label) {
            body.createEl('div', {
                text: opts.label,
                cls: 'nai-info-box-label',
            });
        }

        const textEl = body.createEl('div');
        textEl.innerHTML = opts.text;
        textEl.style.fontSize = 'var(--nai-font-sm)';
        textEl.style.lineHeight = 'var(--nai-font-sm-lh)';
        textEl.style.color = 'var(--nai-color-text)';

        return box;
    }

    /**
     * Shortcut for a cross-cutting "applies to" banner (chatAdvanced pattern).
     */
    static appliesTo(parent: HTMLElement, targets: string, extra?: string): HTMLElement {
        let text = `<strong>Применяется к:</strong> ${targets}.`;
        if (extra) text += ` ${extra}`;
        return InfoBox.create(parent, {
            label: 'Cross-cutting',
            text,
            variant: 'info',
        });
    }

    /**
     * Shortcut for a warning banner (e.g. Agent "can modify vault").
     */
    static warning(parent: HTMLElement, title: string, text: string): HTMLElement {
        const banner = parent.createDiv({ cls: 'nai-warn-banner' });

        banner.createEl('div', {
            text: '⚠',
            cls: 'nai-warn-banner-icon',
        });

        const body = banner.createDiv({ cls: 'nai-warn-banner-body' });
        body.createEl('div', {
            text: title,
            cls: 'nai-warn-banner-title',
        });

        const textEl = body.createEl('div', { cls: 'nai-warn-banner-text' });
        textEl.innerHTML = text;

        return banner;
    }

    /**
     * Shortcut for domain modules activation notice.
     */
    static domainModulesNotice(parent: HTMLElement): HTMLElement {
        return InfoBox.create(parent, {
            label: 'Важно',
            text: '<strong>Активируются только для ответов из библиотеки</strong> (при library cursor). Для общего чата, RAG-only или agent — модули не срабатывают, даже если в запросе есть «дозировка».',
            variant: 'warning',
        });
    }

    /**
     * Shortcut for safety invariant notice (Orchestrator dormant without chat).
     */
    static safetyNotice(parent: HTMLElement): HTMLElement {
        return InfoBox.create(parent, {
            label: 'Safety',
            text: 'Triggers fire ONLY while a chat pane is open. Closing all chat panes pauses the orchestrator.',
            variant: 'warning',
        });
    }
}
