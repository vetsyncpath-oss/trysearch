// ============================================================================
//  types/searchEngine.ts
//
//  [SEARCH-V2 / Фаза 0] Настройки поискового движка (Документ 5, Часть V).
//
//  Самодостаточный модуль БЕЗ импортов (паттерн types/grammar.ts):
//    - interface SearchEngineSettings + DEFAULT_SEARCH_ENGINE_SETTINGS
//    - normalizeSearchEngineSettings — чистая идемпотентная функция
//    - resolveSearchEngineSettings — типизированный резолвер для плагина
//
//  Почему отдельный файл, а не types/settings.ts: normalize должна быть
//  unit-тестируемой без Obsidian (контракт SettingsMigrator.migrateSettings,
//  Документ 6 / F3). types/settings.ts тянет провайдеров/промпты/companion —
//  тесты стали бы зависеть от всего графа. Прецедент — normalizeGrammarSettings
//  в types/grammar.ts. types/settings.ts импортирует и реэкспортирует этот
//  модуль; проводка в миграцию — SettingsMigrator.ts (паттерн chatAdvanced).
//
//  Жизненный цикл роллаут-флагов (Док. 5, V.4):
//    1. Ввод: поле в схеме, дефолт OFF, чтение через гейт if (se.xxx).
//    2. Ворота фазы пройдены → дефолт ON в DEFAULT_SEARCH_ENGINE_SETTINGS;
//       явные пользовательские OFF не трогаются (канал отката без git).
//    3. Флаг живёт ≥2 фазы после включения (окно отката).
//    4. Удаление: поле уходит из интерфейса и UI; ключ в data.json — orphan
//       (безопасно, прецедент librarySearch в types/settings.ts:104-111).
//    5. Ворота каждой фазы включают проверку «флаг OFF воспроизводит базовое
//       поведение» (условие обратимости).
//
//  ⚠️ [F10 FIX / ВОЛНА 7] Честная шапка (было: «ВСЕ роллаут-флаги в
//  дефолтах — false» — при фактических 12+ true; док-дрейф, = S2/E-4).
//  Инвариант ОДНОНАПРАВЛЕННЫХ ФЛАГОВ: каждый флаг ON обязан иметь ЯВНУЮ
//  строку в DEFAULT_SEARCH_ENGINE_SETTINGS ниже с комментарием ворот
//  (G-номер), которыми он включён; обратное переключение OFF — только
//  через явный пользовательский OFF в data.json (канал отката без git,
//  окно ≥2 фазы) или git-revert фазы. НЕверные строки ниже — баг.
// ====================================================================

/**
 * [SEARCH-V2] Настройки поискового движка (Док. 5, Часть V).
 * Вводится фазами Ф0–Ф8; нормализация — normalizeSearchEngineSettings.
 *
 * Комментарии полей указывают фазу-потребителя (карта потребления — Док. 5, V.7).
 * Поля, чей потребитель ещё не реализован, читаются ТОЛЬКО трейсом/GoldenRunner.
 */
export interface SearchEngineSettings {
    // ── Роллаут-флаги фаз (technical; жизненный цикл — V.4) ──

    /** Ф1: приём filename/list/callout-каналов в фильтре MatchKind (:1336). */
    matchKindChannels: boolean;
    /** Ф2: kind-кэш + два пула кандидатов (книги/статьи). */
    kindAwareCollection: boolean;
    /** Ф3: расширенный пасс на шаге [3] (экс-PASS 3 + explosion едины). */
    unifiedExtendedPass: boolean;
    /** Ф4: domain = буст + тег domainPriority, без исключений. */
    domainPriorityMode: boolean;
    /** Ф5: пирамида L0–L3 + inChapterScore. */
    pyramidVerification: boolean;
    /** Ф6: evidence per-concept (max по алиасам внутри концепта).
     * [FIX P3-11 / OVERHAUL] Уточнение области OFF: флаг управляет
     * per-concept ДИАГНОСТИКОЙ evidence (пер-концептные декомпозиции,
     * density-взвешивание, uncovered-токены в evidence) — концептный
     * headingBoost (pow(3) с капом 6) применяется при наличии концептов
     * НЕЗАВИСИМО от флага. Прежняя формулировка подразумевала «OFF →
     * токен-формула дословно» — это не так: коллектор всегда передаёт
     * концепты (реальный эффект OFF см. computeRawChapterEvidence opts). */
    perConceptEvidence: boolean;
    /** Ф6: book-first порядок к ИИ + intent-разворот. */
    kindDispatchOrder: boolean;
    /** Ф7: якорные бусты A2/A3 в computeBookPrior. */
    anchorSignals: boolean;
    /** Ф7: теги #приоритет (H1/H2) → priorityTagBoost + bypass L0. */
    priorityTags: boolean;

    /** [HOTFIX-12 / TOKEN-STEM-ORDER — запрос пользователя 2026-09-11]
     * Стемминг токенов + буст порядка слов в заголовке.
     *
     * ВКЛ (default):
     *   (а) непокрытые словарём токены запроса («бактериального») участвуют в
     *       per-concept evidence СО стеммингом (раньше — только концепты;
     *       токен не давал вклада в headingScore/coverage);
     *   (б) порядок «токен + словарное слово» из запроса, совпадающий с их
     *       порядком в заголовке («бактериального цистита» → глава «острый
     *       бактериальный цистит»), даёт orderBonus к evidence: ×1.3 порядок
     *       сохранён, ×1.5 — соседние слова (точная фраза).
     *
     * OFF: дословно прежнее поведение (токены не считаются, буста порядка
     * нет) — канал отката.
     */
    tokenOrderBoost: boolean;

    /** [HOTFIX-11 / Ф3 — 2026-09-11] Расширенный пасс как «дополнительный шанс»
     * при малой полке, БЕЗ блокировки ответа (запрос пользователя).
     *
     * ВКЛ (default): при 1..N-1 каскадных кандидатах цепочка НЕ запускается
     * до ответа — ответ стартует сразу по найденным кандидатам, а расширенный
     * пасс (chapter explosion, включая domain-scoped под-пасс E6) выполняется
     * В ФОНЕ; если полка выйдет < N результатов (extendedPassMinCandidates),
     * найденные расширением главы ПОДГРУЖАЮТСЯ в полку (событие expansionReady
     * + Notice + бейдж «+N» на кнопке полки). Синхронная цепочка остаётся
     * ТОЛЬКО для случая «0 кандидатов» (ответу не на чем стоять) — поведение
     * для 0-случая не меняется.
     *
     * [FIX P2-9 / OVERHAUL] Уточнение области действия (прежде текст обещал
     * безусловно): фоновый режим работает для DEEP-сессий (обязательное
     * условие: бандл имеет КУРСОР — фоновый пасс расширяет cursor.shelf,
     * без курсора расширению некуда подгружаться). Не-deep запросы без
     * курсора (обязательный случай «0 кандидатов» остаётся синхронным в
     * обоих режимах) — при 1..N-1 кандидатах цепочка исполняется синхронно
     * до ответа (ВП-2: осознанный размен полнота/задержка). Код триггера:
     * Collector resolveExtendedPassTrigger — гейт opts.deepMode.
     *
     * OFF: прежняя семантика — при 1..N-1 кандидатах цепочка (explosion →
     * domain → body) выполняется синхронно ДО ответа; результат body-скана
     * при кандидатах>0 отбрасывается (наследие базовой линии).
     *
     * Примечание: пер-вызов override — LibraryGatherOptions.deferredExtendedPass
     * (GoldenRunner/LexicalSweepRunner передают false для детерминизма).
     */
    deferredExtendedPass: boolean;

    /** [ВОЛНА 10 / DOMAIN-R2 — 2026-09-24] Условный ВТОРОЙ фоновой раунд при
     * малой полке — форс-переход ИСХОДНОГО запроса в domain search (правка
     * владельца к волне 9: «не по parents терминам, а по оригинальным
     * концептам»). ВКЛ: если после фонового раунда 1 полка ВСЁ ЕЩЁ <
     * extendedPassMinCandidates — через 1600 мс (2× окна волны 9 — «с большим
     * распределением по времени») запускается раунд 2: домены и термы
     * ОРИГИНАЛЬНЫХ концептов запроса (не родители, не explosion-повтор) →
     * доменные translation-файлы → body-поиск с AND-фильтром main-концептов →
     * найденные главы ДОГРУЖАЮТСЯ на полку (expansionReady + метка
     * extendedPass). НЕ зависит от parentsAsConcepts (каналы ортогональны).
     * Anti-staleness: повторные проверки курсора/полки до и после поиска;
     * yield рендеру между шагами. OFF (default) — один раунд, как в волне 9;
     * механизмы анти-фриза работают независимо от этого тумблера. */
    deferredDomainRound2: boolean;

    /** [ITER-2 / PROGRESSIVE-REDESIGN — 2026-11-30] Максимум автоматических
     * фоновых волн подгрузки на один запрос (1–5, целое; default 3). Волны
     * идут цепочкой ПОСЛЕ первого ответа, пока полка не достигнет
     * extendedPassMinCandidates ПОДДЕРЖАННЫХ записей (гейт единый с основным
     * поиском: supportedResultCount считает только direct/parent-confirmed).
     * Волна 1 — раунд родителей/topics, волна 2 — форс-домен по оригинальным
     * концептам, волна 3+ — повтор domain-прохода. Между волнами пауза
     * (800 мс) и llmBusy-гейт: тяжёлый проход не стартует в активный LLM-ход.
     * Тупик-детект: domain-волна без новых записей останавливает цепочку.
     * Заменяет собой кнопку «подгрузить ещё»: полка дорастает сама. */
    deferredMaxWaves: number;
    /** [ITER-3 / TIME-BOX] Общий бюджет фоновой цепочки волн, мс (0 = без
     * бюджета). Редкие термины не достигают порога достаточности — без
     * бюджета цепочка гоняет все волны до тупика. Default 15000. */
    deferredChainBudgetMs: number;

    /** [HOTFIX-13 / PARENTS-AS-CONCEPTS — 2026-09-11] Родители как полноценные
     * концепты нового раунда поиска (запрос пользователя).
     *
     * ВКЛ (default): расширенный пасс строит из parents всех main-концептов
     * ПОЛНЫЕ концепты (словарные алиасы/синонимы/класс/домен) и прогоняет их
     * через ПОЛНЫЙ цикл поиска (searchByTerms → evidence/headingBoost →
     * diversity/concentration/orderBonus → thematic-бусты → coverageFilter),
     * затем проверяет сочетание родителей в заголовках и тексте главы:
     * единственный родитель, два разных, один anatomy или многословный ключ.
     * Допуск также требует подтверждения исходного запроса в тексте.
     *
     * OFF: прежняя семантика executeChapterExplosion (заголовочный скан с
     * собственной формулой 50+30p+15b) — канал отката дословно.
     */
    parentsAsConcepts: boolean;

    // ── Поведенческие режимы (advanced) ──

    /** D1: default false — полный обход с бустом (качество > скорость). */
    domainFastPath: boolean;

    // ── Калибровка пирамиды (advanced) ──

    /** D2: L1-лимит, default 20 (clamp 5–50). */
    pyramidTopN: number;
    /** D2: L2-лимит, default 10 (clamp 3–20). */
    pyramidTopM: number;
    /** D2: жёсткий потолок очереди (top-N + теги), default 30 (clamp 20–50). */
    pyramidMaxQueue: number;

    // ── Kind-веса (advanced) ──

    /** D3: α — вес статей в kindGroupWeight, default 1.0 (clamp 0.5–1.5). */
    kindArticleWeight: number;
    /** D3: β — вес книг при article-intent, default 0.9 (clamp 0.5–1.5). */
    kindBookWeightBeta: number;

    // ── Капы бустов (advanced) ──

    /** [ВОЛНА 16 / R-4] Гейт капа thematic-бустов (class/domain/both),
     * отдельный от domainPriorityMode. Дефолт ON. Прежде кап включал
     * «доменный» флаг (4 несвязанные функции сразу, settings-overlap
     * §5.2/F-3); унаследованный явный domainPriorityMode=false переносит
     * прежнюю семантику (кап выкл) через alias в normalizeSearchEngineSettings
     * — ПОКА пользователь не тронет этот тумблер (явное значение сильнее). */
    thematicCapEnabled: boolean;
    /** D4 + THEMATIC-V2 + HOTFIX-12: потолок итогового thematic-буста
     * (class/domain/both), clamp 1–10.
     * [HOTFIX-12 2026-09-11] Дефолт 10.0 (верх диапазона) — кап ПО УМОЛЧАНИЮ
     * не клэмпит ни один слайдер (class/domain/both до ×8, текст до ×10):
     * «предельные» значения задают сами слайдеры, кап — ОПЦИОНАЛЬНЫЙ ручной
     * потолок, который пользователь сознательно опускает ниже. Прежние
     * дефолты (3.0 → 6.0) молча замораживали слайдер ×8 на 6.0 — кейс
     * «настройки мертвы» (см. applyThematicV2CapMigration). */
    domainBoostCap: number;
    /** D5 + PRIORITY-V2 + HOTFIX-12: кап settings.priorityTagBoost (слайдер
     * 1.0–3.0, дефолт буста ×1.25), clamp 1–3.
     * [HOTFIX-12] Дефолт 3.0 (верх диапазона) — по умолчанию не клэмпит
     * слайдер; опциональный ручной потолок (прежде 1.3/2.0 замораживали
     * буст). */
    priorityTagCap: number;
    /** Ф7: отдельный кап якорного вклада в bookPrior, default 1.25 (clamp 1–2). */
    anchorBoostCap: number;

    // ── Evidence / формула (technical) ──

    /** D8: плотность в evidence per-concept, default 0.2 (clamp 0–1). */
    evidenceDensityWeight: number;
    /** λ — presence-IDF в inChapterScore, старт 0.6 (clamp 0–2), калибровка Ф8. */
    inChapterLambda: number;
    /** μ — co-page proximity в inChapterScore, старт 0.3 (clamp 0–2). */
    inChapterMu: number;
    /** ν — notInHeading в inChapterScore, старт 0.2 (clamp 0–2). */
    inChapterNu: number;

    // ── Пороги пассов (technical) ──

    /**
     * Триггер расширенного пасса «кандидатов < N», default 5.
     * (бывш. константа MIN_RESULTS_FOR_BROADENING в коде; clamp 1–20, целое).
     *
     * [HOTFIX-11] При deferredExtendedPass=ON N имеет двойную семантику:
     * (а) синхронная цепочка — только при 0 кандидатов (N не влияет);
     * (б) фоновый расширенный пасс — запуск при полке < N результатов
     * (запрос пользователя: «дополнительный шанс при <5 hits на полке»).
     */
    extendedPassMinCandidates: number;

    // ── Диагностика (technical) ──

    /**
     * Ф0: декомпозиция скора по каждому кандидату — в канал [Lib]
     * (DebugLogger.lib; расширение существующего канала, НЕ нового) + в
     * bundle.trace для GoldenRunner. Не влияет на поведение.
     */
    debugScoreTrace: boolean;

    // ── [MISS-REPORT / волна 5] Кураторский этап miss-report-петли ──

    /** Кураторский этап miss-report-петли (Task 19 триагетта + writers).
     * ВКЛ: при выполненных условиях (гистерезис D пройден; есть A/B/C-
     * кандидаты; триггер — пост-запросный дебаунс или ручной запуск
     * LibraryRetriever.runMissReportCurator()) этап запускается — автоприём
     * A (провенанс auto-form/batch-id/откат) + пакет куратору B/C. OFF:
     * этап ПРОПУСКАЕТСЯ — промахи копятся в missreport-log.json (чистое
     * наблюдение), словарь не пишется, пакет не генерируется.
     * Дефолт OFF (V.4: канал отката до сознательного включения). */
    missReportCuratorEnabled: boolean;
    /** D-гистерезис: промах actionable при >=N РАЗЛИЧНЫХ строках запроса. */
    missReportHysteresisMin: number;
    /** Кап автоприёмов класса A за один прогон кураторского этапа. */
    missReportAutoAcceptCap: number;

    // ── [RS / волна 6] LLM-страховка слабого покрытия (rescue-stage) ──

    /** [RS / волна 6] Тумблер rescue-стейджа (V.4: дефолт OFF — канал
     * отката; паттерн missReportCuratorEnabled волны 5). ВКЛ: при
     * полном триггере R1 ∧ (R2 ∨ R3 ∨ R4) и passed-guard'ах — ОДИН
     * карантинный LLM-раунд; ВЫКЛ: стейдж пропускается целиком
     * (0 LLM-вызовов, 0 записей, выдача байт-в-байт). */
    rescueEnabled: boolean;
    /** R1: порог coverageScore (default 0.5 — цифра владельца). */
    rescueCoverageThreshold: number;
    /** R4: порог margin'а полки shelf[1]/shelf[0] (default 0.6). */
    rescueMarginThreshold: number;
    /** Кэп LLM-термов раунда (default 10). */
    rescueMaxTerms: number;
    /** Таймаут LLM-вызова rescue, мс (default 15000). */
    rescueLlmTimeoutMs: number;

    // ── [ВОЛНА 7] Solo-исключение многословных родителей (раунд родителей) ──

    /** Устаревший ключ настроек: сохранён для совместимости с data.json.
     * Допуск одного многословного родителя является общим правилом и не
     * зависит от этого значения; исходные концепты проверяются всегда. */
    multiWordParentSoloPass: boolean;

    // ── [ВОЛНА 18 / RELATIONS] Отношения запроса ──

    /** [ВОЛНА 18 / RELATIONS] Тумблер отношений запроса («X при Y» —
     * тир-лестница конъюнкции; «разница между X и Y» — демоут маркерного
     * концепта + консолидация двух глав). Дефолт ON — тиры мягкие
     * (худший случай = прежний порядок кандидатов, полка не пустеет);
     * OFF — весь новый код за guard'ом, поведение байт-в-байт v1.9.1.
     * Миграция data.json не нужна: unknown-ключ игнорируется, явный
     * false уважается (контракт normalize). */
    relationMode: boolean;

    /** [ВОЛНА 18-d / COMPARISON-ROUNDS] Сравнение — обособленный пайплайн:
     * «разница между X и Y» ищется ДВУМЯ почти параллельными раундами
     * (один на участника, каждый со своим скоупом концептов/скор-токенов)
     * вместо одного смешанного раунда — глава второго участника не
     * штрафуется за отсутствие термов первого. Дефолт ON; OFF — канал
     * отката к одиночному раунду + консолидации B волны 18 (поведение
     * v1.9.4). Требует relationMode=ON (тир-машина/детект выше по цепи).
     * Миграция data.json не нужна: unknown-ключ игнорируется, явный
     * false уважается (контракт normalize). */
    relationComparisonRounds: boolean;

    /** [ВОЛНА 19 / ARTICLE-ROUTINE] Статья-запрос («статья про X», paper,
     * publication — БЕЗ «обзор») — особое состояние + обособленная рутина:
     * [FIX P3-15 / OVERHAUL] Уточнение: «БЕЗ обзор» относится к РУТИНЕ; мягкий
     * [Ф6] detectKindIntent (preferKind-перестановка пулов) «обзор»-семейство
     * ВСЁ ЕЩЁ включает — «обзор литературы по X» идёт article-first в мягком
     * смысле (IntentResolver:498, осознанный статус-кво волны 19), но НЕ
     * попадает в обособленную рутину статей.
     * маркер вида («статья») не попадает в концепты (дроп в Intake), отбор
     * кандидатов — только статьи (книги → альтернативы). Дефолт ON; OFF —
     * мягкий [Ф6] kind-intent (β=0.9 + перестановка пулов, v1.9.5).
     * Миграция data.json не нужна: unknown-ключ игнорируется, явный false
     * уважается (контракт normalize). */
    articleRoutine: boolean;

    /** [ВОЛНА 20 / ZERO-HIT CASCADE — Layer 0→1] Кеш BM25 дал 0 попаданий →
     * линейный стем-движок (findRareTerms: exact + стем RU ≥6, без словарного
     * гейта) по тем же .translations.md. Закрывает слепую зону кеша (терм
     * вне словарного индекса / словарный терм в косвенных падежах).
     * Дефолт ON — жалоба владельца была именно про полноту; OFF — кеш-ветка
     * байт-в-байт v1.9.8 (без фолбэка). Миграция data.json не нужна:
     * unknown-ключ игнорируется, явный false уважается (контракт normalize). */
    bodyLinearFallbackEnabled: boolean;

    /**
     * [KS-3 / Спринт 1 §5.3] L2-warm-up словаря линейного движка: 'off'
     * (default — eager-обход корпуса в пути запроса больше НЕ существует;
     * Фаза 1 работает по L0-termPages или L1-ленивой доборке ≤ 48 книг) |
     * 'idle' — фоновая сборка словаря всего корпуса после старта
     * (setTimeout 0 + yield на файл + отмена при первом пользовательском
     * запросе). Optional: unknown-ключ игнорируется нормализатором —
     * миграция data.json не нужна.
     */
    bodyLinearWarmup?: 'off' | 'idle';

    /**
     * [Спринт 1 §11.2 / §6.6] Таблица весов классов концептов В ГЛАВЕ
     * (in-chapter), НЕ наследуемая от body-градации: species ×1,5,
     * anatomy ×1,3, drug/lab ×1,2, nosology ×1,0 (anchor ×0,6),
     * subsubject/intent ×0,8. Partial-переопределения по классам;
     * undefined → DEFAULT_IN_CHAPTER_CLASS_WEIGHTS (ChapterRoleMapper).
     * Optional: unknown-ключ игнорируется нормализатором.
     */
    inChapterClassWeights?: Partial<Record<string, number>>;

    /** [FIX P2-2 / OVERHAUL] Фантомный флаг РЕАЛИЗОВАН в схеме настроек.
     * Прежде код коллектора читал `(qs.se as any).mapBoost === false` при
     * отсутствии поля в SearchEngineSettings/DEFAULT/BOOLEAN_FIELDS —
     * нормализатор вырезает unknown-ключи, OFF был недостижим (множитель
     * до ×2.5 выполнялся всегда, комментарий «Флаг OFF → ×1» лгал).
     * Теперь поле существует, дефолт ON (байт-в-байт прежнее поведение),
     * OFF — честное отключение map-буста (ранжирующий тир строк карты).
     * Миграция не нужна: unknown-ключ игнорировался, явный false уважается. */
    mapBoost: boolean;

    /** [FIX P2-2 / OVERHAUL] То же для фантомного гейта topics-pass:
     * `(qs.se as any).topicsPass !== false` в ExtendedPass. Дефолт ON —
     * прежнее поведение; OFF — topics-pass (eager-map-канал подгрузки)
     * отключается явно. */
    topicsPass: boolean;

    /** [Ф2b / REWORK — концентрационный скоринг deep search]
     *
     * ВКЛ: body-конвейер ранжируется концентрацией (спека
     * audit-chat5-implementation-spec.md §4, решения Р2-3+1/Р3-1/Р4-2/Р5-3/
     * Р6-3/Р9-2):
     *   - страница: CD = gmean_main(d_c) × gmean_add(d_a + ε_a) × ln(1 + Σ TF_c)
     *     (d = TF/КБ, стем-подсчёт; ε: species 0.3, прочие 0.5; additional
     *     с корпусным df > 0.6 исключаются из gmean_add — антишум);
     *   - глава: G = max CD × (1 + ln(1 + coPages)), coPages ≤ 10; глава =
     *     секция уровня L (computeChapterLevel), файл-без-outline =
     *     псевдо-глава; дедуп полки по L-главам;
     *   - заголовок записи: пилюля окна [L, L+2] (resolvedTopic) +
     *     подзаголовок chapterTitle (объемлющая L-пилюля);
     *   - упраздняется: bodyBoost-мультипликатор и swap V6/H-19 в
     *     deepBodyConfirmation, species-штраф body-полки (видовой сигнал —
     *     только ε-вес additional);
     *   - REFERENCES: пометка (pageFlags v6 / isLikelyReferences), скор
     *     не меняется (Р5-3). [S2-E / Спринт 2 — уточнение] верно только
     *     при bodyReferencesPolicy='badge'; default 'exclude' (гейт P0-b
     *     Спринта 1) — страницы-литературы исключаются из body-кандидатов.
     *
     * Кандидатная фаза не меняется: BM25 scorePage — recall-канал (per-file
     * отбор 30 страниц), линейный стем-движок — фолбэк со старым скорингом
     * (Р7-1). Требует bodySearchCacheEnabled (CD считается в searchInFiles
     * над уже прочитанными текстами страниц); при выключенном кеше —
     * деградация на прежний скоринг полки.
     *
     * OFF (default): байт-в-байт прежнее поведение всех затронутых точек.
     * Миграция data.json не нужна: unknown-ключ игнорируется, явное
     * значение уважается (контракт normalize). Ф3 (спека §5) переключит
     * дефолт после ≥2 недель наблюдения. */
    deepSearchConcentrationMode: boolean;

    /** [ВОЛНА 20 / ZERO-HIT CASCADE — Layer 1→2 ТЕРМИНАЛ] Конвейер вернул
     * пустой бандл → obsidian substring-скан по обычным заметкам vault
     * (obsidianScanMarkdownFiles, полка заметочного уровня). Терминальная
     * точка на выходе gather() закрывает все мёртвые концы (включая 🔍
     * Force Deep Search). forceLibraryMode=ON → скип (намерение «только
     * аутлайны»); forceBodySearch обходит гейт ненадёжного якоря (ручное
     * действие = полная глубина). Дефолт ON — владелец высоко оценил
     * обсидиан-полку; OFF — терминал без obsidian-слоя (статус-кво v1.9.8).
     * Миграция data.json не нужна (контракт normalize). */
    obsidianTerminalFallbackEnabled: boolean;

    /**
     * [S2-E / Р5-3 — Спринт 2] Политика REFERENCES-страниц (списки литературы,
     * детектор: годы ≥8 И ≥3 года/КБ — isLikelyReferences/pageFlags v6):
     *   - 'exclude' (default) — страницы-литературы исключаются из
     *     body-кандидатов (жёсткий гейт P0-b Спринта 1, замечание R4);
     *     наблюдаемость: счётчик referencesExcluded + журнал первых 10
     *     заголовков исключённых страниц за сессию (ручная проверка владельцем
     *     на ложные срабатывания — таблицы с годами рискуют попасть под
     *     исключение);
     *   - 'badge' — прежнее поведение Р5-3 до-P0-b: страница НЕ исключается,
     *     помечается бейджем «[литература]» (ConfirmedHit.isReferences),
     *     скор не меняется — канал A/B и отката.
     * Оба движка (кеш searchInFiles + линейный findRareTerms) уважают
     * политику. Миграция data.json: unknown-ключ → дефолт 'exclude'.
     * Через ≥2 недель наблюдения — фиксация default (план: exclude).
     */
    bodyReferencesPolicy?: 'exclude' | 'badge';
}

/**
 * [SEARCH-V2] Дефолты группы. [F10 FIX / ВОЛНА 7] Честная шапка (было:
 * «ВСЕ роллаут-флаги — false (G0-инвариант)» при фактических 12+ true —
 * док-дрейф из аудита, = S2/E-4). Инвариант: флаги ОДНОНАПРАВЛЕННЫЕ —
 * включены явно поимённо ниже с номерами ворот; каждый ON читаем в этом
 * списке, обратное переключение — только пользовательским OFF в data.json
 * (окно отката ≥2 фазы) либо git-revert фазы. СТАРТОВЫЕ λ/μ/ν — точки
 * входа для weight-sweep Ф8, не истина.
 */
export const DEFAULT_SEARCH_ENGINE_SETTINGS: SearchEngineSettings = {
    // [Ф8 / V.4 шаг 2 — ворота G1–G7 пройдены] Дефолты переключены на ON.
    // Явные пользовательские OFF в data.json НЕ трогаются — это и есть канал
    // отката без git (V.4 шаг 2). Поля живут в схеме ≥2 фазы (окно отката),
    // затем — orphan-key removal (шаг 4, прецедент librarySearch).
    // Ф8-дополнение: мёртвые OFF-ветки (PASS 3, Phase 2 re-rank, аварийный
    // якорь-фолбэк, findPageWithTerms) физически удалены — полный откат
    // поведения только через git-revert фазы (III.0.4).
    // [Э1.3 / D-3 / W-1 — 2026-09-19] findPageWithTerms теперь УДАЛЁН и из
    // LibraryRetriever, и из миграционной typeof-ветки ChatView: строка выше
    // перестала быть док-дрейфом и стала фактом (аудит U-3 закрыт).
    matchKindChannels: true,   // G1 закрыты (каналы filename/list/callout)
    kindAwareCollection: true, // G2 (kind-каскад + кэш + секции полки)
    unifiedExtendedPass: true, // G3 (расширенный пасс, 2-of-N, цепочка)
    domainPriorityMode: true,  // G4 (домен = приоритет, superset-гарантия)
    pyramidVerification: true, // G5 (пирамида L0–L3 + inChapterScore)
    perConceptEvidence: true,  // G6 (evidence per-concept + единая шкала)
    kindDispatchOrder: true,   // G6 (book-first + intent-разворот)
    anchorSignals: true,       // G7 (якорные бусты A2/A3)
    priorityTags: true,        // G7 (теги #приоритет H1/H2)

    // [HOTFIX-12 — 2026-09-11] Стемминг токенов + буст порядка слов
    // («бактериального цистита» → «острый бактериальный цистит»).
    // OFF — канал отката к прежнему поведению дословно.
    tokenOrderBoost: true,

    // [HOTFIX-11 — 2026-09-11] Прямое указание пользователя: расширенный пасс
    // как дополнительный шанс при <5 результатов на полке, ответ стартует
    // сразу по найденным кандидатам. OFF — канал отката к блокирующей цепочке.
    deferredExtendedPass: true,

    // [ВОЛНА 10 / DOMAIN-R2 → ITER-2] Раунд 2 (форс-домен) — теперь вторая
    // волна автоматической цепочки и включён по умолчанию. Тумблер сохранён:
    // OFF вырезает domain-волны из цепочки (останутся родители/topics + cap).
    deferredDomainRound2: true,

    // [ITER-2 / PROGRESSIVE-REDESIGN] Автоподгрузка волнами до порога
    // (default 3; волна 1 — родители/topics, 2 — домен, 3+ — повтор домена).
    deferredMaxWaves: 3,
    deferredChainBudgetMs: 15_000,

    // [HOTFIX-13 — 2026-09-11] Родители как полноценные концепты нового
    // раунда (полный цикл поиска + 2-of-N сочетание). OFF — прежний
    // заголовочный скан executeChapterExplosion (канал отката).
    parentsAsConcepts: true,

    // Поведенческие режимы
    domainFastPath: false, // D1: OFF — полный обход с бустом

    // Калибровка пирамиды (D2)
    pyramidTopN: 20,
    pyramidTopM: 10,
    pyramidMaxQueue: 30,

    // Kind-веса (D3)
    kindArticleWeight: 1.0,
    kindBookWeightBeta: 0.9,

    // Капы бустов (D4/D5/Ф7 + THEMATIC-V2/PRIORITY-V2 + HOTFIX-12 2026-09-11)
    // [HOTFIX-12] Дефолты — верх диапазона: кап не вмешивается, пока
    // пользователь сознательно не опустит его («настройки мертвы» — кейс
    // запечатлённых дефолтов 3.0/6.0/1.3/2.0, клэмпивших слайдеры).
    // [ВОЛНА 16 / R-4] Гейт капа — отдельное поле (дефолт ON), не «доменный» флаг.
    thematicCapEnabled: true,
    domainBoostCap: 10.0,
    priorityTagCap: 3.0,
    anchorBoostCap: 1.25,

    // Evidence / формула (D8, λ/μ/ν, D10)
    evidenceDensityWeight: 0.2,
    inChapterLambda: 0.6,
    inChapterMu: 0.3,
    inChapterNu: 0.2,

    // Пороги пассов
    extendedPassMinCandidates: 8,

    // Диагностика (Ф0)
    debugScoreTrace: false,

    // [MISS-REPORT / волна 5] Кураторский этап (V.4: дефолт OFF — канал
    // отката; словарь не меняется miss-report-путём, пока владелец не
    // включит сознательно).
    missReportCuratorEnabled: false,
    missReportHysteresisMin: 2,
    missReportAutoAcceptCap: 25,

    // [RS / волна 6] Rescue-stage (V.4: дефолт OFF — канал отката;
    // RS-код не выполняется, пока владелец не включит сознательно).
    rescueEnabled: false,
    rescueCoverageThreshold: 0.5,
    rescueMarginThreshold: 0.6,
    rescueMaxTerms: 10,
    rescueLlmTimeoutMs: 15000,

    // [ВОЛНА 7] Solo-исключение многословных родителей (V.4: дефолт OFF —
    // канал отката; раунд родителей не меняет поведения до включения).
    multiWordParentSoloPass: false,

    // [ВОЛНА 18 / RELATIONS] Отношения запроса: конъюнкция «X при Y» и
    // сравнение «разница между X и Y». Дефолт ON (тиры мягкие, худший
    // случай = прежний порядок); OFF — канал отката без миграции.
    relationMode: true,

    // [ВОЛНА 18-d / COMPARISON-ROUNDS] Сравнение — два раунда поиска
    // (по одному на участника) + консолидация двух глав. Дефолт ON;
    // OFF — одиночный раунд + консолидация B волны 18 (v1.9.4).
    relationComparisonRounds: true,

    // [ВОЛНА 19 / ARTICLE-ROUTINE] Статья-запрос — обособленная рутина
    // (дроп маркера вида + отбор только статей, книги → альтернативы).
    // Дефолт ON; OFF — мягкий [Ф6] kind-intent v1.9.5.
    articleRoutine: true,

    // [ВОЛНА 20 / ZERO-HIT CASCADE] Каскад нулевого результата: кеш (BM25,
    // словарный гейт) → линейный стем по переводам → obsidian substring по
    // заметкам vault. Оба дефолта ON — решение владельца (Task 48: «да,
    // запускай по рекомендациям»; жалоба — полнота, обсидиан-полка оценена
    // высоко). Слои срабатывают ТОЛЬКО при нулевом результате — обычные
    // запросы платят 0. OFF каждого — канал отката к v1.9.8 побайтово.
    bodyLinearFallbackEnabled: true,
    obsidianTerminalFallbackEnabled: true,
    // [FIX P2-2 / OVERHAUL] Реализация фантомных флагов (дефолт ON =
    // байт-в-байт прежнее поведение, см. докблоки полей выше).
    mapBoost: true,
    topicsPass: true,
    // [Ф2b / REWORK] default OFF — поэтапный выкат Р8-1: фаза наблюдения
    // (miss-report/DebugLogger) перед переключением дефолта в Ф3.
    deepSearchConcentrationMode: false,
    // [S2-E / Р5-3 — Спринт 2] default 'exclude' — жёсткий гейт P0-b Спринта 1;
    // 'badge' — канал A/B и отката к до-P0-b поведению (бейдж без штрафа).
    bodyReferencesPolicy: 'exclude',
};

/** Диапазоны clamp для числовых полей (V.2). Ключи — имена полей. */
const NUMBER_CLAMPS: Partial<Record<keyof SearchEngineSettings, [number, number]>> = {
    pyramidTopN: [5, 50],
    pyramidTopM: [3, 20],
    pyramidMaxQueue: [20, 50],
    kindArticleWeight: [0.5, 1.5],
    kindBookWeightBeta: [0.5, 1.5],
    domainBoostCap: [1, 10],
    priorityTagCap: [1, 3],
    anchorBoostCap: [1, 2],
    evidenceDensityWeight: [0, 1],
    inChapterLambda: [0, 2],
    inChapterMu: [0, 2],
    inChapterNu: [0, 2],
    extendedPassMinCandidates: [1, 20],
    deferredMaxWaves: [1, 5],
    deferredChainBudgetMs: [0, 60000],
    missReportHysteresisMin: [2, 10],
    missReportAutoAcceptCap: [1, 100],
    rescueCoverageThreshold: [0.1, 0.9],
    rescueMarginThreshold: [0.2, 0.95],
    rescueMaxTerms: [3, 20],
    rescueLlmTimeoutMs: [3000, 60000],
};

/** Булевы поля группы (typeof-проверка + дефолт при невалидности). */
const BOOLEAN_FIELDS: Array<keyof SearchEngineSettings> = [
    'matchKindChannels',
    'kindAwareCollection',
    'unifiedExtendedPass',
    'domainPriorityMode',
    'thematicCapEnabled', // [ВОЛНА 16 / R-4] гейт капа thematic-бустов
    'pyramidVerification',
    'perConceptEvidence',
    'kindDispatchOrder',
    'anchorSignals',
    'priorityTags',
    'tokenOrderBoost',
    'domainFastPath',
    'deferredExtendedPass',
    'deferredDomainRound2',
    'parentsAsConcepts',
    'debugScoreTrace',
    'missReportCuratorEnabled',
    'rescueEnabled',
    'multiWordParentSoloPass',
    'relationMode', // [ВОЛНА 18 / RELATIONS] конъюнкция + сравнение
    'relationComparisonRounds', // [ВОЛНА 18-d] сравнение: два раунда поиска
    'articleRoutine', // [ВОЛНА 19] статья-запрос: рутина статей
    'bodyLinearFallbackEnabled', // [ВОЛНА 20] Layer 0→1: кеш 0 hits → линейный стем
    'obsidianTerminalFallbackEnabled', // [ВОЛНА 20] Layer 1→2: терминальный obsidian-скан
    'mapBoost',    // [FIX P2-2 / OVERHAUL] map-буст: ранжирующий тир строк карты
    'topicsPass',  // [FIX P2-2 / OVERHAUL] topics-pass: eager-map-канал подгрузки
    'deepSearchConcentrationMode', // [Ф2b / REWORK] концентрационный скоринг (CD/G/L-главы)
];

/**
 * [SEARCH-V2] Нормализация группы searchEngine — чистая идемпотентная функция
 * (прецеденты: normalizeGrammarSettings, normalizePromptModuleConfig).
 *
 * Контракт:
 *   - undefined / null / не-объект → полные дефолты;
 *   - typeof-проверки boolean: невалидное → дефолт;
 *   - числа clamp в диапазонах NUMBER_CLAMPS (NaN/Infinity → дефолт);
 *     extendedPassMinCandidates округляется до целого;
 *   - unknown-ключи игнорируются (не копируются в результат);
 *   - идемпотентна: normalize(normalize(x)) === normalize(x).
 *
 * @param raw сырое значение settings.searchEngine из data.json (или undefined).
 */
export function normalizeSearchEngineSettings(raw: unknown): SearchEngineSettings {
    const result: SearchEngineSettings = { ...DEFAULT_SEARCH_ENGINE_SETTINGS };
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        return result;
    }
    const input = raw as Record<string, unknown>;

    // Булевы поля: только typeof 'boolean' принимается, иначе дефолт.
    for (const key of BOOLEAN_FIELDS) {
        const v = input[key];
        if (typeof v === 'boolean') {
            (result as unknown as Record<string, unknown>)[key] = v;
        }
    }

    // [ВОЛНА 10 / DOMAIN-R2] Совместимость с v1.4: сохранённый в data.json
    // deferredExplosionRound2=true трактуется как включённый deferredDomainRound2
    // (волна 10 сменила канал раунда 2: explosion-повтор → форс-домен по
    // оригинальным концептам) — владельцу не нужно переключать тумблер заново.
    // Не-boolean и false — alias не срабатывает (дефолт OFF); unknown-ключ
    // по-прежнему не копируется в результат (контракт normalize).
    if (typeof input.deferredDomainRound2 !== 'boolean' && input.deferredExplosionRound2 === true) {
        result.deferredDomainRound2 = true;
    }

    // [ВОЛНА 16 / R-4] Alias унаследованной семантики капа: ДО разъединения
    // (LibraryThematicTags: capEnabled = se?.domainPriorityMode === true)
    // явный false доменного флага означал «кап выключен» — переносим это
    // состояние, ПОКА новый тумблер thematicCapEnabled не записан явно
    // (явное значение сильнее alias: сознательный выбор пользователя не
    // затирается при каждой загрузке). Идемпотентен: читает только сырье.
    if (typeof input.thematicCapEnabled !== 'boolean' && input.domainPriorityMode === false) {
        result.thematicCapEnabled = false;
    }

    // Числовые поля: typeof 'number' + конечность + clamp.
    for (const key of Object.keys(NUMBER_CLAMPS) as Array<keyof SearchEngineSettings>) {
        const v = input[key];
        if (typeof v === 'number' && Number.isFinite(v)) {
            const [min, max] = NUMBER_CLAMPS[key]!;
            let clamped = Math.min(max, Math.max(min, v));
            if (key === 'extendedPassMinCandidates' || key === 'deferredMaxWaves' || key === 'deferredChainBudgetMs') {
                clamped = Math.round(clamped);
            }
            (result as unknown as Record<string, unknown>)[key] = clamped;
        }
    }

    // [S2-E / Р5-3 — Спринт 2] Строковое enum-поле: только валидные значения
    // ('exclude' | 'badge'), иначе дефолт 'exclude' (контракт unknown-ключа
    // сохранён — не-строка/иная строка не копируется).
    if (input.bodyReferencesPolicy === 'exclude' || input.bodyReferencesPolicy === 'badge') {
        result.bodyReferencesPolicy = input.bodyReferencesPolicy;
    }
    if (input.bodyLinearWarmup === 'off' || input.bodyLinearWarmup === 'idle') {
        result.bodyLinearWarmup = input.bodyLinearWarmup;
    }
    if (input.inChapterClassWeights && typeof input.inChapterClassWeights === 'object'
        && !Array.isArray(input.inChapterClassWeights)) {
        const entries = Object.entries(input.inChapterClassWeights as Record<string, unknown>)
            .filter(([key, value]) => /^[a-z][a-z0-9_]*$/i.test(key)
                && typeof value === 'number' && Number.isFinite(value) && value >= 0);
        if (entries.length) result.inChapterClassWeights = Object.fromEntries(entries) as Record<string, number>;
    }

    return result;
}

/**
 * [SEARCH-V2] Типизированный резолвер для плагина (Док. 5, V.6):
 * «getSearchEngineSettings(): SearchEngineSettings на плагине; чтение из уже
 * нормализованного this.settings.searchEngine». Этот хелпер — тело геттера:
 * defensive-нормализация на случай частично сконструированного settings
 * (юнит-тесты, ранний onload) — normalize(undefined) даёт дефолты.
 *
 * @param settings this.settings плагина (или undefined/null).
 */
export function resolveSearchEngineSettings(
    settings: { searchEngine?: unknown } | null | undefined,
): SearchEngineSettings {
    return normalizeSearchEngineSettings(settings?.searchEngine);
}

// ══ [HOTFIX-12 / DEAD-SETTINGS — запрос пользователя 2026-09-11] ════════════
//
// Диагноз кейса «thematic boost settings по факту мертвы»: data.json
// пользователя хранит ЗАПЕЧАТЛЁННЫЙ старый default капа (любой saveSettings
// под старой сборкой записывает полную группу searchEngine; normalize
// честно сохраняет валидное число 3.0 в диапазоне 1–10) →
// computeThematicBoostByKind клэмпит слайдер class ×8 → ×3.0 — «какое бы
// значение ни устанавливал, оно остаётся одним и тем же». Тот же механизм
// держал priorityTagCap 1.3/2.0 ниже слайдера буста (1.0–3.0).
//
// Решение: ОДНОРАЗОВАЯ миграция запечатлённых дефолтов к верху диапазона
// (кап по умолчанию не вмешивается в слайдеры; опустить его — осознанный
// выбор пользователя). Признак thematicV2CapMigrated (корень settings,
// НЕ внутри группы — normalize вырезает unknown-ключи) защищает сознательный
// возврат пользователя к 3.0/1.3 от повторного подъёма.

/** Прежние дефолты domainBoostCap, которые migration поднимает к 10.0. */
export const THEMATIC_V2_LEGACY_DOMAIN_CAPS = [3.0, 6.0];
/** Прежние дефолты priorityTagCap, которые migration поднимает к 3.0. */
export const THEMATIC_V2_LEGACY_PRIORITY_CAPS = [1.3, 2.0];

/**
 * [HOTFIX-12] Одноразовая миграция капов бустов к «невмешательству».
 *
 * Поднимает domainBoostCap/priorityTagCap, если те равны ЗАПЕЧАТЛЁННОМУ
 * дефолту прошлой сборки (точное совпадение значения; произвольные
 * пользовательские капы — напр. 4.5 — не трогаются):
 *   domainBoostCap  3.0 | 6.0  → 10.0 (верх диапазона)
 *   priorityTagCap  1.3 | 2.0  →  3.0 (верх диапазона)
 *
 * [F7 FIX / ВОЛНА 7] Возврат дополнен firstRun = !alreadyMigrated, а
 * КОНТРАКТ записи флага изменён: вызывающий обязан персистить флаг при
 * firstRun=true — независимо от migrated (было: «только при migrated=true»).
 * Причина: слайдер setLimits(1.0, 10.0, 0.1) делает 3.0/6.0 ЛЕГИТИМНЫМИ
 * позициями — пользователь, осознанно опустивший кап, при перезапуске
 * получал «миграцию» обратно к максимуму (прогон аудита: 3.0/6.0
 * реализуемы, флаг не ставился — migrated=false; сценарий F7 подтверждён).
 * С firstRun флаг ставится уже после первого прогона — вторая попытка
 * «миграции» не повторится. Проверка реального SettingsMigrator — при его
 * появлении в архиве (вне архива — caveat аудита).
 *
 * @param se               нормализованная группа searchEngine
 * @param alreadyMigrated  true, если флаг thematicV2CapMigrated уже стоит
 *                         (тогда функция — чистый no-op; firstRun=false)
 * @returns                { settings: возможно-изменённая группа (копия),
 *                          migrated: была ли реально поднята хотя бы одна капа,
 *                          firstRun: был ли это первый прогон (= !alreadyMigrated) }
 *                          Вызывающий (SettingsMigrator) обязан при
 *                          firstRun=true записать флаг в корень settings и
 *                          сохранить data.json — ДАЖЕ если migrated=false.
 */
export function applyThematicV2CapMigration(
    se: SearchEngineSettings,
    alreadyMigrated: boolean,
): { settings: SearchEngineSettings; migrated: boolean; firstRun: boolean } {
    if (alreadyMigrated) return { settings: se, migrated: false, firstRun: false };

    let migrated = false;
    const result: SearchEngineSettings = { ...se };

    if (THEMATIC_V2_LEGACY_DOMAIN_CAPS.some(v => se.domainBoostCap === v)) {
        result.domainBoostCap = 10.0;
        migrated = true;
    }
    if (THEMATIC_V2_LEGACY_PRIORITY_CAPS.some(v => se.priorityTagCap === v)) {
        result.priorityTagCap = 3.0;
        migrated = true;
    }
    // [F7 FIX] firstRun=true: флаг будет поставлен — независимо от того,
    // подняли ли мы капы (осознанный выбор пользователя больше не
    // перезатирается при следующем перезапуске).
    return { settings: result, migrated, firstRun: true };
}
