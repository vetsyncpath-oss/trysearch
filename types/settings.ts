// ============================================================================
//  types/settings.ts
//
//  Главный интерфейс настроек плагина (NoteAIAssistantSettings), DEFAULT_SETTINGS
//  и wrapper-helpers для переименованных полей (librarianReplyMode и т.д.).
//
//  Используются практически во всех файлах плагина.
// ============================================================================

import type {
    ChatAdvancedSettings,
    ChatProvider,
    ProviderSettingValues,
} from './providers';
import type {
    EmbeddingSettings,
} from './rag';
import type {
    ArchivePrompt,
    ChainConfiguration,
    CustomPrompt,
    PromptModuleConfig,
    PromptTemplates,
    StandardPromptSetting,
} from './prompt';
import type { AgentSettings } from './agent';
import type { EnrichPresetConfig } from './enrich';
// [A2 / audit F2] Тип персистенции чатов — type-only import (стирается при компиляции,
// цикла на runtime-значениях нет: ChatViewTypes импортирует из './types' тоже только типы).
import type { PersistedChatState } from '../chat/ChatViewTypes';
import type {
    CompanionSettings,
    SettingsLevel,
} from './companion';
import type { PdfExtractionSettings } from './grounding';
import {
    DEFAULT_AI_AVATAR,
    DEFAULT_COMPANION_SETTINGS,
} from './companion';
import { DEFAULT_PDF_EXTRACTION_SETTINGS } from './grounding';
import {
    DEFAULT_PROMPT_TEMPLATES,
} from './prompt';
import { DEFAULT_ARCHIVE_PRESETS } from './archive-presets';
// [GRAMMAR] Настройки модуля грамматики (LLM-блоки + CM6-подчёркивания).
import {
    normalizeGrammarSettings,
    type GrammarSettings,
} from './grammar';
// [SEARCH-V2 / Ф0] Настройки поискового движка (Док. 5, Часть V).
// Самодостаточный модуль — паттерн types/grammar.ts (см. комментарий в самом файле).
import {
    DEFAULT_SEARCH_ENGINE_SETTINGS,
    type SearchEngineSettings,
} from './searchEngine';
// [SEARCH-V2] Реэкспорт для потребителей, импортирующих из './types' / '../types'
// (SettingsMigrator, main, секции UI) — по паттерну grammarSettings.
export {
    DEFAULT_SEARCH_ENGINE_SETTINGS,
    normalizeSearchEngineSettings,
    resolveSearchEngineSettings,
    applyThematicV2CapMigration,
} from './searchEngine';
export type { SearchEngineSettings } from './searchEngine';

// ==========================================================================
// MAIN PLUGIN SETTINGS
// ==========================================================================

export interface NoteAIAssistantSettings {
    // --- CHAT PROVIDER SETTINGS ---
    apiProvider: ChatProvider;
    // [PATCH] Раньше — жёсткая форма с 4 ключами (openai/openrouter/ollama/custom).
    // Теперь — Record, чтобы любой провайдер из каталога providers.ts мог быть
    // добавлен без правки типа. Миграция в main.ts гарантирует наличие записи
    // для каждого провайдера из каталога.
    providerSettings: Record<string, ProviderSettingValues>;

    // --- RAG & EMBEDDING SETTINGS ---
    embeddingSettings: EmbeddingSettings;
    excludedFolders: string[];
    includedFolders?: string[];
    // [SET-Q1 FIX] Top-level master toggle for the embeddings subsystem.
    // Read at main.ts:360, 425, 1537 — previously undeclared, never assigned,
    // so all three guards silently evaluated `undefined` (falsy) and skipped.
    // Now declared + defaulted to true (preserves historical RAG-on behaviour).
    useEmbeddings: boolean;
    autoIndexOnSave: boolean;
    // [SCOPE] Эмбеддинги/RAG трогают только includedFolders. Граф знаний это НЕ ограничивает.
    ragFoldersOnly: boolean;
    // [GRAPH] Property-граф знаний (без эмбеддингов). Можно гасить отдельно от RAG.
    useKnowledgeGraph: boolean;
    // [SWEEP] Период фонового ленивого sweep'а эмбеддингов, минуты.
    ragSweepMinutes: number;
    // [SWEEP] Максимум файлов за один проход sweep'а (остальное — следующими проходами).
    ragSweepBatch: number;
    noteLevelRagDefaults: {
        limit: number;
        minSimilarity: number;
    };

    // --- AGENT SETTINGS (NEW) ---
    agentSettings: AgentSettings;

    // --- REFERENCE COLLECTION & COMPANION (Phase 1/4) ---
    /** Folders treated as the reference collection (translated PDFs). */
    referenceFolders?: string[];
    /** Ambient companion behaviour (off by default). */
    companion?: CompanionSettings;
    /** Persona used by the grounding prompt and the companion. */
    companionPersona?: string;
    /** Answer grounding discipline for chat: 'strict' (abstain) or 'companion' (lively). */
    groundingMode?: 'strict' | 'companion';
    /**
     * @deprecated Orphan field — kept in storage for backward compat only.
     *
     * Originally intended as a sub-toggle under `librarianEnabled` to gate
     * per-question library retrieval. Phase 10.3 / D12 merged
     * `librarianEnabled + librarySearch` into one toggle (see
     * DECISIONS-REGISTER Q2). ChatView.ts:4377 now writes
     * `librarySearchEnabled = librarianEnabled` — this field is never read
     * in runtime. ProviderSection.ts:684-688 documents the merge.
     *
     * DO NOT use in new code. Safe to delete from data.json manually.
     */
    librarySearch?: boolean;

    // --- BUILT-IN PROMPT CONFIGURATIONS ---
    summarizePrompt: StandardPromptSetting;
    fixGrammarPrompt: StandardPromptSetting;
    paraphrasePrompt: StandardPromptSetting;
    customPrompts: CustomPrompt[];

    // [GRAMMAR] Слоёная проверка грамматики (см. types/grammar.ts).
    // Optional: SettingsMigrator внешний, модуль нормализует сам через
    // normalizeGrammarSettings (идемпотентно).
    grammarSettings?: GrammarSettings;

    // --- CHAIN CONFIGURATIONS ---
    commandChains: ChainConfiguration[];

    // --- COMMAND ARCHIVE ---
    commandArchive: ArchivePrompt[];

    // --- GLOBAL ADVANCED SETTINGS ---
    maxInputChars: number;
    requestTimeout?: number;
    defaultModel: string;
    debugMode: boolean;

    // --- LIGHT / UTILITY MODEL ---
    // Cheap model for non-interactive background work (companion ambient fact,
    // batch context-log compression). Empty → inherit the main chat provider/model.
    utilityProvider?: ChatProvider;
    utilityModel?: string;

    // [H1] Шаблон промпта для summary-режима (кнопка «Вся глава» / «Вся статья»).
    // Плейсхолдеры: {{kindLabel}}, {{heading}}, {{bookName}}, {{from}}, {{to}}, {{pdfLinktext}}.
    // Если не задан — используется DEFAULT_LIBRARY_SUMMARY_TEMPLATE (см. ниже).
    librarySummaryPromptTemplate?: string;

    // [a1/a2] Потолок символов на одну страницу перевода в deep mode (предохранитель).
    // Применяется в gatherDeep / stepInBook / gatherWithinCursor / gatherChapterSummary.
    libraryPageMaxChars?: number;
    // [a1/a2/N5] Потолок символов на ВЕСЬ контекст; при превышении — нарезка на части
    // с догрузкой через пилюлю «Следующая часть» в footer'е.
    libraryContextMaxChars?: number;

    // [v12-librarian] Master toggle — «Библиотекарь».
    // Когда true: deep library search доступен + companion (ambient facts) доступен.
    // Когда false: простой чат без library search и без companion.
    // Внутри: librarySearch и companion.enabled — sub-toggles, работают только если librarianEnabled=true.
    librarianEnabled: boolean;

    // [v5-prompts] Пользовательские промпты — все hardcoded строки вынесены в settings.
    // Позволяет пользователю видеть и править промпты без изменения кода.
    // Если не задано — используются DEFAULT_PROMPT_TEMPLATES (см. ниже).
    promptTemplates?: PromptTemplates;

    // [J2/MN-3] Папка для AI Output файлов (outputDestination: 'new-note').
    // Default: 'AI Outputs'.
    aiOutputFolder?: string;

    /**
     * [UX-4 FIX] Показывать confirmation dialog перед очисткой чата.
     * Default: false (не раздражать опытных пользователей, часто очищающих чат).
     * Включить через settings, если вы боитесь случайного клика по trash icon.
     *
     * Реализация: ChatView.clearConversation проверяет этот флаг и при true
     * показывает Modal с подтверждением. При false — мгновенная очистка
     * (текущее поведение, zero friction).
     */
    confirmClearChat?: boolean;

    /**
     * [v2] AI avatar emoji shown in chat header.
     * Was undeclared in v1 — ChatView wrote (plugin.settings as any).aiAvatar.
     * Now declared and surfaced in Chat tab settings.
     * Default: '🐶' (dog). See AI_AVATAR_OPTIONS in types/companion.ts for full list.
     * [Stage 4-avatars] Список расширен: Microscope, Books, Brontosaurus, Lizard,
     * Raccoon, Otter, Sloth, Pig, Octopus, Penguin, Hamster, Hedgehog, Bee, Parrot.
     */
    aiAvatar?: string;

    /**
     * [SPRINT-3] Custom assistant name shown in the sidetab header (Obsidian tab title).
     * Replaces the hardcoded 'AI Assistant' string in ChatView.getDisplayText().
     * Default: 'AI Assistant'. User can customize via Settings → Chat tab.
     */
    assistantName?: string;

    /**
     * [ВОЛНА 14 / UI-ЧЕРДАК] Видимость элементов «чердака» чата (верхняя
     * панель над сообщениями). Тумблеры — Settings → Чат → «Чердак чата».
     * Все три дефолта true — вид чата не меняется до явного выключения.
     * chatShowModelSelector: селектор модели (desktop — строка 1 панели
     *   управления; mobile — кнопка 🖥 в шапке).
     * chatShowCommands: выпадающий список команд (desktop — строка 1;
     *   mobile — кнопка ⌨ в шапке; слэш-подстановка «/» в поле ввода
     *   остаётся доступной всегда).
     * chatShowAgentButton: кнопка 🤖 режима агента в шапке (desktop).
     * Применяется: при открытии чата + live из настроек (см.
     * ChatView.applyAtticVisibility — единая точка).
     */
    chatShowModelSelector?: boolean;
    chatShowCommands?: boolean;
    chatShowAgentButton?: boolean;

    /**
     * [v2] Onboarding flag — set to true after user dismisses the v2 onboarding modal.
     */
    _v2OnboardingShown?: boolean;

    /**
     * [v3 PATCH] Pinned models в ChatView model dropdown. Массив id-шников
     * моделей, которые пользователь закрепил (звонком pin) — они показываются
     * в отдельной секции сверху dropdown.
     * Раньше поле использовалось в ChatView, но не было объявлено в типе —
     * TypeScript ругался. Теперь объявлено.
     */
    pinnedModels?: string[];

    /**
     * [v6 PATCH] Расширенные настройки модели чата — thinking mode, temperature,
     * max tokens, top_p, penalties, stop sequences, response format, seed.
     * Применяются к основной модели чата (apiProvider). Agent/Utility/Companion
     * наследуют (если не задан свой override в будущем).
     */
    chatAdvanced?: ChatAdvancedSettings;

    /**
     * [SEARCH-V2 / Фаза 0] Настройки поискового движка (Док. 5, Часть V).
     *
     * Одна вложенная группа по паттерну chatAdvanced: роллаут-флаги фаз Ф1–Ф7,
     * носители решений D1–D10, диагностика (debugScoreTrace).
     * Нормализация — normalizeSearchEngineSettings (чистая, идемпотентная),
     * проводка в migrateSettings одним блоком (SettingsMigrator.ts).
     *
     * G0-инвариант: в DEFAULT_SEARCH_ENGINE_SETTINGS все роллаут-флаги — OFF,
     * группа не меняет поведение поиска до закрытия ворот фаз.
     * Вводится в Фазе 0 как носитель debugScoreTrace; остальные поля
     * потребляются фазами Ф1–Ф8 (карта потребления — Док. 5, V.7).
     */
    searchEngine?: SearchEngineSettings;

    /**
     * [v14] Уровень детализации настроек — progressive disclosure.
     * 'basic' — только базовые настройки ( persona, model, grounding mode ).
     * 'advanced' — + расширенные ( факты, главы, домены, лимиты ).
     * 'expert' — + технические промпты.
     * Default: 'basic'. Сохраняется в data.json.
     */
    settingsLevel?: SettingsLevel;

    // ════════ [PDF-LAYOUT] Layout reverse-engineering options ════════
    // Все опции default: true (opt-out). См. PDF-FIX-7..15 в PdfTranslationHelper.

    /** [PDF-FIX-7] Whole-chapter mode: загрузить всю главу, если ≤ maxWholeChapterPages. */
    wholeChapterMode?: boolean;

    /** [PDF-FIX-7] Максимум страниц главы для whole-chapter mode. Default: 5
     *  (F3 FIX: было 3, увеличено — vet-учебники часто имеют главы 10-20 стр.). */
    maxWholeChapterPages?: number;

    /** [PDF-FIX-8] Максимум символов на главу (token budget). Default: 50000. */
    maxChapterChars?: number;

    // ════════ [PR-25 / Q22] Thematic book preference (Advanced) ════════

    /** [PR-17 / Q2] Enable thematic book soft boost. Default: true.
     * Если true — книги с matching tags (drug→фармакология, nosology→патология)
     * получают ×2.0 boost к score. */
    thematicBookBoostEnabled?: boolean;

    /** [PR-17 / Q2] Thematic boost multiplier. Default: 2.0.
     * Множитель для книг с matching tags. */
    thematicBookBoostMultiplier?: number;

    // [v1.2] showAdvancedSettings field REMOVED — was declared but never read.
    // The settingsLevel system (basic/advanced/technical) fully replaces it.
    // Old data.json with showAdvancedSettings: false is harmless (orphan key).

    // ════════ [PR-30 / Q22] Advanced library settings (collapsible) ════════
    //
    // Поля для управления расширенной логикой ретривера библиотеки:
    // secondary word search внутри главы (Q6/Q21), перенос предыдущей темы
    // в additional при fresh search (Q9/Q15).
    //
    // Thematic boost (thematicBookBoostEnabled / thematicBookBoostMultiplier
    // выше) также относится к этой UI-секции, но поля уже объявлены в
    // [PR-25 / Q22] блоке — переиспользуем их (canonical).
    //
    // Все поля optional (backward compat) — старые data.json без них
    // получат DEFAULT_SETTINGS ниже.

    /** [PR-21 / Q6] Secondary word search внутри главы (дозировка, терапия).
     * Если true — deepExtractPage ищет top-1 страницу с additional word
     * в пределах chapterPages (PR-19 first + top-1).
     * Если false — загружается только first page главы.
     * Default: true. */
    enableSecondaryWordSearch?: boolean;

    /**
     * [Ф1 / гигиена — Док. 5, V.1.дефект-1] Поле ОБЪЯВЛЕНО В ТИПЕ.
     * Раньше: UI писал «вслепую» (as any), а LibraryRetriever читал через
     * (plugin.settings as any) в 3 местах — поле не было частью контракта.
     * Семантика: body search использует персистентный кеш (BodySearchCache,
     * BM25). false → линейный TranslationIndex-движок.
     * Default: true (совпадает с прежним поведением `!== false`).
     * Тумблер UI — LibrarianSection (перенос в SearchEngineSection — по плану
     * Ф4, здесь только типизация).
     * [FIX NEW-6 / OVERHAUL] Скрытая связность (задокументирована): OFF этого
     * флага — НЕ только выбор движка BM25↔линейный: молча отключаются ДВА
     * eager-map канала — map-rescue (b1MapRescuePass требует объект кеша) и
     * topics-pass (executeTopicsPass читает topicPages кеша) — без линейной
     * замены этих каналов. Связность осознанная (map-каналы построены на
     * eager-индексе v5); снять её = дублировать map-слой на линейном
     * источнике — отдельная работа (бэклог), здесь фиксируется документация.
     */
    bodySearchCacheEnabled?: boolean;

    /** [PR-9 / Q9 / Q15] Перенос предыдущего main concept в additional при
     * fresh search. Если true — после выбора новой темы (subject-query) —
     * предыдущий main concept переносится в cursor.additionalConcepts для
     * context (Q9 cross-query continuity). Если false — каждый fresh search
     * стартует «с нуля» (no carry-over).
     * Default: true. */
    enablePreviousMainTransfer?: boolean;

    /** [Spec C2 / Q-3A] Auto fresh search when Class-1 term not found in current chapter.
     * If true (default): show tooltip "похоже новая тема" + automatically fresh search.
     * If false: show tooltip only, user must click "Новая тема" button. */
    autoFreshSearchOnClass1Miss?: boolean;

    /** [Q3 / PR-17] Custom tag mapping for thematic book preference.
     * Maps ConceptClass → array of preferred book tags.
     * If empty/undefined — uses hardcoded CLASS_TAG_MAPPING from LibraryThematicTags.ts.
     * Example: { "drug": ["фармакология", "pharmacology"], "nosology": ["патология", "онкология"] }
     * Default: undefined (hardcoded mapping). */
    customClassTagMapping?: Record<string, string[]>;

    /** [DOMAIN-BOOST] Enable domain-based thematic boost.
     * When true, books with tags matching the domain of main concepts
     * (e.g., oncology → books tagged "онкология") receive an additional boost
     * on top of (or instead of) class-based boost.
     * Domain match — более специфичный сигнал, чем class match (domain явно
     * приписан в medical-translations.json, а class выводится из морфологии).
     * Default: true.
     * See: LibraryThematicTags.matchBookTags (domainTags param). */
    domainBookBoostEnabled?: boolean;

    /** [DOMAIN-BOOST] Multiplier for domain-only match.
     * Applied when domain tags match but class tags don't.
     * Final boost = thematicBookBoostMultiplier × domainBookBoostMultiplier.
     * Default: 1.25 (DOMAIN_BOOST_MULTIPLIER from LibraryThematicTags.ts). */
    domainBookBoostMultiplier?: number;

    /** [DOMAIN-BOOST] Composition multiplier when BOTH class and domain match.
     * Applied when both class-based and domain-based tags match (highest confidence).
     * Final boost = thematicBookBoostMultiplier × domainBookBoostBothMultiplier.
     * Default: 1.5 (DOMAIN_BOOST_BOTH_MULTIPLIER from LibraryThematicTags.ts). */
    domainBookBoostBothMultiplier?: number;

    /** [DOMAIN-BOOST] Custom domain tag overrides.
     * Record<domainKey, string[]> — REPLACES default tags from domainRegistry
     * (loaded from medical-translations.json _domains section).
     * Affects BOTH:
     *   1. Thematic boost matching (matchBookTags with domainTags param)
     *   2. Body search scope (buildDomainChaptersCache — which .translations.md
     *      files to scan during domain-scoped body search fallback)
     * Cache (domainChaptersCache) is invalidated automatically when this changes.
     * Use undefined to use domainRegistry tags as-is.
     * Example: { "онкология": ["онкология", "oncology"], "эндокринология": ["эндокринология"] }
     * Default: undefined (use JSON _domains tags). */
    customDomainTagMapping?: Record<string, string[]>;

    // ════════ [THEMATIC-V2 / запрос пользователя 2026-09-11] Разграничение
    // class / domain / domain+class бустов — АБСОЛЮТНЫЕ множители ════════
    //
    // Прежняя модель была относительной (class = base; domain = base × k;
    // both = base × k), а итог клэмпился domainBoostCap=3.0 — предел
    // class-буста фактически заморожен. Новые поля — три НЕЗАВИСИМЫХ
    // абсолютных множителя (слайдеры 1.0–8.0; [HOTFIX-12] кап domainBoostCap
    // default 10.0 — верх диапазона, по умолчанию НЕ вмешивается).
    //
    // ⚠️ Намеренно НЕ входят в DEFAULT_SETTINGS: пока поле не записано,
    // resolveThematicBoostConfig (LibraryThematicTags.ts) ВЫВОДИТ значение из
    // legacy-полей (thematicBookBoostMultiplier / domainBookBoostMultiplier /
    // domainBookBoostBothMultiplier) — старый data.json ведёт себя идентично.
    // Записанное поле перекрывает вывод (см. юнит-тесты hotfix10).

    /** [THEMATIC-V2] Абсолютный множитель class-only match (только класс
     * совпал с тегами книги). Слагер 1.0–8.0. Default (вывод): 2.0. */
    thematicClassBoostMultiplier?: number;

    /** [THEMATIC-V2] Абсолютный множитель domain-only match (только домен
     * совпал). Слагер 1.0–8.0. Default (вывод): 2.5 (= 2.0 × 1.25 legacy). */
    thematicDomainBoostMultiplier?: number;

    /** [THEMATIC-V2] Абсолютный множитель both match (домен + класс —
     * наивысший confidence). Слагер 1.0–8.0. Default (вывод): 3.0 (= 2.0 × 1.5 legacy). */
    thematicDomainClassBoostMultiplier?: number;

    // ════════ [PRIORITY-V2 / запрос пользователя 2026-09-11] Настраиваемый
    // приоритетный тег: имя (имена) + собственный буст ════════
    //
    // Прежде: имена тегов захардкожены (PRIORITY_TAG_NAMES = {приоритет,
    // priority}), буст ×1.25 захардкожен в computePriorityTagBoost, кап
    // priorityTagCap=1.3 делал настройку практически замороженной.

    /** [PRIORITY-V2] Имена приоритетных тегов — строка «через запятую»
     * (регистронезависимо, '#' срезается). Матчатся H1 (frontmatter книги)
     * и H2 (маркер в заголовке главы).
     * Default: undefined → {'приоритет', 'priority'}.
     * Пример: «важно, must-read». */
    priorityTagNames?: string;

    /** [PRIORITY-V2] Множитель буста приоритетного тега (×1.0–×3.0).
     * Клэмпится сверху searchEngine.priorityTagCap ([HOTFIX-12] default 3.0 —
     * верх диапазона, по умолчанию НЕ клэмпит слайдер).
     * Default: 1.25 (прежнее захардкоженное значение). */
    priorityTagBoost?: number;

    /** [HOTFIX-12 / DEAD-SETTINGS — 2026-09-11] Признак ОДНОРАЗОВОЙ миграции
     * запечатлённых старых дефолтов капов бустов (domainBoostCap 3.0|6.0 →
     * 10.0; priorityTagCap 1.3|2.0 → 3.0). Причина: старые сборки запекали
     * полный дефолт группы searchEngine в data.json — кап 3.0 молча
     * замораживал слайдеры class ×8 («настройки мертвы»). Флаг стоит в КОРНЕ
     * settings (НЕ внутри searchEngine — normalize вырезает unknown-ключи):
     * после выставления сознательный возврат пользователя к низким капам
     * больше не мигрируется. Ставится SettingsMigrator.migrateSettings,
     * логика — applyThematicV2CapMigration (types/searchEngine.ts). */
    thematicV2CapMigrated?: boolean;

    /** [PDF-FIX-9] Continuation detection: захватить соседнюю страницу если текущая обрывается mid-sentence. */
    continuationDetection?: boolean;

    /** [PDF-LAYOUT-A1] K-means кластеризация font sizes для adaptive heading detection. */
    adaptiveHeadingDetection?: boolean;

    /** [PDF-LAYOUT-A2] Использовать font family как вторичный сигнал заголовка. */
    fontFamilyHeadingSignal?: boolean;

    /** [PDF-LAYOUT-A3] Использовать гистограмму высот (h) для heading detection. */
    heightHistogramHeading?: boolean;

    /** [PDF-LAYOUT-B5] Section markers: определять стандартные подразделы («Показания», «Дозировка», и т.д.). */
    sectionMarkersDetection?: boolean;

    /** [PDF-LAYOUT-B6] Paragraph detection: склеивать items если предыдущий не заканчивается точкой. */
    paragraphDetection?: boolean;

    /** [PDF-LAYOUT-D10] TOC cross-reference: точный match heading по Levenshtein distance. */
    tocCrossReference?: boolean;

    /**
     * [P1.4 ROLLBACK] Настройки извлечения текста из .translations.md (chrome
     * filter, table detection, br/whitespace normalization). Читаются
     * PdfTranslationHelper.ts при парсинге overlay-ов.
     *
     * Ранее поле отсутствовало в интерфейсе (UI писал через `as any`) — теперь
     * объявлено как optional. Default: DEFAULT_PDF_EXTRACTION_SETTINGS.
     *
     * UI пока удалён (см. ProviderSection.ts, P1.4) — пользователь не может
     * редактировать значения через Settings. Если восстановить UI — нужны
     * типизированные controls + passing через main.ts.applyPdfLayoutOptions().
     */
    pdfExtractionSettings?: PdfExtractionSettings;

    // ════════ [PHASE 1 / prompt-system] Tag-routed prompts ════════
    //
    // Доменные промпт-модули (фармакология, гистопатология, токсикология и т.д.)
    // подключаются к system prompt динамически в зависимости от тегов
    // outline-заметки текущей главы и/или сигнатуры запроса пользователя.
    //
    // См. promptModules.ts для registry и логики выбора.
    // См. SettingsTab.ts для UI управления тегами и вкл/выкл.

    /** User-configurable конфигурация доменных промпт-модулей. */
    promptModuleConfig?: PromptModuleConfig;

    /** [ENRICH] Конфигурация пресетов обогащения. Заполняется в main.ts.loadSettings(). */
    enrichPresetConfig?: EnrichPresetConfig;

    // ════════ [G8] Custom Chapter Action Prompts ════════
    // User-defined prompts that appear in ПКМ «Вся глава» and shelf context menu.
    // Each prompt has a template with {{chapter}}, {{question}}, {{heading}} placeholders.
    // See comprehensive-specification-v7.1.md, G8-Extended for details.

    /**
     * @deprecated Migration source — migrated to `customPrompts` with
     * `runnableBy: ['librarian']` on plugin load.
     *
     * Read ONCE in `main.ts:1048` (migrateChapterActionPrompts) during
     * `loadSettings()`. Each entry is converted to a `CustomPrompt` with
     * `runnableBy: ['manual', 'librarian']` and pushed into `customPrompts`.
     * After migration, this field is cleared to `[]` (main.ts:1074) to
     * prevent re-migration on next load.
     *
     * Runtime value should always be `[]` after first launch on v1.3.1+.
     * Kept in storage for backward compat with pre-v1.3.1 data.json files.
     *
     * UI: no setting exposed. To manage chapter action prompts, edit
     * `customPrompts` entries with `runnableBy: ['librarian']` in the
     * Prompts tab.
     */
    chapterActionPrompts?: ChapterActionPrompt[];

    /**
     * [A2 / audit F2] Дисковая персистенция чатов: состояние каждого leaf-чата
     * (ключ — persistKey/leafId, значение — PersistedChatState).
     *
     * Раньше это поле не существовало в настройках: ChatView.scheduleDiskPersist
     * писал ad-hoc свойство `(plugin as any).chatPersistedState` и вызывал
     * `saveData()` БЕЗ аргумента — чаты не переживали рестарт, а безаргументный
     * saveData рисковал записать мусор в data.json. Теперь состояние живёт
     * в settings и сериализуется штатным потоком saveSettings() →
     * saveData(this.settings) с in-flight локом (один писатель в data.json).
     *
     * Base64-изображения из сообщений НЕ сериализуются (вместо них — флаг
     * UIMessage.hadImage), чтобы data.json не раздувался на мегабайты.
     */
    chatPersistedState?: Record<string, PersistedChatState>;
}

/** [G8] Custom chapter action prompt for ПКМ «Вся глава» and shelf context menu. */
export interface ChapterActionPrompt {
    /** Unique identifier. */
    id: string;
    /** Display name shown in menu. */
    name: string;
    /** Prompt template with {{chapter}}, {{question}}, {{heading}} placeholders. */
    template: string;
    /** Optional lucide icon name. */
    icon?: string;
}

// ==========================================================================
// [G8] DEFAULT CHAPTER ACTION PROMPTS — declared BEFORE DEFAULT_SETTINGS
// (const is not hoisted; must be defined before use in DEFAULT_SETTINGS).
// ==========================================================================

export const DEFAULT_CHAPTER_ACTION_PROMPTS: ChapterActionPrompt[] = [
    {
        id: 'extract-key-terms',
        name: 'Выписать ключевые термины',
        template: 'Извлеки 10 ключевых терминов из главы {{heading}}. Верни в формате: термин — определение.',
        icon: 'list',
    },
    {
        id: 'student-summary',
        name: 'Сделать конспект для студента',
        template: 'Сделай краткий конспект главы {{heading}} для ветеринарного студента. Выдели: определение, этиология, клиника, диагностика, лечение.',
        icon: 'graduation-cap',
    },
    {
        id: 'compare-nadvi',
        name: 'Сравнить с NADVI рекомендациями',
        template: 'Сравни рекомендации из главы {{heading}} с текущими NADVI гайдлайнами.',
        icon: 'git-compare',
    },
];

// ==========================================================================
// DEFAULTS
// ==========================================================================

export const DEFAULT_SETTINGS: NoteAIAssistantSettings = {
    // [F1 FIX] Default: 'ollama' (local, no API key required).
    // Existing users with OpenRouter API key are preserved via migration in main.ts
    // (если providerSettings[apiProvider].apiKey непустой — не меняем apiProvider).
    // Onboarding modal (OnboardingModal.ts) показывается при первом запуске.
    apiProvider: 'ollama',

    providerSettings: {
        openai: { apiKey: '' },
        openrouter: {
            apiKey: '',
            model: 'google/gemini-flash-1.5',
        },
        ollama: {
            apiEndpoint: 'http://localhost:11434',
            model: 'llama3.2',
        },
        custom: {
            apiKey: '',
            apiEndpoint: '',
            model: '',
        },
    },

    embeddingSettings: {
        provider: 'ollama',
        model: 'nomic-embed-text',
        // [v7/C4] Bumped from 5 → 32. OpenAI/OpenRouter/Mistral/Together/Fireworks
        // support 100+ inputs per request. 5 = 20× more API calls than needed.
        // Ollama path (fetchOllamaEmbedding) is one-at-a-time regardless —
        // it ignores this field and parallelizes via Promise.all.
        batchSize: 32,
        chunkSize: 1000,
        chunkOverlap: 100
    },

    excludedFolders: ['Templates', '.obsidian', 'Scripts'],
    includedFolders: [],
    // [SET-Q1 FIX] Master toggle for embeddings subsystem. Default: true
    // (preserves historical behaviour — RAG was on whenever autoIndexOnSave was on).
    useEmbeddings: true,
    autoIndexOnSave: true,
    ragFoldersOnly: false,    // миграция в loadSettings() включит, если уже задан includedFolders
    useKnowledgeGraph: true,
    ragSweepMinutes: 10,
    ragSweepBatch: 25,
    noteLevelRagDefaults: {
        limit: 10,
        minSimilarity: 0.45
    },

    // --- REFERENCE COLLECTION & COMPANION DEFAULTS ---
    referenceFolders: [],
    companion: { ...DEFAULT_COMPANION_SETTINGS },
    companionPersona: '',
    groundingMode: 'strict',
    librarySearch: true,
    // [v12-librarian] Master toggle — по умолчанию включён.
    librarianEnabled: true,

    // [H1] Default шаблон для summary-режима (кнопка «Вся глава» / «Вся статья»).
    // [v2 OPTIMIZATION] Унифицирован формат цитат с summaryStructureNote (Q27):
    //   [[{{pdfLinktext}}#page=N|стр. N]] «...» (с display text "стр. N").
    // Структура ответа сделана domain-agnostic (вместо vet-specific перечисления
    // Определение/Частота/Локализация/Гистология/Поведение — теперь LLM сам
    // определяет структуру по содержимому главы, с примерами для medical/био).
    // Добавлена инструкция про историю (hybrid context).
    librarySummaryPromptTemplate: [
        'Подготовь краткое содержание {{kindLabel}} «{{heading}}»',
        'книги «{{bookName}}» (стр. {{from}}–{{to}}).',
        '',
        'ВНИМАНИЕ:',
        '1. Тема этой {{kindLabel}} — «{{heading}}». Фокусируйся ТОЛЬКО на ней.',
        '2. На страницах могут быть СОСЕДНИЕ разделы. НЕ рассказывай про них подробно —',
        '   упомяни только если они нужны для дифференциального диагноза/сравнения.',
        '3. Структуру ответа выбери на основе содержимого главы. Возможные разделы',
        '   (адаптируй под тему — не все обязательны, добавляй свои если уместно):',
        '   - Определение и происхождение (если применимо)',
        '   - Ключевые характеристики / признаки / свойства',
        '   - Локализация / расположение / макроскопия (если применимо)',
        '   - Структурные / гистологические / молекулярные особенности (если применимо)',
        '   - Поведение / прогноз / клиническая значимость (если применимо)',
        '   - Другие аспекты, релевантные теме главы',
        '4. Цитируй каждую страницу: [[{{pdfLinktext}}#page=N|стр. N]] «...».',
        '   Минимум одна цитата обязательна для каждого ключевого факта.',
        '5. Если на странице есть таблица/рисунок — упомяни (напр. «Рис. 13.12 на стр. 524»).',
        '6. Если на странице нет информации по теме — пропусти её, не пересказывай пустое.',
        '7. Если нужной информации нет в текущей главе, но ты помнишь её из ранее загруженного',
        '   материала (история диалога) — можешь использовать с пометкой «по ранее загруженному',
        '   материалу» и указанием страницы: [[{{pdfLinktext}}#page=N|стр. N]] «...».',
        '8. Перекрёстные ссылки авторов (напр. «p.523», «см. стр. 523») — НЕ твои источники.',
        // [Task 32 / PROMPTS-FORMAT] Подача текста — гибкая («не обязательно, но
        // можно»: списки/таблицы/callouts). Согласовано с правилом 7 rulesStrict
        // и пунктом в summaryStructureNote (types/prompt.ts).
        '9. Подача текста — гибкая: уместны списки, таблицы и callouts (напр. «> [!info]»),',
        '   если это улучшает читаемость. Это не обязательно.',
    ].join('\n'),

    // [a1/a2] Лимиты библиотечного контекста.
    libraryPageMaxChars: 50000,    // предохранитель на одну страницу перевода в deep mode
    libraryContextMaxChars: 200000, // потолок на ВЕСЬ контекст; превышение → нарезка на части

    // [v5-prompts] Дефолтные промпты — вынесены из hardcoded в settings.
    // Пользователь может править их в Settings → Промпты.
    // [audit-fix] Deep copy через JSON — иначе массивы rulesStrict/rulesCompanion
    // будут shared с DEFAULT_PROMPT_TEMPLATES, и изменение в settings повредит дефолт.
    promptTemplates: JSON.parse(JSON.stringify(DEFAULT_PROMPT_TEMPLATES)),

    // [J2/MN-3] Папка для AI Output файлов.
    aiOutputFolder: 'AI Outputs',

    // --- AGENT DEFAULTS ---
    agentSettings: {
        agentModel: 'openai/gpt-4o-mini',
        maxSteps: 10,
        // [P2.1-5 FIX] Раньше default был true — противоречило warning banner в
        // AgentSection.ts:65-68, который утверждал «В режиме read-only (по умолчанию)».
        // Теперь default false — safe by default. Существующие пользователи с явно
        // установленным true в data.json — остаются с true (явный выбор сохранён).
        // Только новые установки получают false.
        allowModifications: false,
        memoryFolder: 'Agent',
        memorySummaryFile: 'Agent Memory Summary.md',
        memoryDetailFile: 'Agent Memory.md',
        enablePromptTools: true,
        allowPromptCreation: false,
        enableCustomTools: true,
        customToolsFolder: 'Agent/Tools',
        // [ENRICH] defaults
        activePreset: undefined,                  // auto-select
        enrichSkipReviewIfAllGreen: false,        // safety default
        enrichContextMaxChars: 50000,
    },

    summarizePrompt: {
        id: 'default-summarize',
        name: 'Summarize',
        prompt: "You are an expert summarizer. Provide a concise, clear summary of the following text.",
        outputDestination: 'under',
        outputFormat: 'callout',
        ragCitationStyle: 'header',
        ragWorkflow: 'standard',
        useEmbeddings: false,
        ragScope: 'global',
        ragStrategy: 'top_k',
        ragRetrievalMode: 'chunks',
        ragMaxBatches: 5,
        temperature: 0.5,
        reasoningEnabled: true,
        customBatchSize: 0,
        openInModal: false
    },

    fixGrammarPrompt: {
        id: 'default-grammar',
        name: 'Fix Grammar',
        prompt: "You are an expert editor. Correct any spelling mistakes and grammatical errors.",
        outputDestination: 'replace',
        outputFormat: 'markdown',
        ragCitationStyle: 'header',
        ragWorkflow: 'standard',
        useEmbeddings: false,
        ragScope: 'global',
        ragStrategy: 'top_k',
        ragRetrievalMode: 'chunks',
        ragMaxBatches: 5,
        temperature: 0.5,
        reasoningEnabled: true,
        customBatchSize: 0,
        openInModal: false
    },

    // [GRAMMAR] Дефолт модуля грамматики: нормализованная копия дефолтов.
    grammarSettings: normalizeGrammarSettings(undefined),

    paraphrasePrompt: {
        id: 'default-paraphrase',
        name: 'Paraphrase',
        prompt: "Generate 5-8 paraphrased versions of the input sentence.\nOUTPUT FORMAT: Valid JSON array of strings only.",
        outputDestination: 'replace',
        outputFormat: 'markdown',
        ragCitationStyle: 'header',
        ragWorkflow: 'standard',
        useEmbeddings: false,
        temperature: 0.5,
        reasoningEnabled: true,
        customBatchSize: 0,
        openInModal: true
    },

    customPrompts: [
        {
            id: 'custom-demo-rag',
            name: "Explain with Context (RAG)",
            prompt: "Using the provided context, explain the following concept in detail:\n\n{{selection}}",
            outputDestination: 'under',
            outputFormat: 'callout',
            ragCitationStyle: 'nearest-wikilink',
            ragWorkflow: 'standard',
            useEmbeddings: true,
            ragScope: 'global',
            ragStrategy: 'top_k',
            ragRetrievalMode: 'chunks',
            ragMaxBatches: 8,
            temperature: 0.5,
            reasoningEnabled: true,
            customBatchSize: 0,
            openInModal: false
        }
    ],

    commandChains: [],

    commandArchive: DEFAULT_ARCHIVE_PRESETS,

    maxInputChars: 8000,
    requestTimeout: 60,
    defaultModel: '',
    debugMode: false,
    utilityProvider: undefined,
    utilityModel: '',

    // [UX-4 FIX] Default: false — не раздражать опытных пользователей.
    // См. комментарий в NoteAIAssistantSettings.confirmClearChat.
    confirmClearChat: false,

    // ════════ [PDF-LAYOUT] Layout reverse-engineering defaults ════════
    // Все default: true (opt-out) — пользователь может отключить в settings.
    wholeChapterMode: true,
    // [F3 FIX] Увеличено с 3 → 5: vet-учебники часто имеют главы 10-20 страниц,
    // 3 — слишком мало для whole chapter mode.
    maxWholeChapterPages: 5,
    maxChapterChars: 50000,
    // [PR-25 / Q22] Thematic book preference defaults
    thematicBookBoostEnabled: true,
    thematicBookBoostMultiplier: 2.0,
    // [DOMAIN-BOOST] Domain-based thematic boost defaults.
    // Domain match — composition on top of class match.
    //   - domain-only: thematicBookBoostMultiplier × 1.25
    //   - both (class+domain): thematicBookBoostMultiplier × 1.5
    // See LibraryThematicTags.ts (DOMAIN_BOOST_MULTIPLIER, DOMAIN_BOOST_BOTH_MULTIPLIER).
    domainBookBoostEnabled: true,
    domainBookBoostMultiplier: 1.25,
    domainBookBoostBothMultiplier: 1.5,
    // customDomainTagMapping: undefined — uses domainRegistry tags as-is (default).
    // [v1.2] showAdvancedSettings: false — REMOVED (field never read)
    // [PR-30 / Q22] Advanced library settings defaults
    enableSecondaryWordSearch: true,
    // [Ф1 / гигиена] типизированное поле — дефолт true (прежнее поведение
    // чтения `!== false` семантически идентично отсутствию ключа = true).
    bodySearchCacheEnabled: true,
    enablePreviousMainTransfer: true,
    autoFreshSearchOnClass1Miss: true,
    continuationDetection: true,
    adaptiveHeadingDetection: true,
    fontFamilyHeadingSignal: true,
    heightHistogramHeading: true,
    sectionMarkersDetection: true,
    paragraphDetection: true,
    tocCrossReference: true,

    // [SEARCH-V2 / Фаза 0] Группа настроек поискового движка (Док. 5, Часть V).
    // Значения — стартовые дефолты; все роллаут-флаги OFF (G0-инвариант —
    // поведение поиска не меняется). Spread-копия: у группы только
    // примитивные поля, но паттерн копирования единый для вложенных групп
    // (TAIL-TYPES-1: без shared-ссылок с DEFAULT_*).
    searchEngine: { ...DEFAULT_SEARCH_ENGINE_SETTINGS },

    // [P1.4 ROLLBACK] pdfExtractionSettings — default config.
    // Используется PdfTranslationHelper.ts. См. DEFAULT_PDF_EXTRACTION_SETTINGS выше.
    pdfExtractionSettings: DEFAULT_PDF_EXTRACTION_SETTINGS,

    // [PHASE 1 / prompt-system] Tag-routed prompts — default config.
    // Реальное значение импортируется в main.ts из promptModules.ts
    // (DEFAULT_PROMPT_MODULE_CONFIG) при loadSettings, чтобы избежать
    // циклической зависимости types.ts → promptModules.ts.
    // Здесь оставляем undefined — main.ts заполнит при необходимости.
    promptModuleConfig: undefined,

    // [ENRICH] Конфигурация пресетов обогащения.
    // Заполняется в main.ts.loadSettings() через normalizeEnrichPresetConfig().
    // Здесь undefined — поле в интерфейсе объявлено как optional (с версии P0.2),
    // так что `as any as` каст больше не нужен. main.ts заполнит его при первой
    // загрузке; runtime-читатели должны использовать опц. цепочку либо полагаться
    // на нормализацию в loadSettings().
    enrichPresetConfig: undefined,

    // [G8] Custom Chapter Action Prompts — 3 default prompts for new users.
    // [R0.1] Wired DEFAULT_CHAPTER_ACTION_PROMPTS — previously was [], user
    // never saw the 3 nice defaults (key terms, student summary, NADVI compare).
    chapterActionPrompts: [...DEFAULT_CHAPTER_ACTION_PROMPTS],

    // [v2] AI avatar — was undeclared in v1, now surfaced in Chat tab.
    aiAvatar: DEFAULT_AI_AVATAR,

    // [SPRINT-3] Custom assistant name for sidetab header (getDisplayText).
    // Default 'AI Assistant' — user can override in Settings → Chat tab.
    assistantName: 'AI Assistant',

    // [ВОЛНА 14 / UI-ЧЕРДАК] Видимость элементов «чердака» чата — дефолты ON
    // (вид чата не меняется после обновления). См. поля в интерфейсе выше.
    chatShowModelSelector: true,
    chatShowCommands: true,
    chatShowAgentButton: true,

    // [v2] settingsLevel uses 'technical' instead of 'expert'.
    // Old 'expert' values are migrated to 'technical' in loadSettings().
    settingsLevel: 'basic',
};

// ==========================================================================
// [v1.2] Removed v2 wrapper aliases (getLibrarianReplyMode, setLibrarianReplyMode,
// getLibrarianSettings, setLibrarianSettings, getPersona, setPersona).
//
// These 6 functions were declared in v2 as helpers for a planned rename
// (groundingMode → librarianReplyMode, companion → librarian, companionPersona
// → persona), but the rename was abandoned mid-migration. No callers existed.
// Storage field names (groundingMode, companion, companionPersona) are the
// canonical names — read/write them directly on settings.
// ==========================================================================
