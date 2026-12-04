/**
 * ThematicBookBoostSection.ts
 *
 * [THEMATIC-UI] Полноценная секция для настройки thematic book boost:
 *   - Toggle enable/disable
 *   - [THEMATIC-V2 2026-09-11] ТРИ РАЗГРАНИЧЕННЫХ абсолютных слайдера:
 *     class-only (1.0–8.0), domain-only (1.0–8.0), both = domain+class (1.0–8.0)
 *   - [PRIORITY-V2] Подсекция «Приоритетный тег»: имена тегов (текст) + буст (1.0–3.0)
 *   - Per-class tag editors (drug, nosology, anatomy, laboratory, procedure, species, entity)
 *   - Raw JSON export/import (для power users)
 *   - Reset to defaults
 *
 * [THEMATIC-V2] Прежние относительные слайдеры (базовый множитель + domain 1.0–3.0
 * поверх базового) заменены абсолютными: каждый вид match — своё значение.
 * Показываются резолвнутые значения (resolveThematicBoostConfig) — на старом
 * data.json это в точности прежние эффективные бусты.
 *
 * Заменяет старый JSON textarea в ProviderSection (L1118-1138).
 */

import { Setting, Notice } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { Card, normalizeLevel } from './SettingsBase';
import {
    CLASS_TAG_MAPPING,
    getEffectiveClassTagMapping,
    THEMATIC_CLASS_BOOST_DEFAULT,
    THEMATIC_DOMAIN_BOOST_DEFAULT,
    THEMATIC_DOMAIN_CLASS_BOOST_DEFAULT,
    THEMATIC_BOOST_SLIDER_MAX,
    resolveThematicBoostConfig,
    computeThematicBoostByKind,
} from '../library/LibraryThematicTags';
import { resolveSearchEngineSettings, type SearchEngineSettings } from '../types/searchEngine';
import { PRIORITY_TAG_BOOST_DEFAULT, PRIORITY_TAG_NAMES_DEFAULT } from '../library/LibraryScoring';
import type { ConceptClass } from '../library/LibraryAliasDictionary';
import type { CacheAdmin } from '../library/LibraryRetrieverInterfaces';

// Display metadata for each class (label + description).
// [DOMAIN-BOOST / Этап 2] Descriptions обновлены после очистки CLASS_TAG_MAPPING.nosology
// (убраны специфичные подкатегории — онкология, дерматология, инфекции теперь через Domain boost).
const CLASS_META: Record<ConceptClass, { label: string; desc: string }> = {
    drug:        { label: 'Препараты (drug)',         desc: 'Фармакологические препараты, лекарства. Class-1 (isMain).' },
    nosology:    { label: 'Нозологии (nosology)',    desc: 'Болезни, патологические процессы. Class-1 (isMain). Общие pathology tags — специфичные подкатегории (онкология, дерматология) через Domain boost.' },
    entity:      { label: 'Сущности (entity)',       desc: 'Именованные сущности (Patnaik, MCT, WHO). Class-1 (isMain), но без domain mapping.' },
    anatomy:     { label: 'Анатомия (anatomy)',      desc: 'Анатомические структуры, органы. Class-2.' },
    procedure:   { label: 'Процедуры (procedure)',   desc: 'Методы, диагностические процедуры. Class-2.' },
    laboratory:  { label: 'Лабораторные (laboratory)', desc: 'Лабораторные показатели, анализы. Class-1 (isMain).' },
    species:     { label: 'Виды (species)',           desc: 'Виды животных (кошки, собаки). Class-3.' },
    subsubject:  { label: 'Субъекты (subsubject)',    desc: 'Аспекты (дозировка, лечение). Обычно без mapping.' },
    generic:     { label: 'Прочее (generic)',         desc: 'Прочие термины, не попавшие в другие классы. Без mapping.' },
};

/**
 * [DOMAIN-BOOST] Russian display names for English domain keys.
 * domainRegistry uses English keys (oncology, gastroenterology) — для русскоязычного
 * пользователя добавляем перевод в display name. Если перевода нет — показываем только key.
 */
const DOMAIN_DISPLAY_NAMES: Record<string, string> = {
    biochemistry:        'Биохимия',
    cardiology:          'Кардиология',
    dentistry:           'Стоматология',
    dermatology:         'Дерматология',
    endocrinology:       'Эндокринология',
    gastroenterology:    'Гастроэнтерология',
    hematology:          'Гематология',
    immunology:          'Иммунология',
    inflammation:        'Воспаление',
    metabolism:          'Обмен веществ',
    nephrology:          'Нефрология',
    neurology:           'Неврология',
    oncology:            'Онкология',
    ophthalmology:       'Офтальмология',
    orthopedics:         'Ортопедия',
    otology:             'Отология (ЛОР)',
    pulmonology:         'Пульмонология',
    reproduction:        'Репродуктология',
    surgery:             'Хирургия',
    therapy:             'Терапия',
    toxicology:          'Токсикология',
    visual_diagnostics:  'Визуальная диагностика',
};

/** Get display name for domain key — returns "Russian (english_key)" if translation available, else just key. */
function getDomainDisplayName(domainKey: string): string {
    const ru = DOMAIN_DISPLAY_NAMES[domainKey];
    return ru ? `${ru} (${domainKey})` : domainKey;
}

export class ThematicBookBoostSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: { activeTab: string; display: () => void; debouncedSave?: (delay?: number) => void },
    ) {}

    static readonly TAB = {
        id: 'thematic-boost',
        label: 'Тематический boost',
        icon: '🎯',
    };

    /** [ВОЛНА 16 / R-3] Группа searchEngine (капы переехали в эту секцию).
     * Паттерн ensureGroup из SearchEngineSection. */
    private ensureSearchEngineGroup(): SearchEngineSettings {
        const st = this.plugin.settings as { searchEngine?: SearchEngineSettings };
        if (!st.searchEngine) {
            st.searchEngine = resolveSearchEngineSettings(undefined);
        }
        return st.searchEngine;
    }

    render(el: HTMLElement): void {
        const s = this.plugin.settings;
        const level = normalizeLevel(s.settingsLevel);

        // [THEMATIC-V2] Резолвнутая конфигурация — те же значения, что видит
        // движок (resolveThematicBoostConfig): пока пользователь не тронул
        // новые слайдеры, показываются ВЫВЕДЕННЫЕ из legacy-полей значения.
        const tbc = resolveThematicBoostConfig(s, resolveSearchEngineSettings(s));

        Card.builder(el)
            .title('Тематический boost книг')
            .level('advanced')
            .currentLevel(level)
            .desc('Книги с тегами, соответствующими классу запроса (drug → фармакология, nosology → патология) или домену (мастоцитома → онкология), получают множитель к score. Это поднимает релевантные книги в результатах поиска. Class-based boost — общие категории; Domain-based boost — специфичные дисциплины (онкология, дерматология, гастроэнтерология, и т.д.). [THEMATIC-V2] Множители class / domain / domain+class — РАЗГРАНИЧЕНЫ: каждый задаётся независимо (абсолютное значение, слайдер до ×8.0); итог клэмпится капом «Кап итогового thematic-буста» — [ВОЛНА 16 / R-3] теперь в ЭТОЙ секции, ниже множителей (default ×10.0, [HOTFIX-12] верх диапазона).')
            .body(body => {
                // 1) Toggle: Enable/disable
                new Setting(body)
                    .setName('Включить тематический boost')
                    .setDesc('ВКЛ: книги с совпадающими тегами получают множитель к score. ВЫКЛ: все книги равны при поиске. [ВОЛНА 16 / R-2] При ВЫКЛ множители ниже дизейблятся (master-гейт cfg.enabled в resolveThematicBoostConfig).')
                    .addToggle(t => t
                        .setValue(s.thematicBookBoostEnabled ?? true)
                        .onChange(async v => {
                            s.thematicBookBoostEnabled = v;
                            await this.plugin.saveSettings();
                            // [ВОЛНА 16 / R-2] Множители дизейблятся при OFF —
                            // ре-ренд обновляет их состояние на месте.
                            this.tab.display();
                        }));

                // 2) [THEMATIC-V2 / HOTFIX-13] Slider: class-only boost —
                // ЕДИНСТВЕННЫЙ контрол (прежде слайдер + текстовое поле
                // дублировали друг друга — неудобно; шаг слайдера 0.1 покрывает
                // точные значения вроде 3.1).
                new Setting(body)
                    .setName('Буст по классу (class-only match)')
                    .setDesc(`АБСОЛЮТНЫЙ множитель для книг, где совпал только класс концепта (drug → фармакология, nosology → патология). ` +
                             `Прежние «базовый множитель» задавал и этот буст, и основу для domain/both — теперь независимы. ` +
                             `Default: ${THEMATIC_CLASS_BOOST_DEFAULT}. Предел слайдера: ×${THEMATIC_BOOST_SLIDER_MAX} (шаг 0.1 — точные значения вроде 3.1 доступны).`)
                    .addSlider(slider => {
                        slider
                            .setLimits(1.0, THEMATIC_BOOST_SLIDER_MAX, 0.1)
                            .setValue(tbc.classBoost)
                            .setDynamicTooltip()
                            .setDisabled(s.thematicBookBoostEnabled === false) // [ВОЛНА 16 / R-2]
                            .onChange(async v => {
                                s.thematicClassBoostMultiplier = v;
                                await this.plugin.saveSettings();
                                refreshEffectiveSummary();
                            });
                    });

                // 3) Divider
                body.createEl('hr', { cls: 'thematic-divider' });

                // 4) Per-class tag editors
                body.createEl('h4', { text: 'Теги по классам концептов (class-based boost)' });
                const tagsDesc = body.createEl('p', { cls: 'setting-item-description' });
                tagsDesc.setText(
                    'Class-based boost — общие категории (drug→фармакология, anatomy→анатомия). ' +
                    'Теги разделяются запятыми, регистронезависимы. Пустое поле = использовать default. ' +
                    'Соответствие: точное совпадение или path-сегмент (например, тег "фармакология" матчит "фармакология/ветеринарная"). ' +
                    'Внимание: специфичные подкатегории (онкология, дерматология, инфекции) перенесены в Domain boost ниже.'
                );

                const effectiveMapping = getEffectiveClassTagMapping(s.customClassTagMapping);

                // Render editor for each class
                const classOrder: ConceptClass[] = ['drug', 'nosology', 'entity', 'anatomy', 'laboratory', 'procedure', 'species', 'subsubject', 'generic'];
                for (const cls of classOrder) {
                    this.renderClassTagEditor(body, cls, effectiveMapping[cls] ?? []);
                }

                // 5) Divider
                body.createEl('hr', { cls: 'thematic-divider' });

                // 6) Reset buttons (class-based only — domain reset is separate)
                new Setting(body)
                    .setName('Сбросить class tags')
                    .setDesc('Вернуть все class-based теги к значениям по умолчанию из CLASS_TAG_MAPPING.')
                    .addButton(b => b
                        .setButtonText('Сбросить class tags')
                        .setWarning()
                        .onClick(async () => {
                            s.customClassTagMapping = undefined;
                            await this.plugin.saveSettings();
                            new Notice('✓ Class tags сброшены к default');
                            this.tab.display();
                        }));

                // 7) Raw JSON for class-based mapping (advanced)
                const jsonDetails = body.createEl('details', { cls: 'thematic-json-details' });
                jsonDetails.createEl('summary', { text: '📦 Class-based JSON (экспорт/импорт)' });

                const jsonDesc = jsonDetails.createEl('p', { cls: 'setting-item-description' });
                jsonDesc.setText(
                    'Прямой доступ к JSON-конфигурации для power users. ' +
                    'Формат: {"drug":["фармакология","pharmacology","препараты"], "nosology":["патология","pathology"]}. ' +
                    'Запись для класса полностью заменяет default (не дополняет). ' +
                    'Классы без записи используют default из CLASS_TAG_MAPPING. ' +
                    'Внимание: специфичные подкатегории (онкология, дерматология, инфекции) теперь покрываются через Domain-based boost ниже — не добавляйте их в class-based mapping.'
                );

                const jsonSetting = new Setting(jsonDetails)
                    .setName('JSON конфигурация (class-based)')
                    .setDesc('Редактируйте JSON напрямую. Изменения применяются при потере фокуса.')
                    .addTextArea(text => {
                        text
                            .setPlaceholder('{"drug":["фармакология","pharmacology"],"nosology":["патология","pathology"]}')
                            .setValue(s.customClassTagMapping ? JSON.stringify(s.customClassTagMapping, null, 2) : '');
                        text.inputEl.rows = 10;
                        text.inputEl.style.width = '100%';
                        text.inputEl.style.fontFamily = 'monospace';
                        text.onChange(async v => {
                            try {
                                const parsed = v.trim() ? JSON.parse(v) : undefined;
                                s.customClassTagMapping = parsed;
                                await this.plugin.saveSettings();
                                new Notice('✓ Class JSON сохранён');
                            } catch (e) {
                                // Invalid JSON — don't save, user will see error
                                new Notice('⚠️ Неверный JSON — изменения не сохранены. Проверьте синтаксис (запятые, кавычки, скобки).', 5000);
                            }
                        });
                    });

                // Export/Import buttons (class-based)
                new Setting(jsonDetails)
                    .setName('Экспорт / Импорт (class-based)')
                    .addButton(b => b
                        .setButtonText('📋 Копировать JSON')
                        .onClick(async () => {
                            const json = JSON.stringify(s.customClassTagMapping ?? {}, null, 2);
                            await navigator.clipboard.writeText(json);
                            new Notice('✓ Class JSON скопирован в буфер обмена');
                        }))
                    .addButton(b => b
                        .setButtonText('📥 Вставить из буфера')
                        .onClick(async () => {
                            try {
                                const text = await navigator.clipboard.readText();
                                const parsed = JSON.parse(text);
                                s.customClassTagMapping = parsed;
                                await this.plugin.saveSettings();
                                new Notice('✓ Class JSON импортирован из буфера');
                                this.tab.display();
                            } catch (e) {
                                new Notice('⚠️ Ошибка: неверный JSON в буфере обмена', 5000);
                            }
                        }))
                    .addButton(b => b
                        .setButtonText('🔄 Сбросить к default')
                        .setWarning()
                        .onClick(async () => {
                            s.customClassTagMapping = undefined;
                            await this.plugin.saveSettings();
                            new Notice('✓ Сброшено к default mapping');
                            this.tab.display();
                        }));

                // ════════════════════════════════════════════════════════════════
                // [DOMAIN-BOOST] Section — domain-based thematic boost composition.
                // ════════════════════════════════════════════════════════════════
                body.createEl('hr', { cls: 'thematic-divider' });

                body.createEl('h4', { text: 'Domain-based boost' });
                const domainIntro = body.createEl('p', { cls: 'setting-item-description' });
                domainIntro.setText(
                    'Когда mainConcept имеет domain (например, мастоцитома → domain=онкология), ' +
                    'книги с тегами этого домена получают дополнительный boost. ' +
                    'Это более специфичный сигнал, чем class-based boost: domain явно приписан ' +
                    'термину в medical-translations.json (_domains секция), тогда как class ' +
                    'выводится из морфологии и может ошибаться для неизвестных терминов.'
                );

                // Composition table description
                const compositionDesc = body.createEl('p', { cls: 'setting-item-description' });
                compositionDesc.setText(
                    '[THEMATIC-V2] Разграничение множителей — АБСОЛЮТНЫЕ значения (не поверх базового): ' +
                    'class-only → «Буст по классу» (выше в карточке) · ' +
                    'domain-only → «Буст по домену» (ниже) · ' +
                    'both match → «Буст по домену + классу» (наивысший confidence). ' +
                    'Дефолты: ×2.0 / ×2.5 / ×3.0 (совпадают с прежней относительной моделью при базовом ×2.0). ' +
                    'Итог клэмпится капом domainBoostCap — [ВОЛНА 16 / R-3] слайдер «Кап итогового ' +
                    'thematic-буста» ниже в этой карточке ([HOTFIX-12] default ×10.0 — верх диапазона, ' +
                    'по умолчанию НЕ срезает слайдеры; одноразовая миграция запечатлённых 3.0/6.0 — ' +
                    'см. сводку «эффективных» значений ниже).'
                );

                // Toggle: Enable domain boost
                new Setting(body)
                    .setName('Включить domain boost')
                    .setDesc('ВКЛ: учитываются совпадения по домену и классу. ВЫКЛ: используется только class boost; доменные множители не применяются.')
                    .addToggle(t => t
                        .setValue(s.domainBookBoostEnabled ?? true)
                        .onChange(async v => {
                            s.domainBookBoostEnabled = v;
                            await this.plugin.saveSettings();
                            this.tab.display(); // [ВОЛНА 16 / R-2] ре-ренд домен-слайдера
                        }));

                // [THEMATIC-V2 / HOTFIX-13] Slider: domain-only boost —
                // АБСОЛЮТНЫЙ. ЕДИНСТВЕННЫЙ контрол (без текстового дубля).
                new Setting(body)
                    .setName('Буст по домену (domain-only match)')
                    .setDesc(`АБСОЛЮТНЫЙ множитель для книг, где совпал только домен запроса (мастоцитома → онкология), а класс — нет. ` +
                             `Default: ${THEMATIC_DOMAIN_BOOST_DEFAULT}. Предел слайдера: ×${THEMATIC_BOOST_SLIDER_MAX} (шаг 0.1).`)
                    .addSlider(slider => {
                        slider
                            .setLimits(1.0, THEMATIC_BOOST_SLIDER_MAX, 0.1)
                            .setValue(tbc.domainBoost)
                            .setDynamicTooltip()
                            .setDisabled(s.thematicBookBoostEnabled === false
                                || s.domainBookBoostEnabled === false) // [ВОЛНА 16 / R-2]
                            .onChange(async v => {
                                s.thematicDomainBoostMultiplier = v;
                                await this.plugin.saveSettings();
                                refreshEffectiveSummary();
                            });
                    });

                // [THEMATIC-V2 / HOTFIX-13] Slider: both (domain + class) boost —
                // АБСОЛЮТНЫЙ. ЕДИНСТВЕННЫЙ контрол (без текстового дубля).
                new Setting(body)
                    .setName('Буст по домену + классу (both match)')
                    .setDesc(`АБСОЛЮТНЫЙ множитель, когда ОБА сигнала совпали (наивысший confidence — ортогональные сигналы сошлись). ` +
                             `Default: ${THEMATIC_DOMAIN_CLASS_BOOST_DEFAULT}. Предел слайдера: ×${THEMATIC_BOOST_SLIDER_MAX} (шаг 0.1).`)
                    .addSlider(slider => {
                        slider
                            .setLimits(1.0, THEMATIC_BOOST_SLIDER_MAX, 0.1)
                            .setValue(tbc.bothBoost)
                            .setDynamicTooltip()
                            .setDisabled(s.thematicBookBoostEnabled === false || s.domainBookBoostEnabled === false)
                            .onChange(async v => {
                                s.thematicDomainClassBoostMultiplier = v;
                                await this.plugin.saveSettings();
                                refreshEffectiveSummary();
                            });
                    });

                // [ВОЛНА 16 / R-3 + R-4] Кап итогового thematic-буста —
                // переехал из секции «Поисковый движок» (одна формула — одна
                // карточка) и разъединён с «доменным» флагом: гейт капа —
                // отдельное поле thematicCapEnabled (дефолт ON), а не
                // domainPriorityMode (settings-overlap §5.2/F-3: OFF домена
                // снимал потолок и с CLASS-буста). Гейт читается движком в
                // LibraryThematicTags.resolveThematicBoostConfig.
                const se16 = resolveSearchEngineSettings(s);
                new Setting(body)
                    .setName('Кап thematic-буста (thematicCapEnabled)')
                    .setDesc('ВКЛ: итоговый множитель (class/domain/both) клэмпится сверху капом «Кап итогового thematic-буста» (ниже). ВЫКЛ: потолок не применяется — множители действуют как заданы. [ВОЛНА 16 / R-4] Прежде гейтом был флаг «Domain = буст + тег» (секция «Поисковый движок») — OFF домена молча снимал потолок и с CLASS-буста.')
                    .addToggle(t => t
                        .setValue(se16.thematicCapEnabled !== false)
                        .onChange(async v => {
                            this.ensureSearchEngineGroup().thematicCapEnabled = v;
                            await this.plugin.saveSettings();
                            refreshEffectiveSummary();
                            this.tab.display();
                        }));
                new Setting(body)
                    .setName('Кап итогового thematic-буста (domainBoostCap)')
                    .setDesc(`Потолок итогового множителя ЛЮБОГО вида (class-only, domain-only, both). [HOTFIX-12] Default ×10.0 (верх диапазона) — по умолчанию НЕ срезает слайдеры: предел задают сами слайдеры (до ×${THEMATIC_BOOST_SLIDER_MAX}), кап — ОПЦИОНАЛЬНЫЙ ручной потолок; запечатлённые старые дефолты (3.0/6.0) мигрируются к 10.0. Действует при ВКЛ «Кап thematic-буста» (выше). [ВОЛНА 16 / R-3] Переехал из секции «Поисковый движок».`)
                    .addSlider(slider => {
                        slider
                            .setLimits(1.0, 10.0, 0.1)
                            .setValue(se16.domainBoostCap)
                            .setDynamicTooltip()
                            .setDisabled(se16.thematicCapEnabled === false) // [ВОЛНА 16 / R-2]
                            .onChange(async v => {
                                this.ensureSearchEngineGroup().domainBoostCap = v;
                                await this.plugin.saveSettings();
                                refreshEffectiveSummary();
                            });
                    });

                // [HOTFIX-12 / DEAD-SETTINGS] Живая сводка ЭФФЕКТИВНЫХ (после капа)
                // значений + предупреждение, когда кап срезает слайдер. Причина:
                // запечатлённый в data.json кап 3.0/6.0 молча замораживал слайдеры —
                // «настройки по факту мертвы». Сводка показывает ровно то, что видит
                // движок (resolveThematicBoostConfig + computeThematicBoostByKind).
                const effectiveSummary = body.createEl('p', { cls: 'setting-item-description' });
                const refreshEffectiveSummary = () => {
                    const live = resolveThematicBoostConfig(s, resolveSearchEngineSettings(s));
                    const effClass = computeThematicBoostByKind(live, 'class');
                    const effDomain = computeThematicBoostByKind(live, 'domain');
                    const effBoth = computeThematicBoostByKind(live, 'both');
                    const clamped = live.enabled && (effClass < live.classBoost
                        || (live.domainEnabled && effDomain < live.domainBoost)
                        || (live.domainEnabled && effBoth < live.bothBoost));
                    effectiveSummary.setText(
                        'Эффективные множители (как их видит движок, с капом ' +
                        (live.capEnabled ? `×${live.cap}` : 'выкл') + '): ' +
                        `class ×${effClass.toFixed(1)} · domain ×${effDomain.toFixed(1)} · both ×${effBoth.toFixed(1)}. ` +
                        'При совпадении и класса, и домена применяется отдельный множитель both; class к нему не добавляется. ' +
                        'Множители влияют на оценку внутри уровня подтверждённости, но не обходят приоритет более полного совпадения. ' +
                        (clamped
                            ? '⚠ КАП СРЕЗАЕТ СЛАЙДЕР(Ы): подними «Кап итогового thematic-буста» в этой секции (default ×10.0), ' +
                              'иначе установленное значение не применяется.'
                            : 'Слайдеры применяются без ограничений.'));
                    effectiveSummary.style.color = clamped ? 'var(--text-warning, #e0a800)' : '';
                };
                refreshEffectiveSummary();

                // ════════════════════════════════════════════════════════════════
                // [PRIORITY-V2 / запрос пользователя 2026-09-11] Приоритетный тег:
                // настраиваемое ИМЯ тега + собственный буст (прежде — hardcoded
                // {приоритет, priority} + ×1.25, замороженные капом 1.3).
                // ════════════════════════════════════════════════════════════════
                body.createEl('hr', { cls: 'thematic-divider' });
                body.createEl('h4', { text: 'Приоритетный тег (ручной приоритет)' });
                const priorityIntro = body.createEl('p', { cls: 'setting-item-description' });
                priorityIntro.setText(
                    'Ручной приоритет: тег во frontmatter outline-заметки книги (H1) или маркер #тег в строке заголовка главы (H2) ' +
                    'даёт множитель к score + bypass L0-очереди пирамиды. ' +
                    'Имена тегов и буст — настраиваются; кап буста — слайдер «Кап приоритетного тега» ниже ([ВОЛНА 16 / R-3] переехал в эту подсекцию; [HOTFIX-12] default ×3.0 — верх диапазона, не срезает слайдер). ' +
                    'Тумблер канала — «Теги #приоритет» во вкладке «Поисковый движок» (флаг priorityTags): при ВЫКЛ вся подсекция дизейблится [ВОЛНА 16 / R-2].'
                );

                // [ВОЛНА 16 / R-2] Вся подсекция дизейблится при выключенном
                // канале priorityTags (флаг «Теги #приоритет» — вкладка
                // «Поисковый движок»; collector: буст = priorityTags ? slider : 1).
                const priorityChannelOff = resolveSearchEngineSettings(s).priorityTags !== true;
                // Имена приоритетных тегов (строка через запятую)
                new Setting(body)
                    .setName('Имена приоритетных тегов')
                    .setDesc(`Теги через запятую, регистронезависимо (например «важно, must-read»). ` +
                             `Пусто = default: «${PRIORITY_TAG_NAMES_DEFAULT}».`)
                    .addText(text => {
                        text
                            .setPlaceholder(PRIORITY_TAG_NAMES_DEFAULT)
                            .setValue(String(s.priorityTagNames ?? '').trim() || '');
                        text.inputEl.style.width = '100%';
                        text.setDisabled(priorityChannelOff); // [ВОЛНА 16 / R-2]
                        text.onChange(async v => {
                            const trimmed = v.trim();
                            if (trimmed.length === 0) {
                                s.priorityTagNames = undefined;
                            } else {
                                s.priorityTagNames = trimmed;
                            }
                            await this.plugin.saveSettings();
                        });
                    });

                // Буст приоритетного тега — ЕДИНСТВЕННЫЙ контрол (слайдер,
                // шаг 0.05 — точные значения доступны; текстовый дубль убран).
                new Setting(body)
                    .setName('Буст приоритетного тега')
                    .setDesc(`Множитель к score для книг/глав с приоритетным тегом. ` +
                             `Default: ×${PRIORITY_TAG_BOOST_DEFAULT} (прежнее захардкоженное значение). ` +
                             `Клэмпится сверху капом priorityTagCap — слайдер ниже ([ВОЛНА 16 / R-3] переехал из секции «Поисковый движок»).`)
                    .addSlider(slider => {
                        slider
                            .setLimits(1.0, 3.0, 0.05)
                            .setValue(typeof s.priorityTagBoost === 'number' ? s.priorityTagBoost : PRIORITY_TAG_BOOST_DEFAULT)
                            .setDynamicTooltip()
                            .setDisabled(priorityChannelOff) // [ВОЛНА 16 / R-2]
                            .onChange(async v => {
                                s.priorityTagBoost = v;
                                await this.plugin.saveSettings();
                            });
                    });

                // [ВОЛНА 16 / R-3] Кап приоритетного тега — к своему бусту
                // (одна формула — одна карточка; формула: max(1, min(буст, кап))).
                new Setting(body)
                    .setName('Кап приоритетного тега (priorityTagCap)')
                    .setDesc(`Потолок буста для книг/глав с приоритетным тегом ([HOTFIX-12] default ×3.0 — верх диапазона, по умолчанию не срезает слайдер буста; запечатлённые старые дефолты 1.3/2.0 мигрируются к 3.0). Действует при ВКЛ канала «Теги #приоритет» (вкладка «Поисковый движок»).`)
                    .addSlider(slider => {
                        slider
                            .setLimits(1.0, 3.0, 0.05)
                            .setValue(resolveSearchEngineSettings(s).priorityTagCap)
                            .setDynamicTooltip()
                            .setDisabled(priorityChannelOff) // [ВОЛНА 16 / R-2]
                            .onChange(async v => {
                                this.ensureSearchEngineGroup().priorityTagCap = v;
                                await this.plugin.saveSettings();
                            });
                    });

                // Per-domain tag editors
                body.createEl('h4', { text: 'Теги по доменам (domain-based boost)' });
                const domainsDesc = body.createEl('p', { cls: 'setting-item-description' });
                domainsDesc.setText(
                    'Domain-based boost — специфичные медицинские дисциплины (онкология, гастроэнтерология, кардиология, и т.д.). ' +
                    'Теги берутся из _domains секции medical-translations.json. ' +
                    'Override полностью заменяет default (не дополняет). ' +
                    '⚠️ Внимание: изменение также влияет на body search scope — какие .translations.md файлы сканируются при domain-scoped fallback. Cache инвалидируется автоматически. ' +
                    'Пустое поле = использовать default из JSON.'
                );

                // [DOMAIN-BOOST] Per-domain tag editors.
                // aliasState is loaded lazily (on first gather() call), so on a fresh
                // plugin load it may still be empty when settings open. We render a
                // loading placeholder, then async-trigger ensureAliasStateLoaded()
                // and re-render the domain list once it's ready.
                const domainsContainer = body.createEl('div', { cls: 'thematic-domains-container' });

                const renderDomainEditors = () => {
                    domainsContainer.empty();
                    const aliasState = this.plugin.libraryRetriever?.getAliasState();
                    const domainRegistry: Map<string, { tags: string[]; chapterPatterns: string[]; description?: string }> | undefined =
                        aliasState?.domainRegistry;

                    if (domainRegistry && domainRegistry.size > 0) {
                        const sortedDomains: string[] = Array.from(domainRegistry.keys() as Iterable<string>).sort();
                        const countText = domainsContainer.createEl('p', { cls: 'setting-item-description' });
                        countText.setText(
                            `Загружено доменов: ${sortedDomains.length} (из _domains секции medical-translations.json). ` +
                            `Каждый домен — отдельная медицинская дисциплина со своим набором тегов.`
                        );
                        for (const domainKey of sortedDomains) {
                            this.renderDomainTagEditor(domainsContainer, domainKey, domainRegistry);
                        }
                    } else {
                        const warn = domainsContainer.createEl('p', { cls: 'setting-item-description' });
                        warn.style.color = 'var(--text-warning)';
                        warn.setText(
                            '⚠️ Domain registry пуст. ' +
                            'Возможные причины: medical-translations.json не загружен, отсутствует _domains секция, или файл невалиден. ' +
                            'Перезапустите плагин или проверьте файл.'
                        );
                    }
                };

                // Try synchronous render first (fast path: aliasState already loaded)
                renderDomainEditors();

                // If registry was empty, attempt async load and re-render
                const aliasStateNow = this.plugin.libraryRetriever?.getAliasState();
                const registryNow = aliasStateNow?.domainRegistry;
                if (!registryNow || registryNow.size === 0) {
                    const loadingNotice = domainsContainer.createEl('p', { cls: 'setting-item-description' });
                    loadingNotice.setText('⏳ Загружается medical-translations.json (первый opening Settings после старта плагина)…');

                    const lr: CacheAdmin = this.plugin.libraryRetriever;  // [Э3.3 / 3.x] сегрегация + R-3
                    if (lr && typeof lr.ensureAliasStateLoaded === 'function') {
                        lr.ensureAliasStateLoaded()
                            .then(() => {
                                // Re-render with populated registry.
                                // Use tab.display() to refresh entire section (safe + idempotent).
                                try { this.tab.display(); }
                                catch (e) { console.warn('[ThematicBookBoostSection] re-render after alias load failed:', e); }
                            })
                            .catch(e => {
                                console.warn('[ThematicBookBoostSection] ensureAliasStateLoaded failed:', e);
                                loadingNotice.setText(
                                    '⚠️ Не удалось загрузить medical-translations.json. ' +
                                    'Проверьте консоль (Ctrl+Shift+I) для деталей. ' +
                                    'Убедитесь, что файл существует в папке плагина и валиден (без синтаксических ошибок JSON).'
                                );
                            });
                    } else {
                        loadingNotice.setText(
                            '⚠️ LibraryRetriever не инициализирован. ' +
                            'Перезапустите Obsidian (Cmd/Ctrl+R не помогает — нужно полностью закрыть и открыть).'
                        );
                    }
                }

                // Reset domain tags button
                new Setting(body)
                    .setName('Сбросить domain tags')
                    .setDesc('Вернуть все domain-based теги к значениям из _domains секции medical-translations.json.')
                    .addButton(b => b
                        .setButtonText('Сбросить domain tags')
                        .setWarning()
                        .onClick(async () => {
                            s.customDomainTagMapping = undefined;
                            await this.plugin.saveSettings();
                            await this.invalidateDomainCache();
                            new Notice('✓ Domain overrides сброшены');
                            this.tab.display();
                        }));

                // Domain raw JSON (advanced)
                const domainJsonDetails = body.createEl('details', { cls: 'thematic-json-details' });
                domainJsonDetails.createEl('summary', { text: '📦 Domain JSON (экспорт/импорт)' });

                const domainJsonDesc = domainJsonDetails.createEl('p', { cls: 'setting-item-description' });
                domainJsonDesc.setText(
                    'Прямой доступ к JSON-конфигурации domain tags для power users. ' +
                    'Формат: {"oncology":["онкология","oncology","neoplastic","tumor"],"gastroenterology":["гастроэнтерология","gastrointestinal"]}. ' +
                    'Ключи — английские имена доменов (oncology, gastroenterology — см. _domains секцию в JSON). ' +
                    'Запись для домена полностью заменяет default (не дополняет). ' +
                    'Домены без записи используют default из JSON.'
                );

                new Setting(domainJsonDetails)
                    .setName('JSON конфигурация domain tags')
                    .setDesc('Редактируйте JSON напрямую. Изменения применяются при потере фокуса. Cache инвалидируется автоматически.')
                    .addTextArea(text => {
                        text
                            .setPlaceholder('{"oncology":["онкология","oncology"]}')
                            .setValue(s.customDomainTagMapping ? JSON.stringify(s.customDomainTagMapping, null, 2) : '');
                        text.inputEl.rows = 10;
                        text.inputEl.style.width = '100%';
                        text.inputEl.style.fontFamily = 'monospace';
                        text.onChange(async v => {
                            try {
                                const parsed = v.trim() ? JSON.parse(v) : undefined;
                                s.customDomainTagMapping = parsed;
                                await this.plugin.saveSettings();
                                await this.invalidateDomainCache();
                                new Notice('✓ Domain JSON сохранён, cache перестроен');
                            } catch (e) {
                                new Notice('⚠️ Неверный JSON — изменения не сохранены. Проверьте синтаксис (запятые, кавычки, скобки).', 5000);
                            }
                        });
                    });

                // Export/Import buttons (domain)
                new Setting(domainJsonDetails)
                    .setName('Экспорт / Импорт (domain)')
                    .addButton(b => b
                        .setButtonText('📋 Копировать JSON')
                        .onClick(async () => {
                            const json = JSON.stringify(s.customDomainTagMapping ?? {}, null, 2);
                            await navigator.clipboard.writeText(json);
                            new Notice('✓ Domain JSON скопирован в буфер обмена');
                        }))
                    .addButton(b => b
                        .setButtonText('📥 Вставить из буфера')
                        .onClick(async () => {
                            try {
                                const text = await navigator.clipboard.readText();
                                const parsed = JSON.parse(text);
                                s.customDomainTagMapping = parsed;
                                await this.plugin.saveSettings();
                                await this.invalidateDomainCache();
                                new Notice('✓ Domain JSON импортирован из буфера');
                                this.tab.display();
                            } catch (e) {
                                new Notice('⚠️ Ошибка: неверный JSON в буфере обмена', 5000);
                            }
                        }));
            })
            .build();
    }

    /**
     * Render a per-class tag editor with:
     *   - Class name + description
     *   - Current tags (comma-separated, editable text)
     *   - Reset to default button (if class has defaults)
     */
    private renderClassTagEditor(
        body: HTMLElement,
        cls: ConceptClass,
        currentTags: string[],
    ): void {
        const s = this.plugin.settings;
        const meta = CLASS_META[cls];
        const defaultTags = CLASS_TAG_MAPPING[cls] ?? [];
        const isCustom = !!s.customClassTagMapping && !!s.customClassTagMapping[cls];

        new Setting(body)
            .setName(meta.label)
            .setDesc(`${meta.desc} · ${isCustom ? `кастомные (${currentTags.length} тегов)` : defaultTags.length > 0 ? `default (${defaultTags.length} тегов)` : 'нет тегов'}`)
            .addTextArea(text => {
                text
                    .setPlaceholder(defaultTags.length > 0 ? defaultTags.join(', ') : '(нет тегов — введите через запятую)')
                    .setValue(currentTags.join(', '));
                text.inputEl.rows = 3;
                text.inputEl.style.width = '100%';
                text.onChange(async v => {
                    // Parse comma-separated tags
                    const tags = v
                        .split(',')
                        .map(t => t.trim())
                        .filter(t => t.length > 0);

                    // Save to customClassTagMapping
                    if (!s.customClassTagMapping) s.customClassTagMapping = {};
                    if (tags.length > 0) {
                        s.customClassTagMapping[cls] = tags;
                    } else {
                        // Empty = remove override, use default
                        delete s.customClassTagMapping[cls];
                        // If mapping is empty, set to undefined to use defaults
                        if (Object.keys(s.customClassTagMapping).length === 0) {
                            s.customClassTagMapping = undefined;
                        }
                    }
                    await this.plugin.saveSettings();
                });
            })
            .addExtraButton(btn => {
                btn
                    .setIcon('rotate-ccw')
                    .setTooltip(isCustom ? 'Сбросить к default' : 'Уже используется default — сброс не требуется')
                    .onClick(async () => {
                        if (s.customClassTagMapping) {
                            delete s.customClassTagMapping[cls];
                            if (Object.keys(s.customClassTagMapping).length === 0) {
                                s.customClassTagMapping = undefined;
                            }
                            await this.plugin.saveSettings();
                            new Notice(`✓ ${meta.label} сброшен к default`);
                            this.tab.display();
                        }
                    });
                // Disable button if no custom override
                if (!isCustom) {
                    btn.setDisabled(true);
                }
            });
    }

    /**
     * [DOMAIN-BOOST] Render a per-domain tag editor with:
     *   - Domain key (name) + description from registry
     *   - Current effective tags (comma-separated, editable text)
     *   - Default tags from domainRegistry (shown in placeholder + description)
     *   - Chapter patterns (informational, not editable here — see JSON editor)
     *   - Reset to default button (if user has custom override for this domain)
     *
     * Side effects:
     *   - On text change: writes to s.customDomainTagMapping[domainKey]
     *     (REPLACE semantics — same as class-based mapping)
     *   - On reset: deletes s.customDomainTagMapping[domainKey]
     *   - Both call invalidateDomainCache() to rebuild domainChaptersCache
     *     (this also affects body search scope — see LibraryRetriever.buildDomainChaptersCache).
     */
    private renderDomainTagEditor(
        body: HTMLElement,
        domainKey: string,
        domainRegistry: Map<string, { tags: string[]; chapterPatterns: string[]; description?: string }>,
    ): void {
        const s = this.plugin.settings;
        const def = domainRegistry.get(domainKey);
        const defaultTags = def?.tags ?? [];
        const chapterPatterns = def?.chapterPatterns ?? [];
        const description = def?.description;
        const isCustom = !!s.customDomainTagMapping && !!s.customDomainTagMapping[domainKey];
        const currentTags = isCustom ? s.customDomainTagMapping![domainKey] : defaultTags;

        // Build description: meta + default tags + chapter patterns (truncated).
        // Shows whether current tags are custom or default.
        const descParts: string[] = [];
        if (description) descParts.push(description);
        if (defaultTags.length > 0) {
            descParts.push(`default: [${defaultTags.join(', ')}]`);
        } else {
            descParts.push('default: (пусто)');
        }
        if (chapterPatterns.length > 0) {
            const patternsPreview = chapterPatterns.slice(0, 3).join(', ');
            const more = chapterPatterns.length > 3 ? '…' : '';
            descParts.push(`patterns: ${patternsPreview}${more}`);
        }
        descParts.push(isCustom ? 'кастомные' : 'default');
        const fullDesc = descParts.join(' · ');

        new Setting(body)
            .setName(getDomainDisplayName(domainKey))
            .setDesc(fullDesc)
            .addTextArea(text => {
                text
                    .setPlaceholder(defaultTags.length > 0 ? defaultTags.join(', ') : '(нет тегов — введите через запятую)')
                    .setValue(currentTags.join(', '));
                text.inputEl.rows = 3;
                text.inputEl.style.width = '100%';
                text.onChange(async v => {
                    // Parse comma-separated tags
                    const tags = v
                        .split(',')
                        .map(t => t.trim())
                        .filter(t => t.length > 0);

                    // Save to customDomainTagMapping (REPLACE semantics)
                    if (!s.customDomainTagMapping) s.customDomainTagMapping = {};
                    if (tags.length > 0) {
                        s.customDomainTagMapping[domainKey] = tags;
                    } else {
                        // Empty = remove override, use default
                        delete s.customDomainTagMapping[domainKey];
                        // If mapping is empty, set to undefined to use defaults
                        if (Object.keys(s.customDomainTagMapping).length === 0) {
                            s.customDomainTagMapping = undefined;
                        }
                    }
                    await this.plugin.saveSettings();
                    // Invalidate domain chapters cache — affects body search scope
                    // (which .translations.md files are scanned during domain-scoped fallback).
                    await this.invalidateDomainCache();
                });
            })
            .addExtraButton(btn => {
                btn
                    .setIcon('rotate-ccw')
                    .setTooltip(isCustom ? 'Сбросить к default' : 'Уже используется default — сброс не требуется')
                    .onClick(async () => {
                        if (s.customDomainTagMapping) {
                            delete s.customDomainTagMapping[domainKey];
                            if (Object.keys(s.customDomainTagMapping).length === 0) {
                                s.customDomainTagMapping = undefined;
                            }
                            await this.plugin.saveSettings();
                            await this.invalidateDomainCache();
                            new Notice(`✓ ${getDomainDisplayName(domainKey)} сброшен к default`);
                            this.tab.display();
                        }
                    });
                // Disable button if no custom override
                if (!isCustom) {
                    btn.setDisabled(true);
                }
            });
    }

    /**
     * [DOMAIN-BOOST] Invalidate LibraryRetriever.domainChaptersCache and trigger background rebuild.
     *
     * Called when user changes customDomainTagMapping via UI (text editor or JSON import).
     * The cache holds the result of scanning all markdown files for domain-tag matches
     * (see LibraryRetriever.buildDomainChaptersCache). Without invalidation, body search
     * scope would use stale tags until next plugin reload.
     *
     * Side effects:
     *   - Clears domainChaptersCache (synchronous)
     *   - Triggers background rebuild via ensureDomainBuildPromise (non-blocking)
     *   - Catches and logs errors (UI must not throw on plugin load failure)
     */
    private async invalidateDomainCache(): Promise<void> {
        const lr: CacheAdmin = this.plugin.libraryRetriever;  // [Э3.3 / 3.x] сегрегация + R-3
        if (!lr) return;
        try {
            if (typeof lr.invalidateDomainChaptersCache === 'function') {
                lr.invalidateDomainChaptersCache();
            }
            // Rebuild in background (non-blocking — UI shouldn't freeze while user types)
            if (typeof lr.ensureDomainBuildPromise === 'function') {
                void lr.ensureDomainBuildPromise();
            }
        } catch (e) {
            console.warn('[ThematicBookBoostSection] domain cache invalidation failed:', e);
        }
    }
}
