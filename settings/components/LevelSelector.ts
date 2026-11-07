// ============================================================================
//  settings/components/LevelSelector.ts
//
//  3-card level switcher: Basic / Advanced / Technical.
//
//  Level semantics (v2):
//    basic     — Быстрый запуск (необходимое для старта)
//    advanced  — Тонкая настройка поведения
//    technical — Отладка работы плагина
//
//  The level is stored in settings.settingsLevel and is a user preference
//  (not per-tab). All tabs respect the same level.
// ============================================================================

import {
    type SettingsLevel,
    LEVELS,
    setCurrentLevel,
} from './levelState';

export type { SettingsLevel, LevelDef } from './levelState';
export {
    LEVELS,
    LEVEL_ORDER,
    shouldShowLevel,
    normalizeLevel,
    setCurrentLevel,
} from './levelState';

export interface LevelSelectorOptions {
    /** Hide the technical level (for tabs that have no technical settings). */
    hideTechnical?: boolean;
    /** Called when user clicks a level card. */
    onChange?: (level: SettingsLevel) => void | Promise<void>;
}

export class LevelSelector {
    /**
     * Render the 3-card level selector into `parent`.
     *
     *   const selector = LevelSelector.create(parent, {
     *       currentLevel: () => plugin.settings.settingsLevel || 'basic',
     *       onChange: async (level) => {
     *           plugin.settings.settingsLevel = level;
     *           await plugin.saveSettings();
     *           tab.display();
     *       },
     *   });
     */
    static create(
        parent: HTMLElement,
        opts: {
            currentLevel: () => SettingsLevel;
            onChange: (level: SettingsLevel) => void | Promise<void>;
            hideTechnical?: boolean;
        },
    ): HTMLElement {
        const wrapper = parent.createDiv({ cls: 'nai-level-selector' });

        let levels = LEVELS;
        if (opts.hideTechnical) {
            levels = levels.filter(l => l.id !== 'technical');
        }

        const current = opts.currentLevel();

        // Sync module-level level so Card.create() can gate visibility
        setCurrentLevel(current);

        for (const lvl of levels) {
            const isActive = lvl.id === current;
            const card = wrapper.createDiv({
                cls: `nai-level-card ${isActive ? 'is-active' : ''}`.trim(),
                attr: { 'data-level': lvl.id },
            });

            card.createEl('div', {
                text: lvl.name,
                cls: 'nai-level-card-name',
            });

            card.createEl('div', {
                text: lvl.desc,
                cls: 'nai-level-card-desc',
            });

            card.addEventListener('click', async () => {
                if (isActive) return;
                await opts.onChange(lvl.id);
            });
        }

        return wrapper;
    }
}
