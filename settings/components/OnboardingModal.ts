// ============================================================================
//  settings/components/OnboardingModal.ts
//
//  First-run onboarding modal — shown once after upgrading to v2.
//  Explains the new 7-tab structure and key changes.
//
//  Triggered from main.ts onunload() / loadSettings() if:
//    settings._v2OnboardingShown !== true
//
//  After showing, sets settings._v2OnboardingShown = true and saves.
// ============================================================================

import { App, Modal, Notice } from 'obsidian';
import { LucideIcons, type IconName } from './LucideIcons';

export type { IconName };

export interface OnboardingStep {
    icon: IconName;
    title: string;
    body: string;
}

const STEPS: OnboardingStep[] = [
    {
        icon: 'git-merge',
        title: 'Settings v2 — что нового',
        body: 'Система настроек переработана: 7 вкладок вместо 6, унифицированный «Библиотекарь», переименованные модули. Все ваши настройки сохранены.',
    },
    {
        icon: 'message-square',
        title: '7 вкладок',
        body: 'Chat · Prompts · Models & Gen · Library & RAG · Библиотекарь · Agent · Troubleshooting. Переключайтесь между ними через верхний таб-бар.',
    },
    {
        icon: 'book-open',
        title: 'Библиотекарь — unified',
        body: 'Персона, режим ответов, ambient facts, triggers и доменные промпт-модули теперь в одном месте. Раньше это были разрозненные концепции.',
    },
    {
        icon: 'flask-conical',
        title: 'Quick Cook',
        body: 'Кнопка «🍳 Quick Cook» в Prompts и Agent — для расширенного назначения команд. Рекомендуется главным образом для создания инструментов агенту.',
    },
    {
        icon: 'alert-triangle',
        title: 'Agent warning',
        body: 'Вкладка Agent теперь имеет warning banner: агент может изменять vault. Используйте только если понимаете, что делаете.',
    },
    {
        icon: 'settings',
        title: '3 уровня настроек',
        body: 'Basic (быстрый запуск) · Advanced (тонкая настройка) · Technical (отладка). Default — Basic. Переключатель находится в каждой вкладке (или в Troubleshooting).',
    },
];

export class OnboardingModal {
    /**
     * Guard flag preventing multiple onboarding modals from stacking on top
     * of each other (e.g. when several `showIfFirstRun` calls race before the
     * first modal has had a chance to persist `_v2OnboardingShown`).
     */
    private static _showing = false;

    /**
     * Show the onboarding modal. Only shows once per settings install.
     * Returns true if shown, false if already shown.
     */
    static showIfFirstRun(app: App, plugin: any): boolean {
        if ((plugin.settings as any)._v2OnboardingShown) {
            return false;
        }

        // SET-Q6: Prevent multiple onboarding modals from stacking — if a
        // modal is already open (e.g. display() was called twice in quick
        // succession before `_v2OnboardingShown` was persisted), bail out.
        if (OnboardingModal._showing) return false;

        OnboardingModal._showing = true;

        const modal = new Modal(app);
        modal.titleEl.setText('Добро пожаловать в Settings v2');
        modal.modalEl.style.maxWidth = '540px';

        const content = modal.contentEl;
        content.style.padding = '20px';

        // Steps
        for (const step of STEPS) {
            const row = content.createDiv({ cls: 'nai-onboarding-step' });
            row.style.display = 'flex';
            row.style.gap = '14px';
            row.style.alignItems = 'flex-start';
            row.style.padding = '12px 0';
            row.style.borderBottom = '1px solid var(--nai-color-border-soft)';

            const iconWrap = row.createDiv({ cls: 'nai-onboarding-icon' });
            iconWrap.style.flexShrink = '0';
            iconWrap.style.width = '36px';
            iconWrap.style.height = '36px';
            iconWrap.style.borderRadius = '50%';
            iconWrap.style.background = 'var(--nai-color-accent-soft)';
            iconWrap.style.color = 'var(--nai-color-accent)';
            iconWrap.style.display = 'flex';
            iconWrap.style.alignItems = 'center';
            iconWrap.style.justifyContent = 'center';
            LucideIcons.render(iconWrap, step.icon, 18);

            const textWrap = row.createDiv({ cls: 'nai-onboarding-text' });
            textWrap.style.flex = '1';
            textWrap.style.minWidth = '0';

            textWrap.createEl('div', {
                text: step.title,
                cls: 'nai-onboarding-title',
                attr: { style: 'font-weight: 700; font-size: 14px; margin-bottom: 4px;' },
            });
            textWrap.createEl('div', {
                text: step.body,
                cls: 'nai-onboarding-body',
                attr: { style: 'font-size: 12px; color: var(--nai-color-text-muted); line-height: 1.5;' },
            });
        }

        // Actions
        const actions = content.createDiv({ attr: { style: 'display: flex; gap: 8px; justify-content: flex-end; margin-top: 20px;' } });

        actions.createEl('button', {
            text: 'Review settings',
            cls: 'nai-btn',
            attr: { style: 'min-height: 36px;' },
        }).onclick = () => {
            (app as any).setting.open();
            setTimeout(() => {
                const tabEl = document.querySelector(`[data-tab-id="${plugin.manifest.id}"]`) as HTMLElement;
                if (tabEl) tabEl.click();
            }, 100);
            modal.close();
        };

        const gotItBtn = actions.createEl('button', {
            text: 'Got it',
            cls: 'mod-cta',
            attr: { style: 'min-height: 36px;' },
        });
        gotItBtn.onclick = async () => {
            (plugin.settings as any)._v2OnboardingShown = true;
            await plugin.saveSettings();
            modal.close();
        };

        // [V6 FIX + V7 P0-4] Set _v2OnboardingShown on ANY close — not just
        // "Got it" or "Review settings". Without this, modal re-opens on
        // every SettingsTab.display() call if user closes via Esc / backdrop /
        // X-button.
        //
        // [V7 P0-4] Register onClose BEFORE modal.open() to eliminate the
        // theoretical race where onClose fires before the handler is attached
        // (defensive — Obsidian's Modal.open() is synchronous, but the
        // assignment order documents intent and is robust against future
        // refactors of Modal internals).
        modal.onClose = async () => {
            if (!(plugin.settings as any)._v2OnboardingShown) {
                (plugin.settings as any)._v2OnboardingShown = true;
                try {
                    await plugin.saveSettings();
                } catch (e) {
                    console.warn('[OnboardingModal] failed to persist _v2OnboardingShown:', e);
                }
            }
            // SET-Q6: Release the guard so a future first-run check can show
            // the modal again if needed (defensive — _v2OnboardingShown
            // should already be true at this point).
            OnboardingModal._showing = false;
        };

        modal.open();

        return true;
    }

    /**
     * Reset the onboarding flag (for testing or re-showing).
     */
    static async reset(plugin: any): Promise<void> {
        delete (plugin.settings as any)._v2OnboardingShown;
        await plugin.saveSettings();
        new Notice('Onboarding reset — will show on next settings open');
    }
}
