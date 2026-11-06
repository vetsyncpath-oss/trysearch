// ============================================================================
//  settings/GrammarTab.ts — the «Грамматика» settings tab.
//
//  [DIRECTIVE 2026-09-04] THE GRAMMAR TAB CARRIES NO PROMPT EDITORS.
//  Grammar prompts (P15 proofreader / P16 variants) are edited on the
//  «Промпты» tab (system templates group «Системные шаблоны · Грамматика»)
//  exactly like P1–P14. This tab keeps ONLY LINKS that deep-link to the
//  prompt cards (DeepLink → switch tab + scroll + flash).
//
//  Tab layout (plan v2 §4.8 + §9.5):
//    1. «Подключённые команды» (basic)   — wiring list: commands whose
//       «Грамматика» chip is ON run the layered checker instead of the
//       one-shot prompt. Built-in Fix Grammar is ON by default; custom
//       commands opt in via the chip on their card.
//    2. «Отображение исправлений» (basic) — displayMode B1/C/E (C default),
//       panel placement, clean strips, auto-open, ↻ limit.
//    3. «Проверка (модель)» (advanced) — LLM/Utility pills,
//       P15/P16 LINK ROWS (no editors!), provider/model overrides, sliders.
//    4. «Словарь и кэш» (advanced)        — ignored words, cache size,
//       cache reset.
// ============================================================================

import { Setting, ButtonComponent, DropdownComponent } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { createChip } from './components/Chip';
import { ensureGrammarPromptTemplates } from '../GrammarProtocol';
import { PROVIDERS, getProviderLabels } from '../providers';
import type { ChatProvider } from '../types';
import type { GrammarSettings } from '../types/grammar';
import { normalizeGrammarSettings } from '../types/grammar';
import { Card, DeepLink, type SettingsLevel } from './SettingsBase';

interface GrammarTabCtx {
    display: () => void;
    debouncedSave?: (delay?: number) => void;
    modelCache?: { [key: string]: { id: string; name: string }[] };
    getChatModels: (provider?: ChatProvider) => Promise<{ id: string; name: string }[]>;
}

export class GrammarTabSection {
    static readonly TAB = {
        id: 'grammar',
        label: 'Грамматика',
        icon: 'spell-check',
    };

    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: GrammarTabCtx,
    ) {}

    render(el: HTMLElement): void {
        const s = this.plugin.settings as any;

        // Seed P15/P16 for old installs (fallback constants until then).
        if (ensureGrammarPromptTemplates(s)) this.tab.debouncedSave?.();

        const cfg = normalizeGrammarSettings(s.grammarSettings);
        const commit = () => {
            s.grammarSettings = normalizeGrammarSettings(cfg);
            this.tab.debouncedSave?.();
            this.plugin.grammarModule?.onSettingsChanged();
        };

        this.renderWiringCard(el, { cfg, commit });
        this.renderDisplayCard(el, { cfg, commit });
        this.renderL1Card(el, { cfg, commit });
        this.renderDictionaryCard(el, { cfg });
    }

    // ═══════════════════════════════════════════════════════════════
    //  1 · Подключённые команды (wiring)
    // ═══════════════════════════════════════════════════════════════

    private renderWiringCard(
        el: HTMLElement,
        o: { cfg: GrammarSettings; commit: () => void },
    ): void {
        Card.builder(el)
            .title('Подключённые команды')
            .level('basic')
            .currentLevel(this.currentLevel())
            .badge('WIRING', 'basic')
            .desc('Команды с включённым чипом «Грамматика» запускают LLM-проверку (блоки через модель + ревью) вместо one-shot промпта. Промпт корректора — единый P15, редактируется во вкладке «Промпты». Свои команды подключаются чипом «Грамматика» в их карточке (details «Поведение»).')
            .body(body => {
                const rows = this.grammarCommands();

                if (!rows.length) {
                    body.createDiv({ cls: 'nai-empty-state' }, (es) => {
                        es.createEl('div', { cls: 'nai-empty-state-icon', text: '✎' });
                        es.createEl('div', { cls: 'nai-empty-state-title', text: 'Ничего не подключено' });
                        es.createEl('div', { cls: 'nai-empty-state-desc', text: 'Включите чип «Грамматика» в карточке команды во вкладке «Промпты».' });
                    });
                    return;
                }

                for (const r of rows) {
                    const row = body.createDiv({ cls: 'nai-gw-row' });
                    const left = row.createDiv({ cls: 'nai-gw-left' });
                    left.createSpan({
                        text: r.kind === 'builtin' ? 'BUILT-IN' : 'CUSTOM',
                        cls: 'nai-gw-tag',
                    });
                    left.createSpan({ text: r.name, cls: 'nai-gw-name' });
                    if (r.desc) left.createSpan({ text: r.desc, cls: 'nai-gw-desc' });

                    const actions = row.createDiv({ cls: 'nai-gw-actions' });
                    new ButtonComponent(actions)
                        .setButtonText('К карточке →')
                        .setTooltip('Открыть карточку команды во вкладке «Промпты»')
                        .onClick(() => DeepLink.openTab(this.plugin, 'prompts', { scrollTo: r.jumpId }))
                        .buttonEl.addClass('nai-btn');
                    new ButtonComponent(actions)
                        .setButtonText(r.on ? 'Выключить' : 'Включить')
                        .setTooltip(r.on
                            ? 'Снять чип «Грамматика» — команда вернётся к one-shot промпту'
                            : 'Включить слоёную проверку для этой команды')
                        .onClick(() => { r.toggle(); this.tab.display(); })
                        .buttonEl.addClass('nai-btn');
                }
            })
            .build();
    }

    /** Commands wired to the grammar pipeline (chip ON). */
    private grammarCommands(): Array<{
        name: string; kind: 'builtin' | 'custom'; desc: string; jumpId: string;
        on: boolean; toggle: () => void;
    }> {
        const s = this.plugin.settings as any;
        const cfg = normalizeGrammarSettings(s.grammarSettings);
        const out: Array<{ name: string; kind: 'builtin' | 'custom'; desc: string; jumpId: string; on: boolean; toggle: () => void }> = [];

        // Built-in Fix Grammar — the master chip (grammarSettings.enabled)
        out.push({
            name: 'Fix Grammar',
            kind: 'builtin',
            desc: 'команда «Fix grammar & spelling» — слоёная проверка вместо one-shot',
            jumpId: 'builtin:fix-grammar',
            on: cfg.enabled,
            toggle: () => {
                cfg.enabled = !cfg.enabled;
                s.grammarSettings = normalizeGrammarSettings(cfg);
                void this.plugin.saveSettings();
                this.plugin.grammarModule?.onSettingsChanged();
            },
        });

        // Custom commands opted in via the «Грамматика» chip
        for (const p of Array.isArray(s.customPrompts) ? s.customPrompts : []) {
            if (!p?.name || !p?.id) continue;
            if (!p.isGrammar) continue;
            out.push({
                name: p.name,
                kind: 'custom',
                desc: 'запуск проверки выделения/заметки конвейером грамматики',
                jumpId: `custom:${p.id}`,
                on: true,
                toggle: () => {
                    p.isGrammar = false;
                    void this.plugin.saveSettings();
                },
            });
        }
        return out;
    }

    // ═══════════════════════════════════════════════════════════════
    //  2 · Отображение исправлений
    // ═══════════════════════════════════════════════════════════════

    private renderDisplayCard(
        el: HTMLElement,
        o: { cfg: GrammarSettings; commit: () => void },
    ): void {
        Card.builder(el)
            .title('Отображение исправлений')
            .level('basic')
            .currentLevel(this.currentLevel())
            .desc('Режим показа находок (кэш и токен-экономика одинаковы во всех режимах): подчёркивания — клик применяет первый вариант, ПКМ — меню; ghost — зачёркнутый оригинал + замена с кнопками; панель ревью — карточки по разделам заметки; быстрый прогон — клавиши Enter/Esc/Q.')
            .body(body => {
                const placementHost = body.createDiv();
                const rerenderPlacement = () => {
                    placementHost.empty();
                    if (o.cfg.displayMode !== 'panel') return;
                    new Setting(placementHost)
                        .setName('Размещение ревью')
                        .setDesc('«Блоки по разделам» — ревью-карточки в конце каждой секции заметки. «Справа/Снизу» — отдельная панель (Obsidian-лист, можно перетащить).')
                        .addDropdown(dd => {
                            dd.addOptions({
                                sections: 'Блоки по разделам',
                                right: 'Панель справа',
                                bottom: 'Панель снизу',
                            });
                            dd.setValue(o.cfg.panelPlacement);
                            dd.onChange(v => {
                                o.cfg.panelPlacement = v as GrammarSettings['panelPlacement'];
                                o.commit();
                            });
                        });
                };

                new Setting(body)
                    .setName('Режим показа')
                    .setDesc('Переключается мгновенно — проверять заново не нужно.')
                    .addDropdown(dd => {
                        dd.addOptions({
                            underline: 'Подчёркивания (A)',
                            ghost: 'Ghost-текст (B1)',
                            panel: 'Панель ревью (C)',
                            run: 'Быстрый прогон (E)',
                        });
                        dd.setValue(o.cfg.displayMode);
                        dd.onChange(v => {
                            o.cfg.displayMode = v as GrammarSettings['displayMode'];
                            o.commit();
                            rerenderPlacement();
                        });
                    });

                rerenderPlacement();

                new Setting(body)
                    .setName('Полоски «раздел чист»')
                    .setDesc('В режиме панелей: под разделами без находок показывать тихую полоску «✓ §N — чисто».')
                    .addToggle(t => t
                        .setValue(o.cfg.showCleanSections)
                        .onChange(v => { o.cfg.showCleanSections = v; o.commit(); }));

                new Setting(body)
                    .setName('Автопоказ панели после проверки')
                    .setDesc('После команды «Проверить» (режим панелей справа/снизу) панель ревью открывается сама.')
                    .addToggle(t => t
                        .setValue(o.cfg.autoOpenReview)
                        .onChange(v => { o.cfg.autoOpenReview = v; o.commit(); }));

                new Setting(body)
                    .setName('Лимит «ещё вариант» (↻)')
                    .setDesc('Сколько точечных запросов новых вариантов на одну находку (~150 токенов каждый). 0 — скрыть кнопку ↻.')
                    .addSlider(sl => sl
                        .setLimits(0, 5, 1)
                        .setValue(o.cfg.variantRequestLimit)
                        .setDynamicTooltip()
                        .onChange(v => { o.cfg.variantRequestLimit = v; o.commit(); }));
            })
            .build();
    }

    // ═══════════════════════════════════════════════════════════════
    //  3 · Проверка (модель) — P15/P16 НЕ редактируются здесь
    // ═══════════════════════════════════════════════════════════════

    private renderL1Card(
        el: HTMLElement,
        o: { cfg: GrammarSettings; commit: () => void },
    ): void {
        Card.builder(el)
            .title('Проверка (модель)')
            .level('advanced')
            .currentLevel(this.currentLevel())
            .desc('Слой LLM: заметка режется на блоки ~заданного размера, каждый блок хэшируется и кэшируется — правка одного абзаца перепроверяет только его. Промпты корректора редактируются во вкладке «Промпты» (ссылки ниже).')
            .body(body => {
                // ── Pills: LLM-слой / Utility ──
                const pillRow = body.createDiv({
                    cls: 'nai-flex nai-items-center nai-gap-2 nai-flex-wrap',
                    attr: { style: 'padding: 4px 0 8px;' },
                });
                const indicators = body.createEl('span', {
                    attr: { style: 'display: inline-flex; gap: 4px; margin-left: 6px;' },
                });
                const refresh = () => {
                    indicators.empty();
                    const active: string[] = [];
                    if (o.cfg.enabled) active.push('LLM');
                    if (o.cfg.useUtilityModel) active.push('Utility');
                    for (const a of active) {
                        indicators.createEl('span', {
                            text: a,
                            attr: { style: 'font-size: 9px; padding: 1px 6px; border-radius: 8px; background: var(--nai-color-accent-soft); color: var(--nai-color-accent); font-weight: 600;' },
                        });
                    }
                };
                createChip(pillRow, {
                    label: 'LLM-слой',
                    getOn: () => o.cfg.enabled,
                    setOn: on => { o.cfg.enabled = on; o.commit(); refresh(); },
                    tooltip: 'Включить LLM-проверку блоков (модуль полностью LLM — локальных правил больше нет). Дубль чипа «Грамматика» на карточке Fix Grammar — синхронизированы через grammarSettings.enabled.',
                });
                createChip(pillRow, {
                    label: 'Utility',
                    getOn: () => o.cfg.useUtilityModel,
                    setOn: on => { o.cfg.useUtilityModel = on; o.commit(); refresh(); },
                    tooltip: 'Гонять проверку через дешёвую фоновую модель (Модели → Лёгкая модель), а не через модель чата. Приоритет: override ниже → карточка «Fix Grammar» (Промпты) → эта лёгкая модель → модель чата.',
                });
                refresh();

                // ── LINK ROWS: P15 / P16 → вкладка «Промпты» ──
                // [DIRECTIVE] Редакторов промптов здесь НЕТ и не будет.
                const link = (name: string, desc: string, jumpId: string) => {
                    const row = new Setting(body)
                        .setName(name)
                        .setDesc(desc)
                        .setClass('nai-g-link');
                    row.addButton(b => b
                        .setButtonText('Открыть во вкладке «Промпты» →')
                        .setTooltip('Перейти к карточке шаблона (группа «Системные шаблоны · Грамматика»)')
                        .onClick(() => DeepLink.openTab(this.plugin, 'prompts', { scrollTo: jumpId }))
                        .buttonEl.addClass('nai-btn', 'is-cta'));
                };
                link(
                    'Промпт корректора (P15)',
                    'System-промпт L1-проверки блоков; wire-протокол JSON {o, r, k, n}. Редактируется во вкладке «Промпты». Смена промпта автоматически сбрасывает кэш проверок.',
                    'template:grammar-proofreader',
                );
                link(
                    'Промпт «ещё вариант» (P16)',
                    'Точечный запрос альтернатив (кнопка ↻, ~150 токенов, температура 0.3). Редактируется во вкладке «Промпты».',
                    'template:grammar-variants',
                );

                // ── Advanced: provider / model overrides ──
                const adv = body.createEl('details', {
                    attr: { style: 'border-top: 1px solid var(--nai-color-border); margin-top: 6px; padding-top: 6px;' },
                });
                adv.createEl('summary', {
                    text: 'Расширенные · провайдер · модель',
                    cls: 'nai-text-sm nai-text-muted',
                    attr: { style: 'cursor: pointer; user-select: none;' },
                });
                const advBody = adv.createDiv({ attr: { style: 'margin-top: 10px;' } });
                this.renderAdvanced(advBody, o);

                // ── Sliders ──
                new Setting(body)
                    .setName('Размер блока')
                    .setDesc('Абзацы нарезаются в блоки ~этого размера — это единица кэша и запроса. Меньше блок → точнее и дешевле, но больше запросов.')
                    .addSlider(sl => sl
                        .setLimits(600, 3000, 200)
                        .setValue(o.cfg.maxBlockChars)
                        .setDynamicTooltip()
                        .onChange(v => { o.cfg.maxBlockChars = v; o.commit(); }));

                new Setting(body)
                    .setName('Пауза до перепроверки')
                    .setDesc('В режиме авто-проверки: сколько ждать после последнего нажатия (мс).')
                    .addSlider(sl => sl
                        .setLimits(500, 4000, 250)
                        .setValue(o.cfg.debounceMs)
                        .setDynamicTooltip()
                        .onChange(v => { o.cfg.debounceMs = v; o.commit(); }));

                new Setting(body)
                    .setName('Температура')
                    .setDesc('0 = детерминированная корректура (рекомендуется). «Ещё вариант» временно поднимает её до 0.3.')
                    .addSlider(sl => sl
                        .setLimits(0, 0.5, 0.05)
                        .setValue(o.cfg.temperature)
                        .setDynamicTooltip()
                        .onChange(v => { o.cfg.temperature = v; o.commit(); }));
            })
            .build();
    }

    private renderAdvanced(
        host: HTMLElement,
        o: { cfg: GrammarSettings; commit: () => void },
    ): void {
        // [v3.2] Honest inheritance label — what an EMPTY override actually
        // resolves to (Fix Grammar card binding → utility pair → chat model).
        const inheritLabel = (() => {
            try {
                const m = (this.plugin as any).grammarModule;
                return (m && typeof m.describeInheritedTarget === 'function')
                    ? m.describeInheritedTarget()
                    : '';
            } catch { return ''; }
        })();
        host.createEl('div', {
            text: 'Только для проверок. Пусто — наследовать: карточку «Fix Grammar» (вкладка «Промпты»)' +
                ' → лёгкую модель (pill «Utility») → модель чата.' +
                (inheritLabel ? ` Сейчас наследуется: ${inheritLabel}.` : ''),
            cls: 'nai-text-xs nai-text-muted',
            attr: { style: 'margin-bottom: 8px; line-height: 1.5;' },
        });

        const pm = host.createDiv({ cls: 'nai-flex nai-flex-wrap', attr: { style: 'gap: 10px;' } });

        const provWrap = pm.createDiv({ attr: { style: 'flex: 1; min-width: 160px;' } });
        provWrap.createEl('div', { text: 'Provider override', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const provDd = new DropdownComponent(provWrap)
            .addOption('', inheritLabel ? `Наследовать (${inheritLabel})` : 'Наследовать (карточка / utility / чат)');
        const labels = getProviderLabels();
        for (const p of PROVIDERS) provDd.addOption(p.id, labels[p.id] || p.id);
        provDd.setValue(o.cfg.provider || '');
        provDd.selectEl.style.width = '100%';

        const modelWrap = pm.createDiv({ attr: { style: 'flex: 1; min-width: 160px;' } });
        modelWrap.createEl('div', { text: 'Model override', cls: 'nai-text-xs nai-text-muted', attr: { style: 'font-weight: 600; margin-bottom: 4px;' } });
        const modelHost = modelWrap.createDiv();

        const renderModel = async () => {
            modelHost.empty();
            const dd = new DropdownComponent(modelHost)
                .addOption('', inheritLabel ? `Наследовать (${inheritLabel})` : 'Наследовать');
            dd.selectEl.style.width = '100%';
            const eff = (o.cfg.provider || (this.plugin.settings as any).apiProvider) as ChatProvider;
            const models = await this.tab.getChatModels(eff).catch(() => [] as { id: string; name: string }[]);
            models.forEach(m => dd.addOption(m.id, m.name));
            if (o.cfg.model && !models.find(m => m.id === o.cfg.model)) {
                dd.addOption(o.cfg.model, `${o.cfg.model} (вручную)`);
            }
            dd.setValue(o.cfg.model || '');
            dd.onChange(v => { o.cfg.model = v; o.commit(); });
        };

        provDd.onChange(async v => {
            o.cfg.provider = v || '';
            o.cfg.model = '';
            o.commit();
            renderModel();
        });
        renderModel();
    }

    // ═══════════════════════════════════════════════════════════════
    //  4 · Словарь и кэш
    // ═══════════════════════════════════════════════════════════════

    private renderDictionaryCard(el: HTMLElement, o: { cfg: GrammarSettings }): void {
        Card.builder(el)
            .title('Словарь и кэш')
            .level('advanced')
            .currentLevel(this.currentLevel())
            .desc('Игнорируемые слова пополняются из контекстного меню («Игнорировать слово»). Кэш хранит результаты по хэшу текста блока — правка одного абзаца не трогает остальные.')
            .body(body => {
                new Setting(body)
                    .setName('Игнорируемые слова')
                    .setDesc('Через запятую. Слово убирается из подчёркиваний навсегда.')
                    .addTextArea(t => t
                        .setPlaceholder('напр. obsidian, вк, зайка')
                        .setValue(o.cfg.ignoredWords.join(', '))
                        .onChange(v => {
                            o.cfg.ignoredWords = v.split(',').map(x => x.trim().toLowerCase()).filter(Boolean);
                            (this.plugin.settings as any).grammarSettings = normalizeGrammarSettings(o.cfg);
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Размер кэша')
                    .setDesc('Сколько блоков держать в памяти (LRU).')
                    .addSlider(sl => sl
                        .setLimits(20, 1000, 20)
                        .setValue(o.cfg.cacheSize)
                        .setDynamicTooltip()
                        .onChange(v => {
                            o.cfg.cacheSize = v;
                            (this.plugin.settings as any).grammarSettings = normalizeGrammarSettings(o.cfg);
                            this.tab.debouncedSave?.();
                        }));

                new Setting(body)
                    .setName('Кэш проверок')
                    .setDesc('Смена промпта P15 сбрасывает кэш автоматически (сигнатура промпта в ключе).')
                    .addButton((b: ButtonComponent) => b
                        .setButtonText('Очистить кэш')
                        .setTooltip('Сбросить все закэшированные результаты проверок')
                        .onClick(() => { this.plugin.grammarModule?.resetCache(); })
                        .buttonEl.addClass('nai-btn'));
            })
            .build();
    }

    private currentLevel(): SettingsLevel {
        const level = (this.plugin.settings as any).settingsLevel;
        return level === 'basic' || level === 'advanced' || level === 'technical'
            ? level
            : 'technical';
    }
}
