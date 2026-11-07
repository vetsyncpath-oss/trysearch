// ============================================================================
//  settings/components/SidebarOutline.ts
//
//  Sticky sidebar outline for large settings sections (currently only Prompts).
//  Shows groups (Built-in / Custom / Fusion / Archive / Templates / etc.)
//  with per-item level badges. Clicking an item scrolls to or filters the
//  content area.
//
//  Mix A+B pattern:
//    - Top tabs (Variant A) for switching between 7 sections
//    - Sidebar outline (Variant B) for navigation within Prompts
//
//  Usage:
//    const sidebar = new SidebarOutline(sidebarEl, {
//        onNavigate: (jumpId) => tab.scrollToCommand(jumpId),
//        onGroupSelect: (groupId) => tab.showGroup(groupId),
//    });
//
//    sidebar.setGroups([
//        { id: 'builtin', label: 'Built-in', items: [...] },
//        { id: 'custom',  label: 'Custom',   items: [...] },
//        ...
//    ]);
// ============================================================================

import type { SettingsLevel } from './levelState';
// [R2.1] Import PROMPT_MODULES for sidebar entries.
import { PROMPT_MODULES } from '../../enrich/promptModules';

export interface SidebarItem {
    /** Unique id for navigation (e.g. 'builtin:summarize', 'custom:abc123'). */
    id: string;
    /** Display label. */
    label: string;
    /** Level badge (B/A/T). If omitted, no badge. */
    level?: SettingsLevel;
    /** Whether this item is currently active (highlighted). */
    active?: boolean;
    /** Whether this group is empty (shows italic placeholder). */
    empty?: boolean;
}

export interface SidebarGroup {
    /** Unique group id (e.g. 'builtin', 'custom', 'fusion'). */
    id: string;
    /** Display label. */
    label: string;
    /** Items in this group. */
    items: SidebarItem[];
}

export interface SidebarOutlineOptions {
    /** Called when user clicks an item. */
    onNavigate?: (itemId: string) => void;
    /** Called when user clicks a group header. */
    onGroupSelect?: (groupId: string) => void;
    /** Whether clicking a group header filters content to that group only. */
    groupAsFilter?: boolean;
}

export class SidebarOutline {
    private el: HTMLElement;
    private opts: SidebarOutlineOptions;
    private groups: SidebarGroup[] = [];
    private activeItemId: string | null = null;

    constructor(el: HTMLElement, opts: SidebarOutlineOptions = {}) {
        this.el = el;
        this.opts = opts;
        this.el.addClass('nai-sidebar');
        this.el.empty();
    }

    /**
     * Set the full group structure and re-render.
     */
    setGroups(groups: SidebarGroup[]): void {
        this.groups = groups;
        this.render();
    }

    /**
     * Update the active item (highlight) without full re-render.
     */
    setActiveItem(itemId: string | null): void {
        this.activeItemId = itemId;
        // Update DOM in place
        this.el.findAll('.nai-sidebar-item').forEach(el => {
            const id = el.getAttribute('data-item-id');
            if (id === itemId) {
                el.addClass('is-active');
            } else {
                el.removeClass('is-active');
            }
        });
    }

    /**
     * Update item counts in group headers.
     */
    updateCounts(): void {
        for (const group of this.groups) {
            const countEl = this.el.find(`[data-group-count="${group.id}"]`);
            if (countEl) {
                countEl.setText(String(group.items.length));
            }
        }
    }

    private render(): void {
        this.el.empty();

        for (const group of this.groups) {
            // ── Group header ──────────────────────────────────
            const header = this.el.createDiv({ cls: 'nai-sidebar-group' });
            header.createEl('span', { text: group.label });

            // [v1.3.1] Don't show count for groups without sidebar items (e.g. archive).
            const count = group.items.filter(i => !i.empty).length;
            if (count > 0) {
                header.createEl('span', {
                    text: String(count),
                    cls: 'nai-sidebar-group-count',
                    attr: { 'data-group-count': group.id },
                });
            }

            if (this.opts.groupAsFilter) {
                header.style.cursor = 'pointer';
                header.addEventListener('click', () => {
                    this.opts.onGroupSelect?.(group.id);
                });
            }

            // ── Items ─────────────────────────────────────────
            // [v1.3.1] Groups with empty items array are NOT "empty" —
            // they just don't show individual items in sidebar (e.g. Archive).
            // Content area shows all items when group is clicked.
            if (group.items.length === 0 && group.id !== 'archive') {
                // Empty state
                this.el.createDiv({
                    text: `No ${group.label.toLowerCase()} yet`,
                    cls: 'nai-sidebar-item is-empty',
                });
                continue;
            }

            for (const item of group.items) {
                const itemEl = this.el.createDiv({
                    cls: `nai-sidebar-item ${item.active || item.id === this.activeItemId ? 'is-active' : ''} ${item.empty ? 'is-empty' : ''}`.trim(),
                    attr: { 'data-item-id': item.id },
                });

                itemEl.createEl('span', { text: item.label });

                // [v1.3.1] Removed level badges from sidebar — users don't need them.

                if (!item.empty) {
                    itemEl.addEventListener('click', () => {
                        this.setActiveItem(item.id);
                        this.opts.onNavigate?.(item.id);
                    });
                }
            }
        }
    }
}

/**
 * Helper: build sidebar groups from plugin settings.
 * Returns the standard 6-group structure for Prompts tab.
 */
export function buildPromptsSidebarGroups(
    plugin: any,
    activeId: string | null = null,
): SidebarGroup[] {
    const s = plugin.settings;
    const groups: SidebarGroup[] = [];

    // ── Мои промпты (R5/v1.3.1 — merged Built-in + Custom) ─
    const myPromptItems: SidebarItem[] = [
        { id: 'builtin:summarize',    label: 'Summarize',    level: 'basic', active: activeId === 'builtin:summarize' },
        { id: 'builtin:fix-grammar',  label: 'Fix Grammar',  level: 'basic', active: activeId === 'builtin:fix-grammar' },
        { id: 'builtin:paraphrase',   label: 'Paraphrase',   level: 'basic', active: activeId === 'builtin:paraphrase' },
    ];
    // [v1.3.1 fix] Defensive Array.isArray check on customPrompts.
    const customPromptsArr: any[] = Array.isArray(s.customPrompts) ? s.customPrompts : [];
    for (const p of customPromptsArr) {
        myPromptItems.push({
            id: `custom:${p.id}`,
            label: p.name || p.id || 'Untitled',
            level: 'basic' as SettingsLevel,
            active: activeId === `custom:${p.id}`,
        });
    }
    groups.push({
        id: 'my-prompts',
        label: 'Мои промпты',
        items: myPromptItems,
    });

    // ── Fusion (was Chains) — storage field is commandChains ──────
    const commandChainsArr: any[] = Array.isArray(s.commandChains) ? s.commandChains : [];
    groups.push({
        id: 'fusion',
        label: 'Fusion-группы',
        items: commandChainsArr.map((c: any) => ({
            id: `fusion:${c.id}`,
            label: c.name || 'Untitled',
            level: 'advanced' as SettingsLevel,
            active: activeId === `fusion:${c.id}`,
        })),
    });

    // ── Архив промптов (was Библиотека промптов) ──────────
    // [v1.3.1] Renamed + items removed from sidebar. User clicks group
    // label to see all archive items in content area. No individual items
    // in sidebar — keeps sidebar clean.
    groups.push({
        id: 'archive',
        label: 'Архив промптов',
        items: [], // No individual items — group click shows all
    });

    // [v1.3.1] REMOVED: chapter-actions sidebar group — merged into Custom.
    // Chapter action prompts now live in customPrompts with runnableBy: ['librarian'].
    // They appear in the "Кастомные" sidebar group with a "Библиотекарь" chip.

    // ── Дисциплинарные чеклисты ────────────────────────────
    groups.push({
        id: 'domain-modules',
        label: 'Дисциплинарные чеклисты',
        items: PROMPT_MODULES.map((mod: any) => ({
            id: `domain-module:${mod.id}`,
            label: mod.displayName || mod.id,
            level: 'advanced' as SettingsLevel,
            active: activeId === `domain-module:${mod.id}`,
        })),
    });

    // ── Профили обогащения ─────────────────────────────────
    // [v1.3.1 fix] Defensive: enrichPresetConfig may be undefined or
    // have non-array presets on old installs before normalization.
    const enrichPresetsRaw = s.enrichPresetConfig?.presets;
    const enrichPresets: any[] = Array.isArray(enrichPresetsRaw) ? enrichPresetsRaw : [];
    groups.push({
        id: 'enrich-presets',
        label: 'Профили обогащения',
        items: enrichPresets.map((p: any) => ({
            id: `enrich-preset:${p.id}`,
            label: p.displayName || p.id || 'Untitled',
            level: 'advanced' as SettingsLevel,
            active: activeId === `enrich-preset:${p.id}`,
        })),
    });

    // ── Системные шаблоны ──────────────────────────────────
    groups.push({
        id: 'templates',
        label: 'Системные шаблоны',
        items: [
            { id: 'template:persona',             label: 'Персона',              level: 'advanced', active: activeId === 'template:persona' },
            { id: 'template:rules-strict',        label: 'Rules (strict)',       level: 'advanced', active: activeId === 'template:rules-strict' },
            { id: 'template:rules-librarian',     label: 'Rules (companion)',    level: 'advanced', active: activeId === 'template:rules-librarian' },
            { id: 'template:tails',               label: 'Tails (4)',            level: 'advanced', active: activeId === 'template:tails' },
            { id: 'template:continuation',        label: 'Continuation',         level: 'advanced', active: activeId === 'template:continuation' },
            { id: 'template:topics',              label: 'Topics (2)',           level: 'advanced', active: activeId === 'template:topics' },
            // [P1.5] 'template:enrich' удалён — enrich prompts deprecated.
            // Настраиваются через пресеты в Librarian tab → Card «Enrich presets».
        ],
    });

    return groups;
}
