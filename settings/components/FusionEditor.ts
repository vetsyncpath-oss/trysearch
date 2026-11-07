// ============================================================================
//  settings/components/FusionEditor.ts
//
//  Fusion group editor — modal for creating/editing Fusion groups
//  (was "Command Chains" in v1).
//
//  Fusion concept: run 2-5 commands simultaneously and view their results
//  in side-by-side panes — for comparing approaches, finding the best
//  variant, or composite processing.
//
//  Storage: settings.commandChains (unchanged from v1, just relabeled).
//  Each chain: { id, name, commandIds: string[] }
//
//  Usage:
//    FusionEditor.openEdit(app, plugin, chainId, () => tab.display());
//    FusionEditor.openCreate(app, plugin, () => tab.display());
// ============================================================================

import {
    App, Modal, Notice,
    ButtonComponent, TextComponent, DropdownComponent,
} from 'obsidian';
import type NoteAIAssistantPlugin from '../../main';
import type { ChainConfiguration, CustomPrompt } from '../../types';
import { LucideIcons } from './LucideIcons';

export class FusionEditor {
    /**
     * Open the editor for an existing fusion group.
     */
    static openEdit(app: App, plugin: NoteAIAssistantPlugin, chainId: string, onChange: () => void): void {
        const chain = (plugin.settings.commandChains || []).find((c: ChainConfiguration) => c.id === chainId);
        if (!chain) {
            new Notice('Fusion group not found');
            return;
        }
        FusionEditor.open(app, plugin, chain, onChange);
    }

    /**
     * Open the editor for a new fusion group.
     */
    static openCreate(app: App, plugin: NoteAIAssistantPlugin, onChange: () => void): void {
        const newChain: ChainConfiguration = {
            id: `fusion-${Date.now()}`,
            name: 'New Fusion Group',
            commandIds: [],
        };
        // [V6 FIX] Don't persist empty chain until user saves.
        // Rаньше: push + saveSettings → empty chain в storage навсегда (даже после cancel).
        // Теперь: передаём isNewChain=true → persist только при save.
        FusionEditor.open(app, plugin, newChain, onChange, true);
    }

    // ═══════════════════════════════════════════════════════════════════════

    private static open(app: App, plugin: NoteAIAssistantPlugin, chain: ChainConfiguration, onChange: () => void, isNewChain: boolean = false): void {
        const modal = new Modal(app);
        modal.titleEl.setText('Редактор fusion-группы');
        modal.modalEl.style.maxWidth = '600px';

        const content = modal.contentEl;
        content.style.padding = '16px';

        // [V7 P0-6] Track whether the new chain has been committed to storage.
        // We commit lazily — on first real edit (name change OR first pane add).
        // If the user closes the modal with 0 panes, we rollback (remove from
        // storage) so that empty chains don't accumulate in settings.
        // `wasNewChain` is captured at open time and never changes — used by
        // onClose to decide whether rollback is appropriate (we never auto-delete
        // an EXISTING chain just because the user temporarily removed all panes;
        // they can use the explicit "Удалить группу" button for that).
        const wasNewChain = isNewChain;
        let chainCommitted = !isNewChain;

        const commitChainIfNeeded = async () => {
            if (chainCommitted) return;
            plugin.settings.commandChains = plugin.settings.commandChains || [];
            if (!plugin.settings.commandChains.includes(chain)) {
                plugin.settings.commandChains.push(chain);
            }
            chainCommitted = true;
        };

        // ── Name input ────────────────────────────────────────
        const nameRow = content.createDiv({ attr: { style: 'margin-bottom: 16px;' } });
        nameRow.createEl('div', {
            text: 'Название группы',
            cls: 'nai-text-xs nai-text-muted',
            attr: { style: 'font-weight: 600; margin-bottom: 4px;' },
        });
        const nameInput = new TextComponent(nameRow)
            .setValue(chain.name)
            .setPlaceholder('e.g. Compare summaries');
        nameInput.inputEl.style.width = '100%';
        nameInput.onChange(async v => {
            chain.name = v || 'Untitled';
            // [V6 FIX] Persist new chain only on first actual edit (not on open).
            // [V7 P0-6] Use shared commitChainIfNeeded helper.
            await commitChainIfNeeded();
            await plugin.saveSettings();
        });

        // ── Concept explanation ───────────────────────────────
        const conceptBox = content.createDiv({ cls: 'nai-info-box is-info' });
        LucideIcons.render(conceptBox, 'info', 14);
        const conceptBody = conceptBox.createDiv();
        conceptBody.style.flex = '1';
        conceptBody.innerHTML = '<strong>Fusion</strong> runs 2-5 commands in parallel and shows their results in side-by-side panes. Useful for comparing approaches, finding the best variant, or composite processing.';

        // ── Panes list ────────────────────────────────────────
        const panesSection = content.createDiv({ attr: { style: 'margin-top: 16px;' } });
        panesSection.createEl('div', {
            text: 'Панели (параллельные команды)',
            cls: 'nai-text-sm',
            attr: { style: 'font-weight: 700; margin-bottom: 8px;' },
        });

        const panesList = panesSection.createDiv({ cls: 'nai-fusion-panes-list' });

        const renderPanes = () => {
            panesList.empty();

            if (chain.commandIds.length === 0) {
                panesList.createDiv({ cls: 'nai-empty-state' }, es => {
                    es.style.padding = '20px';
                    LucideIcons.render(es, 'git-merge', 24);
                    es.createEl('div', {
                        text: 'Панелей пока нет. Добавьте 2-5 команд для параллельного запуска.',
                        cls: 'nai-text-sm nai-text-muted',
                        attr: { style: 'margin-top: 8px;' },
                    });
                });
                return;
            }

            chain.commandIds.forEach((cmdId, idx) => {
                const pane = panesList.createDiv({ cls: 'nai-card', attr: { style: 'margin-bottom: 8px;' } });
                const head = pane.createDiv({ cls: 'nai-card-head' });

                // Pane number badge
                head.createEl('span', {
                    text: String(idx + 1),
                    cls: 'nai-badge is-accent',
                    attr: { style: 'background: var(--nai-color-accent); color: white;' },
                });

                // Command name
                const name = FusionEditor.getCommandName(plugin, cmdId);
                head.createEl('span', {
                    text: name,
                    cls: 'nai-card-title',
                });

                // Move up/down buttons
                if (idx > 0) {
                    new ButtonComponent(head)
                        .setIcon('chevron-up')
                        .setTooltip('Move up')
                        .onClick(async () => {
                            [chain.commandIds[idx - 1], chain.commandIds[idx]] = [chain.commandIds[idx], chain.commandIds[idx - 1]];
                            await plugin.saveSettings();
                            renderPanes();
                        })
                        .buttonEl.style.color = 'var(--nai-color-text-muted)';
                }

                if (idx < chain.commandIds.length - 1) {
                    new ButtonComponent(head)
                        .setIcon('chevron-down')
                        .setTooltip('Move down')
                        .onClick(async () => {
                            [chain.commandIds[idx + 1], chain.commandIds[idx]] = [chain.commandIds[idx], chain.commandIds[idx + 1]];
                            await plugin.saveSettings();
                            renderPanes();
                        })
                        .buttonEl.style.color = 'var(--nai-color-text-muted)';
                }

                // Remove button
                new ButtonComponent(head)
                    .setIcon('x')
                    .setTooltip('Remove pane')
                    .onClick(async () => {
                        chain.commandIds.splice(idx, 1);
                        await plugin.saveSettings();
                        renderPanes();
                    })
                    .buttonEl.style.color = 'var(--nai-color-text-muted)';
            });
        };

        renderPanes();

        // ── Add pane dropdown ─────────────────────────────────
        const addRow = content.createDiv({ attr: { style: 'margin-top: 12px; display: flex; gap: 8px; align-items: end;' } });

        const addWrap = addRow.createDiv({ attr: { style: 'flex: 1;' } });
        addWrap.createEl('div', {
            text: 'Add command as new pane',
            cls: 'nai-text-xs nai-text-muted',
            attr: { style: 'font-weight: 600; margin-bottom: 4px;' },
        });

        const available = FusionEditor.getAvailableCommands(plugin);
        const dd = new DropdownComponent(addWrap);
        dd.addOption('', '+ Add pane…');
        available.forEach(cmd => dd.addOption(cmd.id, `${cmd.name} (${cmd.type})`));
        dd.selectEl.style.width = '100%';
        dd.onChange(async v => {
            if (!v) return;
            if (chain.commandIds.length >= 5) {
                new Notice('Max 5 panes per fusion group');
                return;
            }
            // [V7 P0-6] Commit the chain to storage on first pane add so the
            // pane is actually persisted (previously the pane was only added
            // to the in-memory chain object and lost on close if the user
            // never typed a name).
            await commitChainIfNeeded();
            chain.commandIds.push(v);
            await plugin.saveSettings();
            dd.setValue('');
            renderPanes();
        });

        // ── Actions ───────────────────────────────────────────
        const actions = content.createDiv({ attr: { style: 'display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px; padding-top: 16px; border-top: 1px solid var(--nai-color-border-soft);' } });

        // Delete group
        new ButtonComponent(actions)
            .setButtonText('Удалить группу')
            .setWarning()
            .onClick(async () => {
                if (!confirm(`Delete fusion group "${chain.name}"?`)) return;
                plugin.settings.commandChains = plugin.settings.commandChains.filter((c: ChainConfiguration) => c.id !== chain.id);
                await plugin.saveSettings();
                onChange();
                modal.close();
            })
            .buttonEl.addClass('nai-btn', 'is-danger');

        // Done
        new ButtonComponent(actions)
            .setButtonText('Готово')
            .setCta()
            .onClick(() => {
                onChange();
                modal.close();
            })
            .buttonEl.addClass('nai-btn', 'is-cta');

        // [V7 P0-6] Rollback empty chain on close — but ONLY for chains that
        // were newly created in this editor session. Existing chains are left
        // alone even if the user temporarily removed all panes (use the
        // explicit "Удалить группу" button to delete an existing chain).
        modal.onClose = async () => {
            if (!wasNewChain) return;
            if (chain.commandIds.length === 0) {
                const before = (plugin.settings.commandChains || []).length;
                plugin.settings.commandChains = (plugin.settings.commandChains || [])
                    .filter((c: ChainConfiguration) => c.id !== chain.id);
                const after = plugin.settings.commandChains.length;
                if (before !== after) {
                    try {
                        await plugin.saveSettings();
                        onChange();
                    } catch (e) {
                        console.warn('[FusionEditor] rollback save failed:', e);
                    }
                }
            }
        };

        modal.open();
    }

    // ═══════════════════════════════════════════════════════════════════════

    private static getCommandName(plugin: NoteAIAssistantPlugin, cmdId: string): string {
        if (cmdId === 'summarize') return 'Summarize';
        if (cmdId === 'fix-grammar') return 'Fix Grammar';
        if (cmdId === 'paraphrase') return 'Paraphrase';
        const custom = (plugin.settings.customPrompts || []).find((p: CustomPrompt) => p.id === cmdId);
        return custom?.name || 'Unknown Command';
    }

    private static getAvailableCommands(plugin: NoteAIAssistantPlugin): { id: string; name: string; type: string }[] {
        const builtins = [
            { id: 'summarize', name: 'Summarize', type: 'built-in' },
            { id: 'fix-grammar', name: 'Fix Grammar', type: 'built-in' },
            { id: 'paraphrase', name: 'Paraphrase', type: 'built-in' },
        ];
        const customs = (plugin.settings.customPrompts || []).map((p: CustomPrompt) => ({
            id: p.id,
            name: p.name || p.id,
            type: 'custom',
        }));
        return [...builtins, ...customs];
    }
}
