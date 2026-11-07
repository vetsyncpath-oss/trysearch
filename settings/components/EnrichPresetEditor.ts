// ============================================================================
//  settings/components/EnrichPresetEditor.ts
//
//  Editor для enrich-пресетов. По образцу DomainModuleEditor, но адаптирован
//  под структуру EnrichPresetConfig:
//    - Список всех пресетов (built-in + пользовательских)
//    - Каждый пресет: displayName, description, enable/disable toggle,
//      кнопка «Теги» (modal), кнопка «Свойства» (modal), textarea для
//      systemPromptSuffix, кнопка «Удалить» (только для пользовательских)
//    - Кнопка «+ Создать пресет» вверху
//
//  Built-in пресеты нельзя удалить (можно только disable + редактировать поля).
//  Пользовательские пресеты можно удалять полностью.
//
//  Сохранение идёт через setConfig callback, который должен:
//    1. Записать config в settings.enrichPresetConfig
//    2. Вызвать plugin.saveSettings()
//    3. Опционально перерисовать UI (для thumbnail-обновлений)
// ============================================================================

import {
    App, Modal, Notice,
    ButtonComponent, TextComponent, TextAreaComponent, ToggleComponent,
} from 'obsidian';
import type { EnrichPreset, EnrichPresetConfig } from '../../types';
// [HOTFIX P0-4] Импортируем DEFAULT_ENRICH_PRESETS для корректной проверки
// built-in пресетов. Раньше isBuiltinPreset() содержал hardcoded check только
// на 'нейтральный' — 4 из 5 built-in пресетов помечались CUSTOM и пользователь
// мог их удалить. EnrichPresets.ts экспортирует DEFAULT_ENRICH_PRESETS как
// value (не type-only), поэтому обычный import.
import { DEFAULT_ENRICH_PRESETS } from '../../enrich/EnrichPresets';

// [REFACTOR] getAllPresets и isBuiltinPreset ранее импортировались из '../../EnrichPresets'.
// Оригинальный SettingsBase.ts импортировал их:
//   import { getAllPresets, isBuiltinPreset } from '../EnrichPresets';
//
// Однако в некоторых версиях проекта EnrichPresets.ts может не экспортировать эти функции.
// Чтобы EnrichPresetEditor работал независимо, определяем их inline.
//
// Если в вашем EnrichPresets.ts эти функции ЕСТЬ — раскомментируйте импорт ниже
// и удалите локальные определения:
//
// import { getAllPresets, isBuiltinPreset } from '../../enrich/EnrichPresets';

/**
 * Returns all presets from the config (built-in + custom).
 * Equivalent to the original getAllPresets from EnrichPresets.ts.
 */
function getAllPresets(config: EnrichPresetConfig): EnrichPreset[] {
    return Object.values(config.presets);
}

/**
 * Checks if a preset id is built-in (cannot be deleted by user).
 *
 * [HOTFIX P0-4] Раньше возвращал true только для 'нейтральный' — hardcoded
 * single-id check. Но DEFAULT_ENRICH_PRESETS содержит 5 built-in пресетов:
 * нейтральный, неоплазия, дерматология, гематология, инфекции.
 * 4 пресета (неоплазия/дерматология/гематология/инфекции) помечались CUSTOM
 * → user мог их удалить через UI. normalizeEnrichPresetConfig восстановит
 * их при следующей загрузке settings, но в текущей сессии они исчезали из
 * UI (edit/delete), что создавало UX confusion и риск потери
 * пользовательских правок triggerTags/propertyKeys/systemPromptSuffix
 * для этих пресетов (т.к. они физически удалялись из config.presets).
 *
 * Fix: lookup в DEFAULT_ENRICH_PRESETS (source of truth для built-in списка).
 * Если в EnrichPresets.ts добавят новый built-in — он автоматически
 * получит protection без правок в этом файле.
 */
function isBuiltinPreset(id: string): boolean {
    return DEFAULT_ENRICH_PRESETS.some(p => p.id === id);
}

export interface EnrichPresetEditorOptions {
    /** Текущий config пресетов. */
    getConfig: () => EnrichPresetConfig;
    /** Сохранить config (вызывает plugin.saveSettings внутри). */
    setConfig: (config: EnrichPresetConfig) => Promise<void>;
    /** App instance — нужен для открытия модалок. */
    app: App;
    /** Опционально: callback для перерисовки родителя после структурных изменений
     *  (создание/удаление пресета). Если не передан — editor обновляет сам себя. */
    onRerender?: () => void;
}

export class EnrichPresetEditor {
    /**
     * Render полный editor для enrich presets в `parent`.
     */
    static render(parent: HTMLElement, opts: EnrichPresetEditorOptions): void {
        const config = opts.getConfig();

        // ── Header: счётчик + кнопка «Создать пресет» ───────
        const header = parent.createDiv({
            cls: 'nai-flex nai-items-center nai-justify-between',
            attr: { style: 'margin-bottom: 12px;' },
        });

        const allPresets = getAllPresets(config);
        const enabledCount = allPresets.filter(p => config.enabled[p.id] !== false).length;
        header.createEl('span', {
            text: `${allPresets.length} пресетов (${enabledCount} активно)`,
            attr: { style: 'color: var(--nai-color-text-faint); font-size: 11px;' },
        });

        new ButtonComponent(header)
            .setButtonText('+ Создать пресет')
            .setCta()
            .onClick(() => {
                EnrichPresetEditor.openCreateModal(opts);
            })
            .buttonEl.addClass('nai-btn', 'is-cta');

        // ── Список пресетов ──────────────────────────────────
        for (const preset of allPresets) {
            EnrichPresetEditor.renderPreset(parent, preset, config, opts);
        }

        // ── Footer hint ──────────────────────────────────────
        parent.createEl('p', {
            text: 'Built-in пресеты нельзя удалить (только отключить). Пользовательские пресеты можно удалять. Auto-select срабатывает по triggerTags в порядке: built-in → custom (алфавит id).',
            attr: {
                style: 'font-size: 10px; color: var(--nai-color-text-faint); margin-top: 12px; line-height: 1.5;',
            },
        });
    }

    // ───────────────────────────────────────────────────────────────────────
    //  Рендер одного пресета
    // ───────────────────────────────────────────────────────────────────────
    private static renderPreset(
        parent: HTMLElement,
        preset: EnrichPreset,
        config: EnrichPresetConfig,
        opts: EnrichPresetEditorOptions,
    ): void {
        const isBuiltin = isBuiltinPreset(preset.id);
        const isEnabled = config.enabled[preset.id] !== false;

        const moduleEl = parent.createDiv({ cls: 'nai-domain-module' });
        if (!isEnabled) {
            moduleEl.addClass('is-disabled');
            moduleEl.style.opacity = '0.5';
        }

        // ── Head: name + badges + toggle + delete ───────────
        const head = moduleEl.createDiv({ cls: 'nai-domain-module-head' });

        const nameWrap = head.createDiv();
        nameWrap.createEl('div', {
            text: preset.displayName,
            cls: 'nai-domain-module-name',
        });

        // Badges: BUILT-IN / CUSTOM / DEFAULT
        const badges = nameWrap.createDiv({
            cls: 'nai-flex',
            attr: { style: 'gap: 4px; margin-top: 2px;' },
        });
        badges.createEl('span', {
            text: isBuiltin ? 'BUILT-IN' : 'CUSTOM',
            cls: `nai-badge ${isBuiltin ? 'is-accent' : 'is-technical'}`,
            attr: { style: 'font-size: 8px;' },
        });
        if (config.defaultPresetId === preset.id) {
            badges.createEl('span', {
                text: 'DEFAULT',
                cls: 'nai-badge is-success',
                attr: { style: 'font-size: 8px;' },
            });
        }

        // Description
        if (preset.description) {
            nameWrap.createEl('div', {
                text: preset.description,
                attr: { style: 'font-size: 11px; color: var(--nai-color-text-faint); margin-top: 2px;' },
            });
        }

        // Trigger tags preview
        const tagsPreview = nameWrap.createDiv({
            attr: { style: 'margin-top: 4px;' },
        });
        tagsPreview.createEl('span', {
            text: 'Tags: ',
            attr: { style: 'font-size: 10px; color: var(--nai-color-text-faint);' },
        });
        if (preset.triggerTags.length === 0) {
            tagsPreview.createEl('span', {
                text: '(нет — нейтральный пресет)',
                attr: { style: 'font-size: 10px; color: var(--nai-color-text-faint); font-style: italic;' },
            });
        } else {
            for (const tag of preset.triggerTags.slice(0, 5)) {
                tagsPreview.createEl('code', {
                    text: `#${tag}`,
                    attr: { style: 'font-size: 10px; margin-right: 4px;' },
                });
            }
            if (preset.triggerTags.length > 5) {
                tagsPreview.createEl('span', {
                    text: ` +${preset.triggerTags.length - 5}`,
                    attr: { style: 'font-size: 10px; color: var(--nai-color-text-faint);' },
                });
            }
        }

        // Property keys preview
        const propsPreview = nameWrap.createDiv({
            attr: { style: 'margin-top: 4px;' },
        });
        propsPreview.createEl('span', {
            text: `Properties (${preset.propertyKeys.length}): `,
            attr: { style: 'font-size: 10px; color: var(--nai-color-text-faint);' },
        });
        if (preset.propertyKeys.length === 0) {
            propsPreview.createEl('span', {
                text: '(нет)',
                attr: { style: 'font-size: 10px; color: var(--nai-color-text-faint); font-style: italic;' },
            });
        } else {
            for (const key of preset.propertyKeys.slice(0, 4)) {
                propsPreview.createEl('code', {
                    text: key,
                    attr: { style: 'font-size: 10px; margin-right: 4px;' },
                });
            }
            if (preset.propertyKeys.length > 4) {
                propsPreview.createEl('span', {
                    text: ` +${preset.propertyKeys.length - 4}`,
                    attr: { style: 'font-size: 10px; color: var(--nai-color-text-faint);' },
                });
            }
        }

        // ── Controls (toggle + delete) ──────────────────────
        const ctrlWrap = head.createDiv({ cls: 'nai-flex nai-items-center nai-gap-2' });

        new ToggleComponent(ctrlWrap)
            .setValue(isEnabled)
            .setTooltip(isEnabled ? 'Отключить' : 'Включить')
            .onChange(async (v) => {
                config.enabled[preset.id] = v;
                await opts.setConfig(config);
                // Visual update without full re-render
                if (v) {
                    moduleEl.removeClass('is-disabled');
                    moduleEl.style.opacity = '';
                } else {
                    moduleEl.addClass('is-disabled');
                    moduleEl.style.opacity = '0.5';
                }
            });

        // Delete button — только для пользовательских
        // [HOTFIX P0-4] Двойная защита от удаления built-in пресета:
        //   1. Кнопка НЕ рендерится для built-in (isBuiltin check выше).
        //   2. Handler тоже проверяет isBuiltinPreset — defense-in-depth на
        //      случай если кнопка как-то отрендерилась (race с reload
        //      settings, programmatic click и т.п.).
        if (!isBuiltin) {
            new ButtonComponent(ctrlWrap)
                .setButtonText('Удалить')
                .setWarning()
                .setTooltip('Удалить пользовательский пресет без возможности восстановления')
                .onClick(async () => {
                    // [HOTFIX P0-4] Defense-in-depth: повторная проверка на built-in.
                    if (isBuiltinPreset(preset.id)) {
                        new Notice('Невозможно удалить встроенный пресет', 3000);
                        return;
                    }
                    if (!confirm(`Удалить пресет "${preset.displayName}"? Это действие необратимо.`)) return;
                    delete config.presets[preset.id];
                    delete config.enabled[preset.id];
                    // Если удалили default — fallback на первый built-in preset
                    // [HOTFIX P0-4] Раньше hardcoded 'нейтральный'. Если в
                    // DEFAULT_ENRICH_PRESETS первый элемент изменится (или
                    // 'нейтральный' будет удалён из built-in списка) — fallback
                    // оставался бы невалидным. Lookup через DEFAULT_ENRICH_PRESETS[0]
                    // автоматически следует source-of-truth. Фолбэк на 'нейтральный'
                    // оставлен как last-resort (если DEFAULT_ENRICH_PRESETS пустой —
                    // теоретически невозможно, но TypeScript happy).
                    if (config.defaultPresetId === preset.id) {
                        config.defaultPresetId = DEFAULT_ENRICH_PRESETS[0]?.id ?? 'нейтральный';
                    }
                    await opts.setConfig(config);
                    new Notice(`Пресет "${preset.displayName}" удалён`, 3000);
                    // Полная перерисовка — изменился список
                    if (opts.onRerender) {
                        opts.onRerender();
                    } else {
                        parent.empty();
                        EnrichPresetEditor.render(parent, opts);
                    }
                })
                .buttonEl.addClass('nai-btn', 'is-warning');
        }

        // Set as default
        if (config.defaultPresetId !== preset.id) {
            new ButtonComponent(ctrlWrap)
                .setButtonText('Сделать default')
                .setTooltip('Использовать как fallback, если auto-select не сработал')
                .onClick(async () => {
                    config.defaultPresetId = preset.id;
                    await opts.setConfig(config);
                    new Notice(`"${preset.displayName}" теперь default пресет`, 3000);
                    if (opts.onRerender) {
                        opts.onRerender();
                    } else {
                        parent.empty();
                        EnrichPresetEditor.render(parent, opts);
                    }
                })
                .buttonEl.addClass('nai-btn');
        }

        // ── Actions: Edit tags + Edit properties + Edit suffix ─
        const actions = moduleEl.createDiv({
            cls: 'nai-domain-module-actions',
            attr: { style: 'margin-top: 8px;' },
        });

        new ButtonComponent(actions)
            .setButtonText(`Теги (${preset.triggerTags.length})`)
            .onClick(() => {
                EnrichPresetEditor.openTagsModal(preset, config, opts);
            })
            .buttonEl.addClass('nai-btn');

        new ButtonComponent(actions)
            .setButtonText(`Свойства (${preset.propertyKeys.length})`)
            .onClick(() => {
                EnrichPresetEditor.openPropertiesModal(preset, config, opts);
            })
            .buttonEl.addClass('nai-btn');

        // ── System prompt suffix (textarea) ─────────────────
        moduleEl.createEl('div', {
            text: 'System prompt suffix (доменная специфика, добавляется к базовому enrich-промпту):',
            attr: { style: 'font-size: 11px; margin-top: 10px; color: var(--nai-color-text-faint);' },
        });

        const suffixTextarea = new TextAreaComponent(moduleEl);
        suffixTextarea.inputEl.addClass('nai-domain-module-prompt');
        suffixTextarea.setValue(preset.systemPromptSuffix || '');
        suffixTextarea.setPlaceholder('Напр.: Если речь о неоплазии, обязательно заполни: метастазирование, ИГХ, характер.');
        suffixTextarea.inputEl.rows = 3;

        suffixTextarea.onChange(async (v) => {
            preset.systemPromptSuffix = v.trim() || undefined;
            config.presets[preset.id] = preset;
            await opts.setConfig(config);
        });
    }

    // ───────────────────────────────────────────────────────────────────────
    //  Modal: редактирование тегов
    // ───────────────────────────────────────────────────────────────────────
    private static openTagsModal(
        preset: EnrichPreset,
        config: EnrichPresetConfig,
        opts: EnrichPresetEditorOptions,
    ): void {
        const modal = new Modal(opts.app);
        const { contentEl } = modal;
        modal.titleEl.setText(`Теги-триггеры: ${preset.displayName}`);

        contentEl.createEl('p', {
            text: 'Теги, разделённые запятой/точкой с запятой/новой строкой. Case-insensitive. Когда любой тег совпадает с тегами заметки — пресет активируется (auto-select). Пусто = нейтральный пресет (только как fallback).',
            attr: { style: 'font-size: 11px; color: var(--nai-color-text-faint); margin-bottom: 8px;' },
        });

        const textarea = contentEl.createEl('textarea');
        textarea.value = preset.triggerTags.join(', ');
        textarea.style.width = '100%';
        textarea.style.minHeight = '120px';
        textarea.style.fontFamily = 'var(--nai-font-mono)';
        textarea.style.fontSize = '12px';

        const btnRow = contentEl.createDiv({
            attr: { style: 'display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px;' },
        });
        btnRow.createEl('button', { text: 'Cancel' }).onclick = () => modal.close();
        const saveBtn = btnRow.createEl('button', { text: 'Save', cls: 'mod-cta' });
        saveBtn.onclick = async () => {
            const tags = textarea.value
                .split(/[,;\n]+/)
                .map(t => t.trim().toLowerCase())
                .filter(t => t.length > 0);
            const unique = [...new Set(tags)];
            preset.triggerTags = unique;
            config.presets[preset.id] = preset;
            await opts.setConfig(config);
            new Notice(`Теги для "${preset.displayName}" сохранены: ${unique.length}`, 3000);
            modal.close();
            // [P1.6] Перерисовка — caller должен передать onRerender, иначе UI
            // останется с устаревшим счётчиком тегов до следующего display().
            if (opts.onRerender) {
                opts.onRerender();
            }
        };
        modal.open();
    }

    // ───────────────────────────────────────────────────────────────────────
    //  Modal: редактирование списка property keys
    // ───────────────────────────────────────────────────────────────────────
    private static openPropertiesModal(
        preset: EnrichPreset,
        config: EnrichPresetConfig,
        opts: EnrichPresetEditorOptions,
    ): void {
        const modal = new Modal(opts.app);
        const { contentEl } = modal;
        modal.titleEl.setText(`Property keys: ${preset.displayName}`);

        contentEl.createEl('p', {
            text: 'Свойства (property keys), которые LLM должен заполнить для этого пресета. Один ключ на строку. Ключи сопоставляются с canonical properties из OntologyService (case-insensitive). Ключи из vault с другим регистром будут нормализованы.',
            attr: { style: 'font-size: 11px; color: var(--nai-color-text-faint); margin-bottom: 8px;' },
        });

        const textarea = contentEl.createEl('textarea');
        textarea.value = preset.propertyKeys.join('\n');
        textarea.style.width = '100%';
        textarea.style.minHeight = '180px';
        textarea.style.fontFamily = 'var(--nai-font-mono)';
        textarea.style.fontSize = '12px';

        const btnRow = contentEl.createDiv({
            attr: { style: 'display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px;' },
        });
        btnRow.createEl('button', { text: 'Cancel' }).onclick = () => modal.close();
        const saveBtn = btnRow.createEl('button', { text: 'Save', cls: 'mod-cta' });
        saveBtn.onclick = async () => {
            const keys = textarea.value
                .split(/[\n,]+/)
                .map(k => k.trim())
                .filter(k => k.length > 0);
            // Убираем дубликаты, сохраняем порядок
            const seen = new Set<string>();
            const unique: string[] = [];
            for (const k of keys) {
                const lower = k.toLowerCase();
                if (!seen.has(lower)) {
                    seen.add(lower);
                    unique.push(k);
                }
            }
            preset.propertyKeys = unique;
            config.presets[preset.id] = preset;
            await opts.setConfig(config);
            new Notice(`Свойства для "${preset.displayName}" сохранены: ${unique.length}`, 3000);
            modal.close();
            if (opts.onRerender) {
                opts.onRerender();
            }
        };
        modal.open();
    }

    // ───────────────────────────────────────────────────────────────────────
    //  Modal: создание нового пользовательского пресета
    // ───────────────────────────────────────────────────────────────────────
    private static openCreateModal(opts: EnrichPresetEditorOptions): void {
        const modal = new Modal(opts.app);
        const { contentEl } = modal;
        modal.titleEl.setText('Создать пресет');

        contentEl.createEl('p', {
            text: 'Пользовательский пресет участвует в auto-select наравне с built-in. После создания отредактируйте теги, свойства и system prompt suffix в основной панели.',
            attr: { style: 'font-size: 11px; color: var(--nai-color-text-faint); margin-bottom: 12px;' },
        });

        // ID field
        contentEl.createEl('label', {
            text: 'ID (уникальный идентификатор, lowercase, без пробелов — напр. "кардиология"):',
            attr: { style: 'display: block; font-size: 11px; margin-bottom: 4px;' },
        });
        const idInput = new TextComponent(contentEl);
        idInput.inputEl.style.width = '100%';
        idInput.inputEl.style.marginBottom = '12px';
        idInput.setPlaceholder('кардиология');

        // Display name
        contentEl.createEl('label', {
            text: 'Отображаемое имя:',
            attr: { style: 'display: block; font-size: 11px; margin-bottom: 4px;' },
        });
        const nameInput = new TextComponent(contentEl);
        nameInput.inputEl.style.width = '100%';
        nameInput.inputEl.style.marginBottom = '12px';
        nameInput.setPlaceholder('Кардиология');

        // Description
        contentEl.createEl('label', {
            text: 'Описание (опционально):',
            attr: { style: 'display: block; font-size: 11px; margin-bottom: 4px;' },
        });
        const descInput = new TextComponent(contentEl);
        descInput.inputEl.style.width = '100%';
        descInput.inputEl.style.marginBottom = '12px';
        descInput.setPlaceholder('Сердечно-сосудистые заболевания');

        const btnRow = contentEl.createDiv({
            attr: { style: 'display: flex; gap: 8px; justify-content: flex-end; margin-top: 12px;' },
        });
        btnRow.createEl('button', { text: 'Cancel' }).onclick = () => modal.close();
        const createBtn = btnRow.createEl('button', { text: 'Создать', cls: 'mod-cta' });
        createBtn.onclick = async () => {
            const config = opts.getConfig();
            const id = idInput.getValue().trim().toLowerCase().replace(/\s+/g, '_');
            const name = nameInput.getValue().trim();
            const desc = descInput.getValue().trim();

            // Validation
            if (!id) {
                new Notice('ID обязателен', 3000);
                return;
            }
            if (!/^[a-zа-я0-9_]+$/.test(id)) {
                new Notice('ID должен содержать только буквы (latin/cyrillic lowercase), цифры и _', 4000);
                return;
            }
            if (config.presets[id]) {
                new Notice(`Пресет с id "${id}" уже существует`, 3000);
                return;
            }
            if (!name) {
                new Notice('Отображаемое имя обязательно', 3000);
                return;
            }

            const newPreset: EnrichPreset = {
                id,
                displayName: name,
                description: desc,
                triggerTags: [],
                propertyKeys: [],
                systemPromptSuffix: undefined,
            };
            config.presets[id] = newPreset;
            config.enabled[id] = true;
            await opts.setConfig(config);
            new Notice(`Пресет "${name}" создан`, 3000);
            modal.close();
            if (opts.onRerender) {
                opts.onRerender();
            }
        };
        modal.open();
    }
}
