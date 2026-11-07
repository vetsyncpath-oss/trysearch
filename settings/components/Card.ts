// ============================================================================
//  settings/components/Card.ts
//
//  Unified Card component — replaces 8 different card-style variations
//  found in the original codebase (renderSection, renderModelCard,
//  promptCardShell, trigger card, PDF section, variable reference,
//  companion info box, chain card).
//
//  Usage:
//    const { card, head, body } = Card.create(parent, {
//        title: 'Summarize',
//        level: 'basic',
//        badge: 'BUILT-IN',
//        badgeVariant: 'basic',
//    });
//    // ... add Setting rows to body
//
//  Or fluent:
//    Card.builder(parent)
//        .title('Summarize')
//        .level('basic')
//        .badge('BUILT-IN', 'basic')
//        .body(bodyEl => { /* add rows */ })
//        .build();
// ============================================================================

import {
    type SettingsLevel,
    type BadgeVariant,
    shouldShowLevel,
} from './levelState';

export type { SettingsLevel, BadgeVariant };

export interface CardOptions {
    /** Card title (shown in head). */
    title: string;
    /**
     * [V7 P0-7 / SET-Q5] The current settings level of the owning instance
     * (typically `normalizeLevel(plugin.settings.settingsLevel)`).
     *
     * REQUIRED — must be passed explicitly so that progressive-disclosure
     * checks do not depend on module-level mutable state, which would race
     * across multiple Obsidian windows.
     */
    currentLevel: SettingsLevel;
    /** Level dot color + badge tier. Default: 'basic'. */
    level?: SettingsLevel;
    /** Optional badge text (e.g. 'BUILT-IN', 'CUSTOM', 'FUSION'). */
    badge?: string;
    /** Badge color variant. Default: derived from level. */
    badgeVariant?: BadgeVariant;
    /** Optional description shown under title in head. */
    desc?: string;
    /** Additional CSS classes on the card root. */
    cls?: string;
    /** Data attribute for anchor/jump navigation. */
    jumpId?: string;
    /** Anchor label for sidebar outline navigation. */
    anchorLabel?: string;
}

export interface CardParts {
    /** The card root element (.nai-card). */
    card: HTMLElement;
    /** The head element (.nai-card-head). */
    head: HTMLElement;
    /** The body element (.nai-card-body) — add Setting rows here. */
    body: HTMLElement;
}

export class Card {
    /**
     * Create a unified card with head + body.
     *
     * Replaces inline-style patterns like:
     *   card.createDiv({ cls: 'setting-group-box' })
     *   Object.assign(card.style, { border: '1px solid ...', borderRadius: '8px', ... })
     */
    static create(parent: HTMLElement, opts: CardOptions): CardParts {
        const level = opts.level || 'basic';

        // [V7 P0-7 / SET-Q5] Progressive disclosure: hide cards above the
        // *instance-scoped* current level (passed explicitly via opts).
        // Do NOT read the deprecated module-level fallback here — it races
        // across multiple Obsidian windows.
        if (!shouldShowLevel(opts.currentLevel, level)) {
            const hidden = parent.createDiv({ cls: 'nai-card nai-card-hidden' });
            hidden.style.display = 'none';
            return { card: hidden, head: hidden, body: hidden };
        }

        const card = parent.createDiv({ cls: `nai-card ${opts.cls || ''}`.trim() });

        // Jump anchor for sidebar navigation
        if (opts.jumpId) {
            card.setAttribute('data-jump-id', opts.jumpId);
        }

        // ── Head ──────────────────────────────────────────────
        const head = card.createDiv({ cls: 'nai-card-head' });

        const dot = head.createSpan({ cls: `nai-card-dot is-${level}` });

        const titleWrap = head.createDiv();
        titleWrap.style.flex = '1';
        titleWrap.style.minWidth = '0';

        titleWrap.createEl('span', {
            text: opts.title,
            cls: 'nai-card-title',
        });

        if (opts.desc) {
            const descEl = titleWrap.createEl('div', {
                text: opts.desc,
                cls: 'nai-setting-row-desc',
            });
            descEl.style.marginTop = '2px';
        }

        if (opts.badge) {
            const variant = opts.badgeVariant || level;
            head.createEl('span', {
                text: opts.badge,
                cls: `nai-badge is-${variant}`,
            });
        }

        // ── Body ──────────────────────────────────────────────
        const body = card.createDiv({ cls: 'nai-card-body' });

        return { card, head, body };
    }

    /**
     * Builder pattern for fluent card creation.
     *
     *   Card.builder(parent)
     *       .title('Summarize')
     *       .level('basic')
     *       .badge('BUILT-IN')
     *       .body(body => {
     *           new Setting(body).setName('Промпт').addTextArea(...);
     *       })
     *       .build();
     */
    static builder(parent: HTMLElement): CardBuilder {
        return new CardBuilder(parent);
    }
}

/**
 * Fluent builder for Card creation.
 */
export class CardBuilder {
    // `currentLevel` initialized to 'basic' only to satisfy the required
    // CardOptions field — callers MUST override it via `.currentLevel(...)`
    // before `.build()`. Real value comes from
    // `normalizeLevel(plugin.settings.settingsLevel)` at the call site.
    private opts: CardOptions = { title: '', currentLevel: 'basic' };
    private bodyFn: ((body: HTMLElement) => void) | null = null;
    private headFn: ((head: HTMLElement) => void) | null = null;

    constructor(private parent: HTMLElement) {}

    title(t: string): this { this.opts.title = t; return this; }
    /**
     * [V7 P0-7 / SET-Q5] Set the instance-scoped current level used for
     * progressive-disclosure checks. Pass
     * `normalizeLevel(plugin.settings.settingsLevel)` (or an explicit
     * override such as `'technical'` for PromptsSection).
     */
    currentLevel(l: SettingsLevel): this { this.opts.currentLevel = l; return this; }
    level(l: SettingsLevel): this { this.opts.level = l; return this; }
    badge(text: string, variant?: BadgeVariant): this {
        this.opts.badge = text;
        this.opts.badgeVariant = variant;
        return this;
    }
    desc(d: string): this { this.opts.desc = d; return this; }
    cls(c: string): this { this.opts.cls = c; return this; }
    jumpId(id: string, label?: string): this {
        this.opts.jumpId = id;
        this.opts.anchorLabel = label;
        return this;
    }
    body(fn: (body: HTMLElement) => void): this { this.bodyFn = fn; return this; }
    headExtra(fn: (head: HTMLElement) => void): this { this.headFn = fn; return this; }

    build(): CardParts {
        const parts = Card.create(this.parent, this.opts);
        if (this.headFn) this.headFn(parts.head);
        if (this.bodyFn) this.bodyFn(parts.body);
        return parts;
    }
}
