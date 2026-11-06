// ============================================================================
//  settings/components/DomainModuleEditor.ts
//
//  Editable domain prompt module editor.
//  Replaces the read-only prompt viewer in SettingsTab.ts (v1).
//
//  Each domain module (pharmacology, histopathology, etc.) shows:
//    - Module name + enable/disable toggle
//    - Tag synonyms (editable via modal)
//    - Prompt body (fully editable textarea)
//    - "Reset to default" button
//
//  The prompt body is stored in settings.promptModuleConfig.bodies[moduleId].
//  If not set, falls back to the default from promptModuleBodies.ts.
// ============================================================================

import {
    Notice, ButtonComponent, TextAreaComponent, ToggleComponent,
} from 'obsidian';
import { InfoBox } from './InfoBox';

export interface DomainModuleDef {
    /** Module id (e.g. 'pharmacology', 'histopathology'). */
    id: string;
    /** Display name (e.g. 'Фармакология'). */
    displayName: string;
    /** Short description. */
    description: string;
    /** Default prompt body (from promptModuleBodies.ts). */
    defaultBody: string;
    /** Default trigger tags. */
    triggerTags: string[];
    /** Whether this module is always-on (can't be disabled). */
    isAlwaysOn?: boolean;
    /** Whether this is a query-level module (triggered by query keywords). */
    isQueryLevel?: boolean;
}

export interface DomainModuleEditorOptions {
    /** Get the current module config (enabled + tagSynonyms + custom bodies). */
    getConfig: () => {
        enabled: Record<string, boolean>;
        tagSynonyms: Record<string, string[]>;
        bodies?: Record<string, string>;
    };
    /** Save the config. */
    setConfig: (config: {
        enabled: Record<string, boolean>;
        tagSynonyms: Record<string, string[]>;
        bodies?: Record<string, string>;
    }) => Promise<void>;
    /** Called when user wants to edit tags (opens a modal). */
    onEditTags?: (moduleId: string, displayName: string) => void;
    /** The list of module definitions. */
    modules: DomainModuleDef[];
}

export class DomainModuleEditor {
    /**
     * Render the full domain modules section into `parent`.
     *
     * Includes:
     *   - Activation notice (InfoBox)
     *   - List of modules with editable prompt bodies
     */
    static render(parent: HTMLElement, opts: DomainModuleEditorOptions): void {
        // ── Activation notice ────────────────────────────────
        InfoBox.domainModulesNotice(parent);

        // ── Module list ──────────────────────────────────────
        const config = opts.getConfig();
        if (!config.bodies) config.bodies = {};

        for (const mod of opts.modules) {
            const isEnabled = config.enabled[mod.id] ?? true;
            const currentBody = config.bodies[mod.id] || mod.defaultBody;
            const isCustom = config.bodies[mod.id] !== undefined;

            const moduleEl = parent.createDiv({ cls: 'nai-domain-module' });

            // ── Head: name + toggle + query-level badge ──────
            const head = moduleEl.createDiv({ cls: 'nai-domain-module-head' });

            const nameWrap = head.createDiv();
            nameWrap.createEl('div', {
                text: mod.displayName,
                cls: 'nai-domain-module-name',
            });

            if (mod.isQueryLevel) {
                nameWrap.createEl('span', {
                    text: 'QUERY-LEVEL',
                    cls: 'nai-badge is-technical',
                    attr: { style: 'font-size:8px; margin-left:6px;' },
                });
            }

            if (mod.isAlwaysOn) {
                nameWrap.createEl('span', {
                    text: 'ALWAYS-ON',
                    cls: 'nai-badge is-accent',
                    attr: { style: 'font-size:8px; margin-left:4px;' },
                });
            }

            // Tags display
            const tags = config.tagSynonyms[mod.id] || mod.triggerTags;
            if (tags.length > 0 || !mod.isAlwaysOn) {
                const tagsEl = nameWrap.createDiv({ cls: 'nai-domain-module-tags' });
                tagsEl.createEl('span', { text: 'Tags: ' });
                for (const tag of tags) {
                    tagsEl.createEl('code', { text: `#${tag}` });
                }
                if (!mod.isAlwaysOn) {
                    tagsEl.createEl('span', {
                        text: ` | ${tags.length} synonym${tags.length === 1 ? '' : 's'} · click to edit`,
                        attr: { style: 'color: var(--nai-color-text-faint); margin-left: 6px;' },
                    });
                }
            }

            // Toggle — единственный контрол для enable/disable.
            const ctrlWrap = head.createDiv({ cls: 'nai-flex nai-items-center nai-gap-2' });

            if (!mod.isAlwaysOn) {
                new ToggleComponent(ctrlWrap)
                    .setValue(isEnabled)
                    .setTooltip(isEnabled ? 'Отключить' : 'Включить')
                    .onChange(async (v) => {
                        config.enabled[mod.id] = v;
                        await opts.setConfig(config);
                        // [P2-bonus FIX] Синхронизируем visual state moduleEl с toggle.
                        // Раньше здесь был отдельный Disable Button с nested onClick
                        // re-binding, который ломался после 3 кликов (P0 audit §2.5).
                        // Теперь toggle сам управляет visual state — нет двойных контролов,
                        // нет race condition, нет 3-click break.
                        if (v) {
                            moduleEl.removeClass('is-disabled');
                            moduleEl.style.opacity = '';
                        } else {
                            moduleEl.addClass('is-disabled');
                            moduleEl.style.opacity = '0.5';
                        }
                    });
            } else {
                ctrlWrap.createEl('span', {
                    text: 'enabled',
                    attr: { style: 'font-size: 10px; color: var(--nai-level-basic); font-weight: 600;' },
                });
            }

            // ── Prompt body textarea (fully editable) ─────────
            const bodyTextarea = new TextAreaComponent(moduleEl);
            bodyTextarea.inputEl.addClass('nai-domain-module-prompt');
            bodyTextarea.setValue(currentBody);
            bodyTextarea.setPlaceholder('Prompt body (editable)…');

            bodyTextarea.onChange(async (v) => {
                if (v.trim() === mod.defaultBody.trim()) {
                    // User reverted to default — remove custom body
                    delete config.bodies![mod.id];
                } else {
                    config.bodies![mod.id] = v;
                }
                await opts.setConfig(config);
            });

            // ── Actions: reset to default + edit tags ─────────
            const actions = moduleEl.createDiv({ cls: 'nai-domain-module-actions' });

            // [V7 P0-5] Previous code referenced an undefined `resetBtn`
            // variable at line 214, causing a ReferenceError that crashed the
            // entire render after the first module's reset button was clicked.
            // The button chain ends with `.buttonEl.addClass(...)` which
            // returns void, so the assignment would have been `undefined`
            // anyway. We now call updateBadge() inside the reset onClick
            // directly (see below).
            new ButtonComponent(actions)
                .setButtonText('Сбросить к умолчанию')
                .onClick(async () => {
                    delete config.bodies![mod.id];
                    bodyTextarea.setValue(mod.defaultBody);
                    await opts.setConfig(config);
                    // [V7 P0-5] Manually re-render badge — TextAreaComponent.setValue
                    // does NOT trigger onChange programmatically, so without this
                    // call the "(customized)" badge would persist after reset.
                    updateBadge();
                    new Notice(`Module "${mod.displayName}" reset to default`);
                })
                .buttonEl.addClass('nai-btn');

            if (!mod.isAlwaysOn && opts.onEditTags) {
                new ButtonComponent(actions)
                    .setButtonText('Теги')
                    .onClick(() => opts.onEditTags!(mod.id, mod.displayName))
                    .buttonEl.addClass('nai-btn');
            }

            // [P2-bonus FIX] Удалён отдельный Disable Button (строки 1690-1719 в старой версии).
            // Раньше он дублировал Toggle и ломался после 3 кликов из-за nested onClick
            // re-binding. Toggle теперь единственный источник истины для enabled state.

            // Track whether body is custom (for visual indicator)
            // [V6 FIX] Use a function to update badge — allows re-evaluation after reset.
            const badgeId = `nai-domain-badge-${mod.id}`;
            const updateBadge = () => {
                const existing = actions.querySelector(`#${badgeId}`);
                if (existing) existing.remove();
                const currentBody = config.bodies?.[mod.id];
                const currentlyCustom = !!currentBody && currentBody.trim() !== mod.defaultBody.trim();
                if (currentlyCustom) {
                    actions.createEl('span', {
                        text: '(customized)',
                        attr: {
                            id: badgeId,
                            style: 'font-size: 9px; color: var(--nai-color-text-faint); align-self: center; margin-left: 4px;',
                        },
                    });
                }
            };
            updateBadge();

            // Update badge after textarea changes (user typing).
            // [V7 P0-5] Reset button click is handled in its own onClick above
            // (calls updateBadge directly), so we no longer reference the
            // undefined `resetBtn` variable here.
            bodyTextarea.onChange(() => updateBadge());
        }
    }
}
