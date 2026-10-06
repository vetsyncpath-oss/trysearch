/**
 * SearchEngineSection.ts
 *
 * [SEARCH-V2 / Фаза 0 — Док. 5, Часть V / V.5] Секция настроек поискового
 * движка. Единое место для всех настроек движка (закрывает scatter V.1/F9:
 * настройки поиска жили в LibraryRagSection + LibrarianSection +
 * ThematicBookBoostSection).
 *
 * [HOTFIX 8.1 / полевые испытания Ф8] Секция расширена из Ф0-минимума:
 *   - Роллаут-флаги Ф1–Ф7 — теперь ТУМБЛЕРЫ (было: read-only статус; после
 *     закрытия ворот G1–G7 пользователь обязан иметь канал включения без
 *     ручного редактирования data.json — именно из-за read-only статуса
 *     пользователь не мог включить kindAwareCollection → «деления на
 *     книги/статьи не происходит»).
 *   - Калибровка: капы бустов (D4/D5/Ф7) и kind-веса (D3) — слайдеры
 *     (advanced). Раньше «регулировка boost в настройках» была возможна
 *     только для legacy thematic-буста (ThematicBookBoostSection), а капы
 *     Ф4/Ф7 менялись только в data.json.
 *   - Пирамида/λ/μ/ν/пороги пассов — technical-уровень ( sweep Ф8 и
 *     отладка; обычному пользователю не нужны).
 *
 * Уровни видимости (shouldShowLevel / normalizeLevel):
 *   basic     — ничего (поиск «просто работает»);
 *   advanced  — тумблеры флагов + калибровка капов/весов;
 *   technical — debugScoreTrace + пирамида/λ/μ/ν + пороги пассов.
 *
 * ⚠️ Обратимость: флаг OFF воспроизводит базовое поведение (ворота фаз).
 * Кнопки «включить/выключить все» — массовое переключение для удобства
 * A/B-сравнения с базовой линией (golden-протокол Ф0).
 */

import { Setting, ButtonComponent, Notice } from 'obsidian';
import type NoteAIAssistantPlugin from '../main';
import { Card, InfoBox, normalizeLevel } from './SettingsBase';
import { BODY_SEARCH_CACHE_VERSION } from '../library/BodySearchCache';
import {
    resolveSearchEngineSettings,
    type SearchEngineSettings,
} from '../types';

/**
 * Роллаут-флаги по фазам. [HOTFIX 8.1] Теперь с тумблером: ворота G1–G7
 * закрыты (Документ 5, V.4 шаг 2 — дефолты ON в DEFAULT_SEARCH_ENGINE_SETTINGS),
 * канал включения/отключения — UI (раньше был read-only, что блокировало
 * включение kindAwareCollection без правки data.json).
 */
const ROLLOUT_FLAGS: Array<{
    flag: keyof SearchEngineSettings;
    phase: string;
    label: string;
    desc: string;
    /** [ВОЛНА 16 / R-2] Родительский флаг подчинённого тумблера
     * (при OFF родителя тумблер дизейблится с пометкой). */
    requires?: keyof SearchEngineSettings;
}> = [
    {
        flag: 'matchKindChannels', phase: 'Ф1',
        label: 'Каналы filename/list/callout в MatchKind-фильтре',
        desc: 'ВКЛ: кандидаты из filename-совпадений, списков и callout-блоков попадают в воронку (раньше отбрасывались из-за несоответствия kind-меток). OFF — базовое поведение.',
    },
    {
        flag: 'kindAwareCollection', phase: 'Ф2',
        label: 'Kind-кэш + два пула кандидатов',
        desc: 'ВКЛ: тип файла (книга/статья) определяется ДО скоринга (каскад: свойство «тип» во frontmatter → структурный признак → maxReferencedPage → бинарный подсчёт страниц PDF) и записи полки делятся на секции «📚 Книги» / «📄 Статьи». OFF — единый список, kind пост-поиском.',
    },
    {
        flag: 'unifiedExtendedPass', phase: 'Ф3',
        label: 'Расширенный пасс на шаге [3]',
        desc: 'ВКЛ: единый расширенный пасс (экс-PASS 3 + chapter explosion) с 2-of-N-условием и query-цепочкой (extended → domain → body). OFF — расширенный пасс по базовой семантике.',
    },
    {
        flag: 'domainPriorityMode', phase: 'Ф4',
        label: 'Domain = буст + тег (без исключений)',
        desc: 'ВКЛ: домен запроса (гематология/онкология/…) даёт буст книгам доменных тегов + тег domainPriority на полке. OFF — домен работает только в fallback. [ВОЛНА 16 / R-4] Кап thematic-бустов больше НЕ связан с этим флагом — отдельный тумблер «Кап thematic-буста» в секции «Тематический boost».',
    },
    {
        flag: 'pyramidVerification', phase: 'Ф5',
        label: 'Пирамида верификации L0–L3',
        desc: 'ВКЛ: топ-N кандидатов проходят постраничную верификацию (inChapterScore: presence-IDF λ + co-page proximity μ + notInHeading ν) до сортировки. OFF — bodyCheckPass по базовой семантике (только штрафники 0.7).',
    },
    {
        flag: 'perConceptEvidence', phase: 'Ф6',
        label: 'Evidence per-concept (max по алиасам)',
        desc: 'ВКЛ: evidence = Σ по концептам (внутри max по алиасам) + плотность × evidenceDensityWeight. OFF — токен-формула дословно.',
    },
    {
        flag: 'kindDispatchOrder', phase: 'Ф6',
        label: 'Book-first порядок к ИИ',
        desc: 'ВКЛ: при смешанной выдаче книги отправляются ИИ раньше статей + intent-разворот («статья про X» → article-intent). OFF — порядок по скору.',
    },
    {
        flag: 'anchorSignals', phase: 'Ф7',
        label: 'Якорные бусты A2/A3',
        desc: 'ВКЛ: теги активной заметки ∩ теги книги (A2) и [[Book.pdf]]-ссылки якоря (A3) дают отдельный множитель bookFactor с капом anchorBoostCap. OFF — без якорного вклада.',
    },
    {
        flag: 'priorityTags', phase: 'Ф7',
        label: 'Теги #приоритет',
        desc: 'ВКЛ: ручной приоритетный тег (frontmatter книги или в строке заголовка главы) → priorityTagBoost (кап priorityTagCap) + bypass L0-очереди. OFF — тег игнорируется. [PRIORITY-V2] Имена тегов и буст настраиваются в секции «Тематический boost» (priorityTagNames / priorityTagBoost).',
    },
    {
        flag: 'deferredExtendedPass', phase: 'Ф3/HOTFIX-11',
        label: 'Расширенный пасс — дополнительный шанс (фон)',
        desc: 'ВКЛ (default): при 1..N-1 найденных кандидатах ответ стартует СРАЗУ по ним, а расширенный пасс (расширение пула глав: карцинома → родители >образование и т.п.) выполняется В ФОНЕ и ПОДГРУЖАЕТ найденные главы на полку (Notice + бейдж «+N» на кнопке 📚 + метка 🔎+ у записей). Порог — «полка < N результатов» (слайдер «Порог расширенного пасса»). При 0 кандидатов каскад остаётся синхронным (ответу не на чем стоять). OFF — прежнее поведение: вся цепочка (расширение → домен → body) блокирует ответ; при 1..N-1 кандидатах её результат отбрасывался — чистая потеря времени.',
    },
    {
        // [ВОЛНА 10 / DOMAIN-R2] Раунд 2 — opt-in: форс-переход ИСХОДНОГО
        // запроса в domain search по ОРИГИНАЛЬНЫМ концептам (правка владельца
        // к волне 9: не parents-термины и не повтор explosion). Планировка —
        // «с большим распределением по времени»: отложенный старт 1200 мс,
        // окно 1600 мс между раундами (2× волны 9), yield рендеру между шагами.
        flag: 'deferredDomainRound2', phase: 'Ф3/HF11-R2D',
        label: 'Второй раунд: форс-домен по оригинальным концептам',
        desc: 'ВКЛ: если после фонового расширенного раунда 1 полка ВСЁ ЕЩЕ меньше порога — через 1600 мс запускается ВТОРОЙ раунд: исходный запрос форс-переходом направляется в DOMAIN SEARCH (домены и термы — ОРИГИНАЛЬНЫХ концептов запроса, не родители и не explosion-повтор): доменные книги → их переводы → body-поиск по всем main-концептам (AND-фильтр), найденные главы ДОГРУЖАЮТСЯ на полку (бейдж «+N», метка 🔎+, сниппет-контекст в tooltip). Кооперативно: удвоенное окно дыхания 1600 мс, yield рендеру между шагами, повторные проверки курсора до и после поиска. НЕ зависит от parentsAsConcepts. OFF (default) — один раунд, как прежде. Анти-фризные механизмы (отложенный старт, yield, bulk-загрузка страниц) работают всегда. [ВОЛНА 16 / R-2] Действует только при ВКЛ «Расширенный пасс — дополнительный шанс (фон)»: без фонового раунда 1 раунду 2 не из чего возникать.',
        requires: 'deferredExtendedPass',
    },
    {
        flag: 'tokenOrderBoost', phase: 'HOTFIX-12',
        label: 'Стемминг токенов + буст порядка слов в заголовке',
        desc: 'ВКЛ (default): (а) непокрытые словарём токены запроса («бактериального») участвуют в evidence СО стеммингом — раньше в per-concept режиме они не давали вклада ВООБЩЕ; (б) порядок «токен + словарное слово» из запроса, совпадающий с их порядком в заголовке («бактериального цистита» → глава «острый бактериальный цистит»), даёт orderBonus: ×1.3 порядок сохранён, ×1.5 — соседние слова (точная фраза). Обратный порядок — без буста (не штраф). OFF — дословно прежнее поведение (канал отката).',
    },
    {
        flag: 'parentsAsConcepts', phase: 'HOTFIX-13',
        label: 'Родители как полноценные концепты (раунд родителей)',
        desc: 'ВКЛ (default): расширенный пасс строит из parents всех main-концептов ПОЛНЫЕ концепты (словарные алиасы/синонимы/класс/домен) и прогоняет их через ПОЛНЫЙ цикл поиска (поиск → evidence/headingBoost → diversity/concentration/orderBonus → thematic-бусты → coverageFilter), затем фильтрует по СОЧЕТАНИЮ: 1 родитель → найден; 2 → ОБА; ≥3 → хотя бы 2 РАЗНЫХ в заголовке или цепочке заголовков (словарь или headingchain). Пример: «карцинома гепатоидной железы» → концепты [опухоль, гепатоидная железа] → главы, где сочетаются оба. Работает и в синхронном (0 кандидатов), и в фоновом (мало на полке) режимах. OFF — прежний заголовочный скан executeChapterExplosion (канал отката).',
    },
    {
        // [ВОЛНА 7 / multiWordParentSoloPass — hotfix v1.2.1] V.4 — default
        // OFF; активен только при parentsAsConcepts=ON. Поле читается
        // normalizeSearchEngineSettings (types/searchEngine.ts), этот тумблер —
        // UI-канал включения (до v1.2.1 — только правкой data.json).
        flag: 'multiWordParentSoloPass', phase: 'Ф3/HF13-7',
        label: 'Solo-исключение многословных родителей (раунд родителей)',
        desc: 'ВКЛ: кандидат раунда родителей проходит БЕЗ полного сочетания (2-of-N), если сматченный родитель — многословный ключ («дыхательная недостаточность»), а исходный концепт-ребёнок («асфиксия») найден в главе (heading/цепочка ИЛИ тело, окно ±1 глава, fail-closed при ошибке). Кап 3 исключения на раунд; метка _parentRoundException в трейсе, счётчик parentsRoundSoloExceptions в воронке. OFF (default) — прежнее правило сочетания (2 → ОБА; «карцинома гепатоидной железы» не меняется). Пример: «асфиксия у собак» → глава «Дыхательная недостаточность» проходит solo. [ВОЛНА 16 / R-2] Действует только при ВКЛ «Родители как полноценные концепты» — раунд родителей должен существовать.',
        requires: 'parentsAsConcepts',
    },
    {
        // [HOTFIX-14] Единственный флаг без UI-канала — раньше менялся только
        // через data.json (D1 default OFF).
        flag: 'domainFastPath', phase: 'Ф4/D1',
        label: 'Domain fast path (D1)',
        desc: 'ВКЛ: при доменном запросе и доменных тегах книги — быстрый путь сразу к domain-scoped body search (пропускает часть каскада). OFF (default) — полный обход с доменным бустом (Ф4/D4). Канал для A/B-сравнения скорости против полноты. [ВОЛНА 16 / R-2] Ветка fast path живёт ВНУТРИ domainPriorityMode=ON — требует «Domain = буст + тег» = ВКЛ.',
        requires: 'domainPriorityMode',
    },
    {
        // [ВОЛНА 18 / RELATIONS] Отношения запроса: конъюнкция «X при Y» и
        // сравнение «разница между X и Y». Дефолт ON (тиры мягкие — худший
        // случай = прежний порядок кандидатов); OFF — канал отката без
        // миграции data.json. Телеметрия: [Relation]-строки в [Lib]-логах.
        flag: 'relationMode', phase: 'ВОЛНА 18',
        label: 'Отношения запроса («X при Y», «разница между X и Y»)',
        desc: 'ВКЛ (default): (а) конъюнкция «X при Y» — тир-лестница ранжирования: глава с ОБЕИМИ main в заголовке → ×4, один в заголовке + второй в body → ×2.5, иначе прежний порядок; «лечение при пиометре» — body главы ОБЯЗАН содержать subsubject (присутствие ×1.8 / отсутствие ×0.7, мягко — полка не пустеет); (б) сравнение «разница между X и Y» — маркер («разница») больше НЕ ищется как main, ответ собирается из ДВУХ глав (или AB-главы) с инструкцией сравнения. Тиры/консолидация видны в [Lib]-логах ([Relation]-строки). OFF — дословно прежнее поведение (OR-поиск без связей, байт-в-байт).',
    },
    {
        // [ВОЛНА 18-d / COMPARISON-ROUNDS] Сравнение — обособленный пайплайн:
        // ДВА почти параллельных раунда поиска (один на участника) вместо
        // одного смешанного. Дефолт ON; OFF — канал отката к v1.9.4
        // (одиночный раунд + консолидация runner-up). Телеметрия:
        // [Relation] cmp: rounds … в [Lib]-логах.
        flag: 'relationComparisonRounds', phase: 'ВОЛНА 18-d',
        label: 'Сравнение: два раунда поиска (по одному на участника)',
        desc: 'ВКЛ (default): «разница между X и Y» — обособленный пайплайн: запускаются ДВА почти параллельных раунда (раунд A ищет только X, раунд B — только Y; термы другого участника исключены из скоринга — глава второго участника больше не штрафуется за отсутствие первого), победители раундов сливаются в ответ из ДВУХ глав с инструкцией сравнения; курсор — на первом упомянутом участнике. Сбой пайплайна/rescue-раунд/активный курсор — автоматически прежний одиночный раунд. OFF — поведение v1.9.4: один смешанный раунд + консолидация runner-up из общего списка кандидатов. [ВОЛНА 16 / R-2] Требует «Отношения запроса» = ВКЛ (детект comparison выше по цепи).',
        requires: 'relationMode',
    },
    {
        // [ВОЛНА 19 / ARTICLE-ROUTINE] Статья-запрос — особое состояние +
        // обособленная рутина: маркер вида («статья») дропается из концептов,
        // отбор кандидатов — только статьи (книги → альтернативы). Дефолт
        // ON; OFF — мягкий [Ф6] kind-intent v1.9.5 (β=0.9 + пулы).
        // Телеметрия: [Article]-строки в [Lib]-логах.
        flag: 'articleRoutine', phase: 'ВОЛНА 19',
        label: 'Статьи: отдельная рутина (маркер вида → статьи, книги → альтернативы)',
        desc: 'ВКЛ (default): «статья про X» (paper, publication; «обзор» — двусмысленное слово, остаётся в мягком kind-intent) — обособленная рутина: слово «статья» больше НЕ работает как контент-концепт (subsubject/nosology — не ищется в заголовках и теле глав), поисковые термы — только смысл X; кандидаты делятся по виду документа: СТАТЬИ идут в ответ (полка/или deep из статей), КНИГИ — в альтернативы с пометкой «запрос статьи: источник — книга». Статей нет / не резолвятся / сбой / rescue-раунд / курсор — автоматически прежний отбор (книги конкустрируют, уже без «статья»-концепта). Второго поиска нет — меняется только отбор. OFF — поведение v1.9.5: мягкий kind-intent (β=0.9 книгам, article-пул первым), «статья» остаётся в концептах.',
    },
    {
        // [ВОЛНА 20 / ZERO-HIT CASCADE — Layer 0→1] Кеш BM25 (словарный гейт)
        // дал 0 попаданий → линейный стем-движок по тем же .translations.md.
        // Дефолт ON (жалоба владельца — полнота). Телеметрия: [Body] cache
        // engine 0 hits → linear stem-fallback в [Lib]-логах.
        flag: 'bodyLinearFallbackEnabled', phase: 'ВОЛНА 20',
        label: 'Кеш 0 попаданий → линейный стем-поиск по переводам',
        desc: 'ВКЛ (default): если кеш-движок BM25 (индексирует только словарные токены) не нашёл НИЧЕГО — автоматически запускается линейный стем-движок по тем же переводным файлам (321 .translations.md): точные слова + стемы русских слов ≥6 символов («лимфоцитоз» найдёт «лимфоцитозе/лимфоцитозом»). Закрывает слепую зону: терм вне словаря или в косвенном падеже был невидим кешу. Срабатывает ТОЛЬКО при нулевом результате — обычные запросы ничего не платят. Телеметрия: [Body] cache engine 0 hits → linear stem-fallback + aliasesInDictIndex k/N в [Cache]-логах. OFF — кеш без фолбэка (v1.9.8): терм вне словарного индекса снова невидим.',
    },
    {
        // [ВОЛНА 20 / ZERO-HIT CASCADE — Layer 1→2 терминал] Пустой бандл на
        // выходе конвейера → obsidian substring-скан по заметкам vault.
        // Дефолт ON (обсидиан-полка высоко оценена владельцем). Телеметрия:
        // [Lib] terminal zero-result → obsidian scan fallback.
        flag: 'obsidianTerminalFallbackEnabled', phase: 'ВОЛНА 20',
        label: 'Терминальный obsidian-скан при нулевом результате',
        desc: 'ВКЛ (default): конвейер вернул ПУСТОЙ результат (включая кнопку 🔍 Force Deep Search — раньше она давала худший из маршрутов для редких терминов) — последний слой: substring-скан по обычным заметкам vault (весь .md кроме переводов/.obsidian/Templates, полка заметочного уровня, та самая «полка с гораздо большим числом вариантов»). Порядок слоёв: кеш → линейный стем по переводам → obsidian по заметкам (переводы = выверенный корпус с PDF-навигацией, заметки — шире корпусом). forceLibraryMode (только аутлайны) — слой пропускается; явный forceBodySearch обходит гейт ненадёжного якоря. Всё ещё пусто — честный miss + запись в miss-report с причиной (layer0-blindzone «терм вне словарного индекса» / not-in-corpus «нет нигде»). OFF — терминал без obsidian-слоя (v1.9.8): пустые ответы остаются пустыми.',
    },
    {
        // [FIX P2-2 / OVERHAUL] Реализация фантомного флага: код читал
        // mapBoost с 5-й волны, но поля не существовало в схеме — OFF был
        // недостижим (normalizer вырезает unknown-ключи).
        flag: 'mapBoost', phase: 'OVERHAUL',
        label: 'Map-буст: ранжирующий тир строк карты глав',
        desc: 'ВКЛ (default): кандидаты, спасённые по строкам eager-карты глав (map-rescue T1/T2/speciesConfirmed с глушением дублей), получают буст до ×2.5 — глава, чья строка карты («Алопеция … стр 120») прямо подтверждает термы запроса, поднимается над кандидатами без подтверждения. OFF — map-буст отключён (×1 у всех: полезно при сомнении в честности полок, собранных map-каналом). До OVERHAUL этого тумблера НЕ существовало: код проверял несуществующее поле — OFF был недостижим, а комментарий «Флаг OFF → ×1» лгал.',
    },
    {
        // [FIX P2-2 / OVERHAUL] Реализация фантомного гейта topics-pass.
        flag: 'topicsPass', phase: 'OVERHAUL',
        label: 'Topics-пасс: подгрузка по ключам eager-карты',
        desc: 'ВКЛ (default): быстрый канал подгрузки глав по ключевым словам строк карты (O(1)-лукапы eager-индекса, без чтения файлов) — включается при малой полке и пустом раунде родителей. OFF — topics-пасс не запускается (глубину дают domain/body-уровни). До OVERHAUL поле не существовало в схеме настроек — гейт в коде читал его через as any и всегда проходил.',
    },
];

/** Слайдер числовой настройки searchEngine (кэп/вес/порог). */
interface SliderSpec {
    key: keyof SearchEngineSettings;
    name: string;
    desc: string;
    min: number;
    max: number;
    step: number;
    decimals: number;
    phase: string;
    /** [ВОЛНА 16 / R-2] Родительский флаг: при OFF слайдер дизейблится
     * с пометкой «требует X=ON» (связи — settings-overlap §5.5). */
    requires?: keyof SearchEngineSettings;
}

/** Калибровочные слайдеры advanced-уровня (капы бустов + kind-веса). */
const CALIBRATION_SLIDERS: SliderSpec[] = [
    // [ВОЛНА 16 / R-3] domainBoostCap переехал в секцию «Тематический boost»
    // (к множителям, которые он клэмпит); [R-3] priorityTagCap — в подсекцию
    // «Приоритетный тег» той же секции; [R-1] bookTopicWeightMax удалён
    // (мёртвая настройка — потребителей в рантайме нет, settings-overlap F-1).
    {
        key: 'anchorBoostCap', phase: 'Ф7',
        name: 'Кап якорного буста (A2/A3)',
        desc: 'Потолок якорного вклада в bookFactor (теги активной заметки ∩ теги книги + [[Book.pdf]]-outlinks якоря). [ВОЛНА 16 / R-2] Требует «Ф7 · Якорные бусты A2/A3» = ВКЛ (кап без флага не потребляется).',
        min: 1, max: 2, step: 0.05, decimals: 2,
        requires: 'anchorSignals',
    },
    {
        key: 'kindArticleWeight', phase: 'Ф6/D3',
        name: 'Вес статей (α)',
        desc: 'kindGroupWeight для статей в смешанной выдаче. 1.0 — нейтрально; <1 приглушает статьи относительно книг.',
        min: 0.5, max: 1.5, step: 0.05, decimals: 2,
    },
    {
        key: 'kindBookWeightBeta', phase: 'Ф6/D3',
        name: 'Вес книг при article-intent (β)',
        desc: 'Множитель книг, когда запрос явно про статьи («статья/обзор/publication…»). <1 приглушает книги под article-intent.',
        min: 0.5, max: 1.5, step: 0.05, decimals: 2,
    },
    {
        key: 'extendedPassMinCandidates', phase: 'Ф3',
        name: 'Порог расширенного пасса',
        desc: 'Минимум результатов, при котором расширенный пасс НЕ запускается. [HOTFIX-11] При включённом отложенном режиме = порог «полки» (запуск фоновой подгрузки при полке < N глав, default 5 = запрос пользователя «<5 hits»); при 0-кандидатном каскаде N не влияет. [ВОЛНА 16 / R-2] Порог 2-of-N эффективен только при «Ф3 · Расширенный пасс на шаге [3]» = ВКЛ (unified-семантика; OFF — порог 1).',
        min: 1, max: 20, step: 1, decimals: 0,
        requires: 'unifiedExtendedPass',
    },
];

/** [ВОЛНА 16 / R-5] Слайдеры петель качества (волны 5–6): параметры
 * miss-report-куратора и rescue-стейджа. Тумблеры — карточка «Петли качества»
 * в render(); слайдеры дизейблятся при выключенном тумблере (requires). */
const QUALITY_LOOP_SLIDERS: SliderSpec[] = [
    {
        key: 'missReportHysteresisMin', phase: 'ВОЛНА 5/D',
        name: 'Miss-report: гистерезис (различных строк)',
        desc: 'Промах считается actionable при >=N РАЗЛИЧНЫХ строках запроса (защита от разовых опечаток; триагетта §4). Читается кураторским этапом.',
        min: 2, max: 10, step: 1, decimals: 0,
        requires: 'missReportCuratorEnabled',
    },
    {
        key: 'missReportAutoAcceptCap', phase: 'ВОЛНА 5/A',
        name: 'Miss-report: кап автоприёмов за прогон',
        desc: 'Максимум автоприёмов класса A (провенанс auto-form/batch-id/откат) за один прогон кураторского этапа.',
        min: 1, max: 100, step: 1, decimals: 0,
        requires: 'missReportCuratorEnabled',
    },
    {
        key: 'rescueCoverageThreshold', phase: 'ВОЛНА 6/R1',
        name: 'Rescue: порог coverageScore',
        desc: 'R1-триггер rescue: взвешенное покрытие UNION hits[].text+heading ниже порога (веса head 2.0 / modifier-gen 1.5 / modifier-adj 0.5 / functional 0.5 / species 0).',
        min: 0.1, max: 0.9, step: 0.05, decimals: 2,
        requires: 'rescueEnabled',
    },
    {
        key: 'rescueMarginThreshold', phase: 'ВОЛНА 6/R4',
        name: 'Rescue: порог margin полки',
        desc: 'R4-триггер rescue: отношение shelf[1]/shelf[0] ниже порога (полка «не уверена» в победителе).',
        min: 0.2, max: 0.95, step: 0.05, decimals: 2,
        requires: 'rescueEnabled',
    },
    {
        key: 'rescueMaxTerms', phase: 'ВОЛНА 6',
        name: 'Rescue: кап LLM-термов раунда',
        desc: 'Максимум терминов, порождаемых одним карантинным LLM-раундом (сигнатурный ОР-канал extraTerms).',
        min: 3, max: 20, step: 1, decimals: 0,
        requires: 'rescueEnabled',
    },
    {
        key: 'rescueLlmTimeoutMs', phase: 'ВОЛНА 6',
        name: 'Rescue: таймаут LLM-вызова, мс',
        desc: 'Жёсткий потолок ожидания LLM-ответа в rescue-стейдже (по истечении — раунд отменяется, выдача байт-в-байт).',
        min: 3000, max: 60000, step: 500, decimals: 0,
        requires: 'rescueEnabled',
    },
];

/** Technical-слайдеры: пирамида + формула inChapterScore. */
const TECHNICAL_SLIDERS: SliderSpec[] = [
    { key: 'pyramidTopN', phase: 'Ф5/D2', name: 'Пирамида: L1-лимит (top-N)', desc: 'Сколько кандидатов проходят постраничную верификацию.', min: 5, max: 50, step: 1, decimals: 0 },
    { key: 'pyramidTopM', phase: 'Ф5/D2', name: 'Пирамида: L2-лимит (top-M)', desc: 'Сколько верифицированных кандидатов идёт в финальный скоринг.', min: 3, max: 20, step: 1, decimals: 0 },
    { key: 'pyramidMaxQueue', phase: 'Ф5/D2', name: 'Пирамида: жёсткий потолок очереди', desc: 'Максимум записей в L0-очереди (top-N + тегированные bypass).', min: 20, max: 50, step: 1, decimals: 0 },
    { key: 'evidenceDensityWeight', phase: 'Ф6/D8', name: 'Вес плотности evidence', desc: 'Доля плотности (сжатость совпадений) в per-concept evidence.', min: 0, max: 1, step: 0.05, decimals: 2 },
    { key: 'inChapterLambda', phase: 'Ф8', name: 'inChapter: λ (presence-IDF)', desc: 'Вклад наличия концепта на странице. Калибровка — weight sweep Ф8.', min: 0, max: 2, step: 0.05, decimals: 2 },
    { key: 'inChapterMu', phase: 'Ф8', name: 'inChapter: μ (co-page proximity)', desc: 'Вклад совместного нахождения концептов на одной странице.', min: 0, max: 2, step: 0.05, decimals: 2 },
    { key: 'inChapterNu', phase: 'Ф8', name: 'inChapter: ν (notInHeading)', desc: 'Штраф/компенсация концептов вне заголовка главы.', min: 0, max: 2, step: 0.05, decimals: 2 },
];

export class SearchEngineSection {
    constructor(
        private plugin: NoteAIAssistantPlugin,
        private tab: { activeTab: string; display: () => void; debouncedSave?: (delay?: number) => void },
    ) {}

    static readonly TAB = {
        id: 'search-engine',
        label: 'Поисковый движок',
        icon: '🔎',
    };

    render(el: HTMLElement): void {
        const s = this.plugin.settings;
        const level = normalizeLevel(s.settingsLevel);

        // ── Карточка 1: диагностика (basic — трейс нужен на этапе
        //    верификации/тестирования, пользователь его активно смотрит) ──
        Card.builder(el)
            .title('Поисковый движок (V2)')
            .level('basic')
            .currentLevel(level)
            .desc('Настройки поискового движка библиотеки. [HOTFIX-13] Фазы Ф1–Ф8 верифицированы и включены по умолчанию (роллаут-флаги — в карточке ниже); система на этапе тестирования — включите трейс, чтобы видеть декомпозицию скора каждого запроса в консоли (канал [Lib]).')
            .body(body => {
                // 1) Тумблер debugScoreTrace (Ф0 — единственный активный потребитель).
                new Setting(body)
                    .setName('Трейс скоринга запроса (debugScoreTrace)')
                    .setDesc('ВКЛ: для каждого запроса в консоль (канал [Lib]) пишется декомпозиция скора каждого кандидата — evidence, matchKindBoost, bookFactor, заголовочный блок, штрафы, нормализация — плюс тайминги стадий, воронка кандидатов и счётчики пассов. Не влияет на результаты поиска.')
                    .addToggle(t => t
                        .setValue(resolveSearchEngineSettings(this.plugin.settings).debugScoreTrace)
                        .onChange(async v => {
                            this.ensureGroup().debugScoreTrace = v;
                            await this.plugin.saveSettings();
                        }));

                // 2) Как снять базовую линию (ворота G0).
                InfoBox.create(body, {
                    label: 'Верификационный каркас (Фаза 0)',
                    variant: 'info',
                    text: [
                        '<strong>Базовая линия:</strong> команда «<code>Librarian: Golden baseline run (dev)</code>» прогоняет golden-набор (~27 запросов, 8 категорий) 3 раза + проверку трейс-инварианта и пишет файлы в <code>.library-golden/</code> (в корне хранилища): <code>baseline-*.json</code> (снапшоты), <code>report-*.json</code> (метрики, детерминизм, MRR@5/Recall@10), <code>golden-markup.json</code> (ручная разметка релевантности — отредактируйте и перезапустите), <code>golden-config.json</code> (пути якорных заметок для категорий anchored/tfile).',
                        'Для чистоты трейс-инварианта на время прогона выключите debugScoreTrace.',
                    ].join('<br>'),
                });
            })
            .build();

        // ── Карточка 2 [HOTFIX 8.1 + HOTFIX-13]: роллаут-флаги — ТУМБЛЕРЫ ──
        // (basic: фазы верифицированы, дефолты ON — это основные
        // пользовательские рычаги поведения поиска, не «будущая» настройка)
        Card.builder(el)
            .title('Роллаут-флаги фаз (Ф1–Ф8 + HOTFIX-11/12/13)')
            .level('basic')
            .currentLevel(level)
            .desc('Фазы верифицированы на golden-наборе, дефолты ON. Каждый тумблер — канал включения/отключения фазы без правки data.json (OFF воспроизводит базовое поведение: A/B-сравнение с линией Ф0). «Деление полки на Книги/Статьи» — Ф2; теги #приоритет — Ф7; родители как концепты — HOTFIX-13.')
            .body(body => {
                // Массовое включение/выключение — быстрый A/B-переключатель.
                const bulk = new Setting(body)
                    .setName('Массовое переключение')
                    .setDesc('Включить/выключить все фазы разом — для A/B-сравнения с базовой линией (golden-протокол) и быстрой изоляции «подозрительной» фазы.');
                bulk.addButton(b => this.wireBulkButton(b, true));
                bulk.addButton(b => this.wireBulkButton(b, false));

                const group = this.ensureGroup();
                // [ВОЛНА 16 / R-2] Подчинённые тумблеры (requires): дизейбл +
                // пометка, пока родитель OFF (settings-overlap §5.1/§6 F-5);
                // родители с детьми — с ре-рендером вкладки (состояние
                // подчинённых обновляется на месте, а не после переоткрытия).
                const RE_RENDER_FLAGS = new Set<keyof SearchEngineSettings>([
                    'unifiedExtendedPass', 'deferredExtendedPass',
                    'parentsAsConcepts', 'domainPriorityMode', 'anchorSignals',
                ]);
                for (const f of ROLLOUT_FLAGS) {
                    const parentFlag = f.requires
                        ? ROLLOUT_FLAGS.find(p => p.flag === f.requires) : undefined;
                    const parentOff = f.requires ? group[f.requires] !== true : false;
                    new Setting(body)
                        .setName(`${f.phase} · ${f.label}`)
                        .setDesc(parentOff && parentFlag
                            ? `${f.desc} ⛔ [ВОЛНА 16] Сейчас НЕ действует: требует «${parentFlag.phase} · ${parentFlag.label}» = ВКЛ.`
                            : f.desc)
                        .addToggle(t => t
                            .setValue(group[f.flag] === true)
                            .setDisabled(parentOff)
                            .onChange(async v => {
                                this.ensureGroup()[f.flag] = v as never;
                                await this.plugin.saveSettings();
                                if (RE_RENDER_FLAGS.has(f.flag)) this.tab.display();
                            }));
                }
            })
            .build();

        // ── Карточка 2a [REWORK / OVERHAUL]: запуск концентрационного скоринга ──
        // Ф2a (кеш v6: стем-ключи termPages + pillStems + pageFlags + dfCorpus)
        // и Ф2b (CD/G/L-главы за флагом deepSearchConcentrationMode) реализованы
        // по спеке audit-chat5-implementation-spec.md (решения Р1–Р9). До этой
        // карточки флаг Ф2b не имел UI-канала — включение требовало ручной
        // правки data.json (тот же дефект, который HOTFIX 8.1 чинил для
        // роллаут-флагов Ф1–Ф8: «пользователь не мог включить без правки
        // data.json»). Карточка = «запуск overhaul» одним нажатием: флаг +
        // обязательный v6-ребилд кеша.
        Card.builder(el)
            .title('OVERHAUL · Концентрационный скоринг (Ф2a + Ф2b)')
            .level('basic')
            .currentLevel(level)
            .desc('Ревизия body-конвейера deep search (спека audit-chat5-implementation-spec.md, решения Р1–Р9). Ф2a — индекс кеша v6: стем-ключи termPages (слепая зона словоформ −25…52%), стем-словарь пилюль карты (pillStems), пометки страниц литературы (pageFlags), корпусный df. Ф2b — ранжирование полки по концентрации: CD страницы = gmean плотностей main × gmean(d+ε) additional × ln(1+ΣTF), глава-агрегат G = max CD × (1+ln(1+coPages)) на L-уровне заголовков, дедуп полки по L-главам, псевдо-главы для статей, бейдж «[литература]» вместо штрафа (Р5-3).')
            .body(body => {
                const group = this.ensureGroup();

                // (0) Как запускается (одно нажатие).
                InfoBox.create(body, {
                    label: 'Запуск',
                    variant: 'info',
                    text: [
                        '<strong>«Запустить overhaul»</strong> = включить флаг Ф2b + включить кеш-движок body-поиска (если был выключен) + перестроить body search cache в формате <strong>v6</strong>. Кеш v6 — обязательное условие: до ребилда стем-каналы карты (К1/К2) молчат в легаси-семантике, а CD считает только точные формы. «Перестроить кеш (v6)» — тот же ребилд без переключения флага (для A/B: старый скоринг на новом индексе).',
                        'Тумблер ниже — тот же флаг по отдельности (включение без ребилда имеет смысл только на уже перестроенном кеше).',
                    ].join('<br>'),
                });

                // (1) Состояние кеша: движок CD + формат на диске.
                const cache = this.plugin.bodySearchCache;
                const st = cache ? cache.getStatus() : null;
                const cacheBox = body.createDiv({ cls: 'search-engine-state-block' });
                cacheBox.createEl('div', {
                    text: 'Кеш body-поиска (движок концентрационного скоринга)',
                    cls: 'setting-item-name',
                    attr: { style: 'margin-top: 6px; font-weight: 600;' },
                });
                const cacheUl = cacheBox.createEl('ul', { attr: { style: 'margin: 4px 0 0 0; padding-left: 18px;' } });
                const cacheOff = this.plugin.settings?.bodySearchCacheEnabled === false;
                const cacheLines = [
                    `движок кеша (bodySearchCacheEnabled) = ${cacheOff ? 'OFF' : 'ON'}`,
                    st ? `готов: ${st.ready ? 'да' : 'нет'}, файлов: ${st.filesCount}, размер: ${(st.sizeBytes / 1024 / 1024).toFixed(1)} MB`
                       : 'не инициализирован (перезапустите плагин)',
                    `формат записи: v${BODY_SEARCH_CACHE_VERSION} (стем-ключи termPages)`,
                ];
                for (const line of cacheLines) {
                    const li = cacheUl.createEl('li', {
                        text: line,
                        attr: { style: 'font-family: var(--font-monospace); font-size: 0.85em; margin: 1px 0;' },
                    });
                    if (line.includes('= OFF') || line.includes('не инициализирован')) {
                        li.style.color = 'var(--text-warning, #e0a800)';
                    }
                }

                // (2) Предупреждение: кеш выключен → Ф2b деградирует.
                if (cacheOff) {
                    InfoBox.create(body, {
                        label: 'Кеш body-поиска выключен',
                        variant: 'warning',
                        text: 'Ф2b считает CD внутри кеш-движка (searchInFiles): при выключенном кеше флаг деградирует на прежний скоринг полки. Кнопка «Запустить overhaul» включит кеш автоматически; отдельное включение тумблером этого не делает.',
                    });
                }

                // (3) Тумблер Ф2b — UI-канал флага (раньше только data.json).
                new Setting(body)
                    .setName('Ф2b · Концентрационный скоринг (deepSearchConcentrationMode)')
                    .setDesc('ВКЛ: полка deep search ранжируется концентрацией — CD страницы (плотность gmean + ε-кредиты additional: вид 0.3, прочие 0.5; антишум df>0.6), глава-агрегат G на L-уровне, дедуп по L-главам, заголовок = пилюля окна [L..L+2] + подзаголовок L-глава, REFERENCES — бейдж «[литература]» без штрафа. Упраздняются bodyBoost-мультипликатор и swap V6/H-19. OFF (default): байт-в-байт прежнее поведение (поэтапный выкат Р8-1; Ф3 переключит дефолт после наблюдения).')
                    .addToggle(t => t
                        .setValue(group.deepSearchConcentrationMode === true)
                        .onChange(async v => {
                            this.ensureGroup().deepSearchConcentrationMode = v;
                            await this.plugin.saveSettings();
                        }));

                // (4) Кнопки запуска: полный запуск (флаг + v6-ребилд) и
                //     отдельно ребилд (A/B: старый скоринг на новом индексе).
                const launchRow = new Setting(body)
                    .setName('Запуск overhaul')
                    .setDesc('«Запустить overhaul» — флаг Ф2b ВКЛ + кеш-движок ВКЛ + холодный ребилд кеша в формате v6 (то же, что команда «Librarian: Rebuild body search cache», но с переключением настроек). «Перестроить кеш (v6)» — только ребилд, флаг не трогает.');
                launchRow.addButton(b => b
                    .setButtonText('Запустить overhaul')
                    .setCta()
                    .onClick(() => this.launchOverhaul(true)));
                launchRow.addButton(b => b
                    .setButtonText('Перестроить кеш (v6)')
                    .onClick(() => this.launchOverhaul(false)));
            })
            .build();

        // ── Карточка 2b [S2-E / Р5-3 — Спринт 2]: политика REFERENCES-страниц ──
        // Жёсткий гейт P0-b Спринта 1 становится НАСТРОЙКОЙ с наблюдаемостью:
        // 'exclude' (default) | 'badge' (до-P0-b: бейдж без штрафа — канал
        // A/B и отката; Р4-дискуссия о ложных срабатываниях таблиц с годами).
        // Счётчик исключений + журнал заголовков (первые 10 за сессию) —
        // ручная проверка владельцем; в пакете куратора — одноимённый раздел.
        Card.builder(el)
            .title('REFERENCES · Политика страниц-литературы (Р5-3)')
            .level('basic')
            .currentLevel(level)
            .desc('Списки литературы (детектор: годы ≥8 И ≥3 года/КБ) не должны вытеснять главы с содержанием. «Исключать» (default) — страницы-литературы не порождают body-хитов; «Бейдж» — прежнее поведение: страница остаётся с пометкой «[литература]», скор не меняется (канал A/B и отката). Статистика исключений за сессию — ниже и в пакете куратора miss-report.')
            .body(body => {
                const group = this.ensureGroup();

                // KM-12 hint: что гейтится политикой / что безусловно.
                InfoBox.create(body, {
                    label: 'Что делает гейт',
                    variant: 'info',
                    text: [
                        '<strong>Гейтится политикой «исключать»</strong>: страницы-литературы из body-кандидатов (кеш-движок searchInFiles по pageFlags v6 + линейный движок по тексту).',
                        '<strong>Безусловно (всегда)</strong>: пометка при индексации (pageFlags.references), исключение из df-статистики корпуса (честный IDF), пропуск индексных/оглавительных страниц.',
                        '<strong>Никогда не гейтится</strong>: заголовочные кандидаты outline (library-канал), карты глав (topicPages/pillStems), chapter summary.',
                    ].join('<br>'),
                });

                new Setting(body)
                    .setName('bodyReferencesPolicy · Страницы-литературы')
                    .setDesc('exclude — исключать из body-кандидатов (default, гейт Спринта 1 P0-b); badge — не исключать, помечать бейджем «[литература]» (до-P0-b поведение; канал A/B и отката).')
                    .addDropdown(d => d
                        .addOption('exclude', 'Исключать (default)')
                        .addOption('badge', 'Бейдж без штрафа (откат)')
                        .setValue(group.bodyReferencesPolicy === 'badge' ? 'badge' : 'exclude')
                        .onChange(async v => {
                            this.ensureGroup().bodyReferencesPolicy = v === 'badge' ? 'badge' : 'exclude';
                            await this.plugin.saveSettings();
                            this.tab.display();
                        }));

                // Сессионная статистика исключений (ручная проверка FP).
                const bsc = (this.plugin as any)?.bodySearchCache;
                const refStats = bsc && typeof bsc.getReferenceStats === 'function'
                    ? bsc.getReferenceStats() as { excludedTotal: number; falsePositives: string[] }
                    : null;
                if (refStats && refStats.excludedTotal > 0) {
                    const fpBox = body.createDiv({ cls: 'search-engine-state-block' });
                    fpBox.createEl('div', {
                        text: `Исключено страниц-литературы за сессию: ${refStats.excludedTotal}`,
                        cls: 'setting-item-name',
                        attr: { style: 'margin-top: 6px; font-weight: 600;' },
                    });
                    if (refStats.falsePositives.length > 0) {
                        const ul = fpBox.createEl('ul', { attr: { style: 'margin: 4px 0 0 0; padding-left: 18px;' } });
                        for (const fp of refStats.falsePositives) {
                            ul.createEl('li', {
                                text: fp,
                                attr: { style: 'font-family: var(--font-monospace); font-size: 0.85em; margin: 1px 0;' },
                            });
                        }
                        fpBox.createEl('div', {
                            text: 'Проверьте заголовки на ложные срабатывания (таблицы с годами): при ложном исключении — режим «Бейдж» до фикса детектора.',
                            attr: { style: 'font-size: 0.85em; color: var(--text-muted); margin-top: 4px;' },
                        });
                    }
                }
            })
            .build();

        // ── Карточка 3 [HOTFIX 8.1]: калибровка (advanced) ──────────────────
        Card.builder(el)
            .title('Калибровка бустов и kind-весов')
            .level('advanced')
            .currentLevel(level)
            .desc('Веса фаз Ф3–Ф7 (капы бустов переехали к своим множителям — [ВОЛНА 16 / R-3], см. секцию «Тематический boost»). Действуют ТОЛЬКО при включённых соответствующих флагах (карточка выше): кап без флага не потребляется — «регулировка не имеет действия» при выключенной фазе.')
            .body(body => {
                for (const spec of CALIBRATION_SLIDERS) {
                    this.renderSlider(body, spec);
                }
            })
            .build();

        // ── Карточка 3a [ВОЛНА 16 / R-5]: петли качества (advanced) ─────────
        // missReport-куратор (волна 5) и rescue-стейдж (волна 6) жили БЕЗ
        // UI-канала — только правкой data.json (settings-overlap §3.4/F-2).
        // Тот же дефект, который HOTFIX 8.1 чинил для роллаут-флагов
        // («пользователь не мог включить kindAwareCollection»).
        Card.builder(el)
            .title('Петли качества: miss-report и rescue (волны 5–6)')
            .level('advanced')
            .currentLevel(level)
            .desc('Тумблеры кураторского этапа miss-report-петли (волна 5) и LLM-страховки слабого покрытия rescue (волна 6). Оба — V.4-каналы отката: дефолт OFF, включение сознательное; параметры — слайдеры ниже (дизейблятся при выключенном тумблере). Текущие эффективные значения — в карточке «Состояние движка».')
            .body(body => {
                const group = this.ensureGroup();
                new Setting(body)
                    .setName('ВОЛНА 5 · Кураторский этап miss-report')
                    .setDesc('ВКЛ: при выполненных условиях (гистерезис D пройден; есть A/B/C-кандидаты; пост-запросный дебаунс или ручной запуск) этап запускается — автоприём A (провенанс auto-form/batch-id/откат) + пакет куратору B/C. OFF (default): этап ПРОПУСКАЕТСЯ — промахи копятся в missreport-log.json (чистое наблюдение), словарь не пишется.')
                    .addToggle(t => t
                        .setValue(group.missReportCuratorEnabled === true)
                        .onChange(async v => {
                            this.ensureGroup().missReportCuratorEnabled = v;
                            await this.plugin.saveSettings();
                            this.tab.display();
                        }));
                new Setting(body)
                    .setName('ВОЛНА 6 · Rescue-стейдж (LLM-страховка покрытия)')
                    .setDesc('ВКЛ: при полном триггере R1 и (R2 или R3 или R4) с пройденными guard-условиями — ОДИН карантинный LLM-раунд (термы не порождают концептов, честное сравнение бандлов, глубина не больше 1). OFF (default): стейдж пропускается целиком (0 LLM-вызовов, 0 записей, выдача байт-в-байт).')
                    .addToggle(t => t
                        .setValue(group.rescueEnabled === true)
                        .onChange(async v => {
                            this.ensureGroup().rescueEnabled = v;
                            await this.plugin.saveSettings();
                            this.tab.display();
                        }));
                for (const spec of QUALITY_LOOP_SLIDERS) {
                    this.renderSlider(body, spec);
                }
            })
            .build();

        // ── Карточка 4 [HOTFIX 8.1]: technical (пирамида + λ/μ/ν) ──────────
        Card.builder(el)
            .title('Пирамида верификации и формула inChapterScore (technical)')
            .level('technical')
            .currentLevel(level)
            .desc('Параметры Ф5/Ф6/Ф8. Изменяйте только для отладки или после weight-sweep («Librarian: Golden weight sweep (dev)») — стартовые λ/μ/ν не истина, а точка входа калибровки.')
            .body(body => {
                for (const spec of TECHNICAL_SLIDERS) {
                    this.renderSlider(body, spec);
                }
            })
            .build();

        // ── Карточка 5 [HOTFIX-14]: состояние движка (runtime, technical) ──
        // Реальное содержимое для technical-уровня: эффективные (resolved)
        // настройки движка одним списком + сброс к дефолтам. Раньше
        // technical-уровень добавлял только слайдеры пирамиды — вкладка
        // выглядела «пустой» (заглушка).
        Card.builder(el)
            .title('Состояние движка (runtime, technical)')
            .level('technical')
            .currentLevel(level)
            .desc('Эффективные значения поискового движка КАК ИХ ВИДИТ ДВИЖОК (resolveSearchEngineSettings — с учётом дефолтов и миграций). Сверяйте с трейсом скора в консоли (канал [Lib]). Сброс — вернуться к верифицированным дефолтам Ф0/HOTFIX-13.')
            .body(body => {
                const resolved = resolveSearchEngineSettings(this.plugin.settings);

                // (1) Все resolved-значения одним списком (read-only).
                const allKeys = Object.keys(resolved) as Array<keyof SearchEngineSettings>;
                const boolKeys = allKeys.filter(k => typeof resolved[k] === 'boolean');
                const numKeys = allKeys.filter(k => typeof resolved[k] === 'number');
                const formatVal = (k: keyof SearchEngineSettings): string => {
                    const v = resolved[k];
                    if (typeof v === 'boolean') return v ? 'ON' : 'OFF';
                    if (typeof v === 'number') return String(v);
                    return String(v);
                };
                const stateLine = (title: string, keys: Array<keyof SearchEngineSettings>) => {
                    const block = body.createDiv({ cls: 'search-engine-state-block' });
                    block.createEl('div', {
                        text: title,
                        cls: 'setting-item-name',
                        attr: { style: 'margin-top: 6px; font-weight: 600;' },
                    });
                    const ul = block.createEl('ul', { attr: { style: 'margin: 4px 0 0 0; padding-left: 18px;' } });
                    for (const k of keys) {
                        const li = ul.createEl('li', {
                            text: `${String(k)} = ${formatVal(k)}`,
                            attr: { style: 'font-family: var(--font-monospace); font-size: 0.85em; margin: 1px 0;' },
                        });
                        // OFF-флаги и нестандартные значения — подсветить.
                        if (typeof resolved[k] === 'boolean' && resolved[k] === false) {
                            li.style.color = 'var(--text-warning, #e0a800)';
                        }
                    }
                };
                stateLine('Роллаут-флаги (boolean)', boolKeys);
                stateLine('Числовые параметры (капы/веса/пороги)', numKeys);

                // (2) Сброс настроек движка к дефолтам.
                new Setting(body)
                    .setName('Сброс настроек движка к дефолтам')
                    .setDesc('Возвращает группу searchEngine к верифицированным значениям Ф0/HOTFIX-13 (флаги ON, дефолтные капы/веса/пороги). Диалог подтверждения не нужен — сброс обратим ручной настройкой выше.')
                    .addButton(b => b
                        .setButtonText('Сбросить к дефолтам')
                        .setWarning()
                        .onClick(async () => {
                            const group = this.ensureGroup();
                            const defaults = resolveSearchEngineSettings(undefined);
                            for (const k of Object.keys(defaults) as Array<keyof SearchEngineSettings>) {
                                (group[k] as unknown) = defaults[k];
                            }
                            await this.plugin.saveSettings();
                            new Notice('Настройки поискового движка сброшены к дефолтам', 3000);
                            this.tab.display();
                        }));
            })
            .build();
    }

    /** Слайдер одной числовой настройки группы searchEngine. */
    private renderSlider(
        body: HTMLElement,
        spec: SliderSpec,
    ): void {
        const resolved = resolveSearchEngineSettings(this.plugin.settings);
        const current = Number(resolved[spec.key]);
        // [ВОЛНА 16 / R-2] Слайдер с requires: при OFF родителя — дизейбл +
        // пометка («кап/порог без флага не потребляется» — теперь видно в UI).
        const parentOff = spec.requires
            ? resolved[spec.requires] !== true
            : false;
        new Setting(body)
            .setName(`${spec.phase} · ${spec.name}`)
            .setDesc(parentOff && spec.requires
                ? `${spec.desc} ⛔ [ВОЛНА 16] Сейчас НЕ действует: требует флаг «${spec.requires}» = ВКЛ.`
                : spec.desc)
            .addSlider(sl => sl
                .setLimits(spec.min, spec.max, spec.step)
                .setValue(Number.isFinite(current) ? current : spec.min)
                .setDynamicTooltip()
                .setDisabled(parentOff)
                .onChange(async v => {
                    const val = Number(v.toFixed(spec.decimals));
                    this.ensureGroup()[spec.key] = val as never;
                    await this.plugin.saveSettings();
                }));
    }

    /** Кнопка «включить/выключить все флаги» карточки роллаута. */
    private wireBulkButton(b: ButtonComponent, on: boolean): void {
        b.setButtonText(on ? 'Включить все' : 'Выключить все')
            .setCta(on)
            .onClick(async () => {
                const group = this.ensureGroup();
                // [ВОЛНА 16 / R-2 / F-5] Переворачиваются только КОРНЕВЫЕ флаги
                // кластеров; подчинённые (deferredDomainRound2 и др.) не трогаются:
                // «все OFF» не должно создавать невалидных по смыслу комбинаций
                // (subordinate=ON при родителе OFF). Гейты в коде и раньше были
                // честные — меняется правдивость A/B-переключателя.
                for (const f of ROLLOUT_FLAGS) {
                    if (f.requires) continue;
                    (group[f.flag] as boolean) = on;
                }
                await this.plugin.saveSettings();
                this.tab.display();
            });
    }

    /**
     * [OVERHAUL / REWORK] Запуск концентрационного скоринга: (опционально)
     * флаг Ф2b + кеш-движок body-поиска + холодный ребилд кеша в формате v6.
     *
     * @param enableFlag true — «Запустить overhaul»: флаг deepSearchConcentrationMode
     *                   ВКЛ, кеш-движок ВКЛ (если был выключен), затем ребилд;
     *                   false — только v6-ребилд (A/B: прежний скоринг на новом
     *                   индексе, флаг не трогается).
     */
    private async launchOverhaul(enableFlag: boolean): Promise<void> {
        const cache = this.plugin.bodySearchCache;
        if (!cache) {
            new Notice('Body search cache not initialized — перезапустите плагин');
            return;
        }
        try {
            if (enableFlag) {
                this.ensureGroup().deepSearchConcentrationMode = true;
                // Кеш-движок — обязательное условие Ф2b (CD считается в
                // searchInFiles кеша); при выключенном кеше флаг деградирует
                // на прежний скоринг полки — «запуск» включает его честно.
                if (this.plugin.settings?.bodySearchCacheEnabled === false) {
                    this.plugin.settings.bodySearchCacheEnabled = true;
                }
                await this.plugin.saveSettings();
            }
            new Notice('🔄 Перестройка body search cache (формат v6: стем-ключи)…');
            await cache.rebuildAll();
            const st = cache.getStatus();
            new Notice(`✅ Кеш v6 перестроен: ${st.filesCount} файлов (${(st.sizeBytes / 1024 / 1024).toFixed(1)} MB)` +
                (enableFlag ? ' — концентрационный скоринг включён' : ' (флаг Ф2b не менялся)'));
        } catch (e) {
            new Notice(`❌ Ребилд не удался: ${e instanceof Error ? e.message : String(e)}`);
        }
        this.tab.display();
    }

    /** Записать группу в settings (если отсутствует) и вернуть ссылку. */
    private ensureGroup(): SearchEngineSettings {
        const s = this.plugin.settings as { searchEngine?: SearchEngineSettings };
        if (!s.searchEngine) {
            s.searchEngine = resolveSearchEngineSettings(undefined);
        }
        return s.searchEngine;
    }
}
