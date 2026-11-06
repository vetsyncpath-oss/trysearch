// ============================================================================
//  LibraryCore.ts — единый модуль library-сессии в чате.
//
//  ЧАСТЬ 1 — IntentResolver: resolveIntent / findSubjectWord /
//    shouldResetCursor / shouldUseDeepMode (чистые функции, без side effects).
//  ЧАСТЬ 2 — LibrarySession: LibraryFooter / LibrarySessionState и
//    атомарные билдеры/апдейтеры (createEmptySession, buildFooterFromCursor,
//    buildFooterFromHit, updateSessionFromAssembled, updateSessionFromBundle,
//    resetSession).
//
//  Потребители: ChatView (resolveIntent/сессия), LibraryNavigator
//  (buildFooterFromCursor/updateSessionFromBundle — листание и глава),
//  ChatVariableResolver (updateSessionFromBundle — {{library}}).
//
//  NOTE: концептный IntentResolver (concepts/IntentResolver.ts,
//  detectIntentConcepts — low-level therapeutic/diagnostic/prognostic
//  детектор с implicit subsubject-концептами) — отдельный файл, он НЕ
//  заменяется этим high-level resolver'ом; оба сосуществуют.
// ============================================================================

import type { SourceRef } from '../types';
import type { LibraryCursor, ShelfEntry, LibrarySearchPath } from './LibraryRetriever';
// (вместо локальных STOP_WORDS / STOP_PREFIXES).

import { isStop, isVerbWord } from '../TextUtils';
// classifyConceptSync — приоритизация медицинских терминов в findSubjectWord.
import type { AliasState } from './LibraryAliasDictionary';
import type { ClassifierCache, ConceptClass } from '../concepts/ConceptClassifier';
import { classifyConceptSync } from '../concepts/ConceptClassifier';
// [ВОЛНА 18-b / RELATIONS-ROUTING] Маркерные предикаты сравнения/конъюнкции —
// единый источник истины с детектором отношений (QueryRelationDetector):
// маршрутизация отношенческих запросов в new-search + маркер-скип в
// findSubjectWord. Циклов нет: детектор импортирует только TextUtils и
// type-only ConceptBuilder.
import { isComparisonMarkerToken, isPriIdiomNextWord } from '../concepts/QueryRelationDetector';

// [OVERHAUL v2 / ВОЛНА 0 — ЗАМЕР для N10]: статистика роутинга отношений.
// comparisonRouterFired растёт на каждый запрос, уведённый в new-search по
// comparison-маркеру. ДО фикса N10 (волна 2) сюда попадают ложные срабатывания
// («средства против блох», «отличительные признаки»); ПОСЛЕ — только
// легитимные сравнения. Читается диагностикой/GoldenRunner напрямую.
export const relationRouterStats = { comparisonFired: 0, conjFired: 0 };

// ==========================================================================
//  ЧАСТЬ 1: IntentResolver
// ==========================================================================

/**
 * Результат resolver'а — discriminated union:
 * TypeScript гарантирует, что caller обработает все варианты.
 */
export type ResolvedIntent =
    | { kind: 'meta-query' }
    | { kind: 'new-search'; reason: 'explicit-marker' | 'library-intent' | 'topic-prefix' | 'comparison-marker' | 'conjunction-marker' }
    // 'slash-theme' отсутствует: slash-ввод обрабатывается в UI
    // (ChatView.handleSlashCommand — quick word expansion), не как intent.
    // Авто-смена книги отключена (книга — через dropdown): «другая книга» —
    // не действие, а подсказка пользователю про полку.
    | { kind: 'switch-book-hint' }
    | { kind: 'continuation' }
    | { kind: 'subject-query'; subjectWord: string }
    // In-chapter word search: post-resolveIntent шаг в ChatView конвертирует
    // 'subject-query' в этот kind, если subjectWord классифицируется как
    // subsubject (НЕ Class-1: drug/nosology/entity): там анализируются
    // concepts через buildConcepts, и при отсутствии isMain-концептов intent
    // становится 'in-chapter-word-search'.
    //
    // Маршрут: searchWithinChapter в LibraryRetriever (aliases + stemming);
    // если в текущей главе не найдено — Notice + предложение полки.
    | { kind: 'in-chapter-word-search'; subjectWord: string }
    | { kind: 'none' };

/**
 * Контекст, необходимый resolver'у для принятия решения.
 *
 * Все поля optional — resolver деградирует корректно при отсутствии context.
 * Это позволяет использовать его в тестах без mock'ов ChatView.
 */
export interface IntentContext {
    /** Есть ли сохранённый library cursor (активная library-сессия). */
    hasLibraryCursor?: boolean;
    /** Опциональный classifier-контекст для приоритизации медицинских
     * терминов: если передан, findSubjectWord классифицирует слова через
     * classifyConceptSync и берёт первое Class-1/2
     * (nosology/drug/entity/anatomy/procedure/laboratory); без контекста —
     * фолбэк на первое длинное не-stop-не-verb слово. */
    classifierCtx?: { aliasState: AliasState; cache: ClassifierCache };
    /**
     * Режим липкости курсора.
     * - 'sticky' (default): суженный LIBRARY_INTENT_RE_STICKY — только явные
     *   маркеры «поищи в библиотеке», «найди в книгах», «search the library»;
     * - 'mobile': широкий LIBRARY_INTENT_RE — ловит и общие упоминания
     *   библиотеки/книги.
     *
     * Если не передан — default 'sticky'.
     */
    cursorStickiness?: 'sticky' | 'mobile';
}

// Проверка стоп-слов — isStop(t) из TextUtils (объединяет exact + prefix).

// ── Маркеры намерений ─────────────────────────────────────────────────────
//
// ВАЖНО: \b (word boundary) в JavaScript regex НЕ РАБОТАЕТ с кириллицей
// (он определяет границу по \w = [a-zA-Z0-9_]). Поэтому все \b заменены на
// явные boundary-паттерны: (?:\s|$|[,.;!?«»"'])

// WB — явная граница слова: ^ / пробел / конец / пунктуация (включая скобки).
const WB = '(?:^|\\s|$|[,.;!?«»"\'()\\[\\]{}])';

// Хвостовой WB опционален + допускается висячий пробел, чтобы «какие книги»
// (без пунктуации в конце) тоже матчились.
const META_QUERY_RE = new RegExp(
    `^(какие|что|покажи|список)\\s+(?:(?:все|всю|всё)\\s+)?(книги|книг|учебники|учебников|хранилище|хранилища|литературы|литература|источники|источников)${WB}?\\s*$`,
    'i'
);

const NEW_SEARCH_EXPLICIT_RE = new RegExp(
    `^(поищи|найди|новый\\s+поиск|поиск)${WB}`,
    'i'
);

// Широкий library-intent (режим 'mobile'): явные границы слов; в resolveIntent
// дополнительно гасится negative-чеком ложных срабатываний.
const LIBRARY_INTENT_RE = new RegExp(
    `${WB}(?:(?:в|по)\\s+библиотек|библиотек[еауы]|(?:в|по)\\s+хранилищ|хранилищ[еа]|(?:по|в)\\s+литератур|(?:в|по)\\s+учебник|(?:в|по)\\s+книг|search\\s+(?:the\\s+)?(?:library|vault)|in\\s+the\\s+(?:library|vault))`,
    'i'
);

/**
 * Суженный regex для sticky-режима: только ЯВНЫЕ поисковые маркеры —
 * «поищи в библиотеке», «найди в книгах», «search the library»; общие
 * упоминания («в книге нет», «по литературе не нашёл») не ловит.
 *
 * В sticky-режиме курсор сбрасывается только при явных действиях —
 * эту семантику обеспечивает данный regex.
 */
const LIBRARY_INTENT_RE_STICKY = new RegExp(
    `${WB}(?:поищи\\s+(?:в\\s+)?(?:библиотек|хранилищ|книг|учебник)|найди\\s+(?:в\\s+)?(?:библиотек|хранилищ|книг)|search\\s+(?:the\\s+)?(?:library|vault))`,
    'i'
);

// Фразы, которые выглядят как library-intent, но им не являются
// («в библиотеке написано…», «в книге есть…»).
const LIBRARY_INTENT_FALSE_POSITIVE_RE = /(?:было|была|есть|написано|сказано|упоминается|говорится|описано|указано)\s/i;

// Голый маркер продолжения — матчит ВСЮ строку целиком (после trim):
// «дальше про X» содержит лишние слова → это предметный запрос, а не
// continuation. «следующая» и «следующая страница» покрываются одним
// выражением; «продолж» — усечённые варианты («продолж…» без -и).
const BARE_CONTINUATION_RE = new RegExp(
    `^(ещё|еще|дальше|далее|продолжи|продолж|next|следующая(?:\\s+страница)?|next\\s+page)$`, 'i',
);

// Глагольные continuation-фразы: глагол + маркер продолжения
// («дай следующую страницу», «покажи ещё», «перейди дальше», «продолжи»).
// После маркера допускается 1 доп. слово до 20 симв. — покрывает «дай ещё
// информации», «продолжи ответ»; 2+ доп. слова — уже subject-query.
const VERB_LED_CONTINUATION_RE = new RegExp(
    `^(?:дай|покажи|выведи|перейди|листай|пролистай|загрузи|продолжи)\\s+` +
    `(?:следующую|следующая|следующее|ещё|еще|далее|дальше|продолжи|next|больше|подробнее)` +
    `(?:\\s+\\S{1,20})?` +  // 1 доп. слово до 20 симв.
    `(?:\\s+(?:страниц[ау]|page))?$`,
    'i',
);
// Фразы смены книги — подсказка про полку (switch-book-hint), не действие
// next-book (смена — через dropdown).
const SWITCH_BOOK_RE = /^(другая|следующая)\s+(книга|книгу|работа|работу|источник)$|^другой\s+источник$|^next\s+book$/i;

// SLASH_THEME_RE отсутствует: «/» в начале слова — это quick word expansion
// (ChatView.handleSlashCommand показывает dropdown с именами файлов);
// выбранное имя вставляется в поле ввода неразрушающе (заменяя только /токен).
// Resolver видит уже РАЗВЁРНУТЫЙ текст (имя файла вставлено) — «сравни /jubb's-
// и /tumors…» после клика превращается в subject-query, а не new-search.

// Префикс «тема:» — всегда fresh search (override); логика «сначала внутри
// текущего контекста, при неудаче — по библиотеке» — в
// ChatView.buildSystemMessageForSend.
const TOPIC_PREFIX_RE = /^тема:\s*(.+)$/i;

// ── [ВОЛНА 18-b / RELATIONS-ROUTING] ────────────────────────────────────────
//
// Отношенческие запросы — всегда fresh search: сравнение «разница между X
// и Y» и конъюнкция main+main «X при Y» не бывают продолжением текущей
// главы — ответ требует глав по ОБЕИМ сторонам отношения (тир-лестница A1 /
// консолидация B — волна 18, LibraryQueryIntake/deep-стадия).
//
// Багфикс по production-логу владельца (v1.9.2): «разница между
// лимфоцитозом и лейкопенией» при активном курсоре падала в subject-query с
// subjectWord «разница» (словарная laboratory 3.0 из medical-translations.json
// → ранг 6.0, вне-словарные косвенные падежи терминов — 1.275) → PR-25 →
// Spec C2 поиск по текущей главе — сравнение не доходило до свежего gather.
//
// Маршрутизация НЕ гейтится relationMode: это багфикс роутинга, а не
// ранжирование (OFF отключает тир-машину в Intake — демоут/тиры/консолидацию,
// но не маршрут). Полный откат — переустановка v1.9.2/v1.9.1.

/** Окно поиска ближайшего content-слова от «при» (зеркало RELATION_WINDOW). */
const RELATION_ROUTING_WINDOW = 4;

/** Строго main-классы для маршрутизации (isMain у ConceptBuilder; anatomy/procedure — нет). */
const ROUTING_MAIN_CLASSES: ConceptClass[] = ['nosology', 'drug', 'entity', 'laboratory'];

/** Слово классифицируется как main (nosology/drug/entity/laboratory)? Любой tier. */
function isRoutingMainWord(
    word: string,
    classifierCtx: { aliasState: AliasState; cache: ClassifierCache },
): boolean {
    try {
        const cls = classifyConceptSync(word, classifierCtx.aliasState, classifierCtx.cache);
        return !!cls && ROUTING_MAIN_CLASSES.includes(cls.class);
    } catch {
        return false; // сбой классификатора — не маршрутизируем (safe-fail)
    }
}

/**
 * MAIN-слова в окне RELATION_ROUTING_WINDOW от позиции idx в сторону
 * direction (стоп/глаголы/короткие и НЕ-main слова пропускаются —
 * «при анемии применяют эритропоэтин»: «применяют» уходит в generic
 * по Tier 6-глагольному фильтру и не мешает найти пару main).
 */
function routingMainWords(
    words: string[],
    idx: number,
    direction: -1 | 1,
    classifierCtx: { aliasState: AliasState; cache: ClassifierCache },
): string[] {
    const out: string[] = [];
    for (let d = 1; d <= RELATION_ROUTING_WINDOW; d++) {
        const i = idx + direction * d;
        if (i < 0 || i >= words.length) break;
        const w = words[i];
        if (w.length < 3 || isStop(w) || isVerbWord(w)) continue;
        if (isRoutingMainWord(w, classifierCtx)) out.push(w);
    }
    return out;
}

/**
 * Классификация отношенческого роутинга для resolveIntent. Чистая функция.
 *
 *   'comparison' — маркер сравнения + ≥2 content-слов (не маркеры).
 *                  Кардинальность отсекает фрагменты «разница»-only/«сравни»-only.
 *                  [FIX P3-8 / OVERHAUL] док-синхронизация: после N10 «против»
 *                  НЕ входит в exact-набор роутера (isComparisonMarkerToken =
 *                  закрытые списки форм разниц/различи/сравн/отличи-семейств +
 *                  vs/versus); префиксы заменены закрытыми списками форм.
 *                  Контекстные союзы «против»/«либо»/«или» живуТ в детекторе
 *                  (hasContextualConjMarker, FIX P1-2) — структурным правилом.
 *   'conj-main'  — whole-word «при» (idiom-guard «при этом/необходимости/…»)
 *                  + ближайшие MAIN-слова слева/справа в окне ≤4 (стоп/глаголы/
 *                  короткие и не-main пропускаются) — ОБА main через
 *                  classifyConceptSync (любой tier: вне-словарные
 *                  «лимфоцитозом»/«лейкопенией» проходят через Tier 6 default).
 *                  Краевой маркер («при анемии эритропоэтин») — two-main
 *                  same-side fallback (зеркало T-D1 детектора).
 *                  A2 (main + subsubject, «лечение при пиометре») НЕ
 *                  маршрутизируется — курсор сохраняется, семантика A2 —
 *                  «внутри текущей главы», body-binding работает в свежем поиске.
 *   null         — не отношенческий запрос (статус-кво конвейера).
 */
function classifyRelationRouting(
    t: string,
    classifierCtx?: { aliasState: AliasState; cache: ClassifierCache },
): 'comparison' | 'conj-main' | null {
    const words = t
        .split(/[\s,;.!?()«»"'-]+/)
        .map(w => w.trim())
        .filter(w => w.length > 0);
    if (words.length === 0) return null;

    // ── Сравнение: маркер + ≥2 content-слов (не маркеры) ──────────────
    // [N10 FIX / ВОЛНА 2, часть б] При доступном классификаторе content-
    // словами считаются ТОЛЬКО main-классы (nosology/drug/entity/laboratory,
    // isRoutingMainWord) — «отличительные признаки диабета» (признаки/
    // диабет — не main) больше не собирает кворм из двух любых слов ≥3
    // букв. Без classifierCtx — прежний консервативный подсчёт (фолбэк).
    let markerSeen = false;
    let contentCount = 0;
    for (const w of words) {
        if (isComparisonMarkerToken(w)) { markerSeen = true; continue; }
        if (w.length >= 3 && !isStop(w) && !isVerbWord(w)) {
            if (classifierCtx ? isRoutingMainWord(w, classifierCtx) : true) contentCount++;
        }
    }
    if (markerSeen && contentCount >= 2) return 'comparison';

    // ── Конъюнкция «при»: main слева + main справа ──────────────────
    if (!classifierCtx) return null; // без классификатора conj-роутинг не работает
    for (let i = 0; i < words.length; i++) {
        if (words[i] !== 'при') continue;
        if (i + 1 < words.length && isPriIdiomNextWord(words[i + 1])) continue;
        const leftMains = routingMainWords(words, i, -1, classifierCtx);
        const rightMains = routingMainWords(words, i, 1, classifierCtx);
        let left = leftMains[0] ?? null;
        let right = rightMains[0] ?? null;
        // Краевой маркер («при анемии применяют эритропоэтин», «при анемии
        // эритропоэтин»): одна сторона пуста из-за ГРАНИЦЫ фразы — берём
        // ДВА ближайших main с доступной стороны (зеркало same-side
        // fallback детектора, T-D1 волны 18).
        if (!left && !right) continue;
        if (!left && i === 0 && rightMains.length >= 2) {
            left = rightMains[0];
            right = rightMains[1];
        } else if (!right && i === words.length - 1 && leftMains.length >= 2) {
            right = leftMains[0];
            left = leftMains[1];
        }
        if (!left || !right) continue;
        return 'conj-main';
    }
    return null;
}

/**
 * Определить намерение пользователя по тексту запроса и контексту.
 *
 * Pure function — не имеет side effects, не зависит от ChatView state.
 *
 * Приоритет:
 *   1. topic-prefix — «тема: ...» (override, fresh search)
 *   2. meta-query — «какие книги есть»
 *   3. new-search — «поищи» / library-intent
 *   3b. relation-routing — сравнение «разница между X и Y» / конъюнкция
 *       main+main «X при Y» → new-search (ВОЛНА 18-b: ответ требует глав
 *       по обеим сторонам отношения, продолжение главы бессмысленно)
 *   4. switch-book-hint — «другая книга» (требует cursor) — подсказка про полку,
 *      не действие
 *   5. continuation — голый маркер «ещё» / «дальше» / «продолжи» (требует cursor)
 *   6. subject-query — предметный запрос (запускает deep mode)
 *   7. none
 *
 * Примеры: «продолжи» и «продолжи дальше» → continuation (при активном
 * cursor); «продолжи информацию о мастоцитоме» → subject-query (есть доп.
 * слова).
 */
export function resolveIntent(
    text: string,
    ctx: IntentContext = {},
): ResolvedIntent {
    const t = (text || '').toLowerCase().trim();
    if (!t) return { kind: 'none' };

    const hasCursor = !!ctx.hasLibraryCursor;
    // Regex library-intent выбирается по режиму липкости: sticky → суженный,
    // mobile → широкий.
    const stickiness = ctx.cursorStickiness ?? 'sticky';

    // тема: — ПЕРВЫЙ приоритет, всегда fresh search (override);
    // «сначала внутри курсора, потом свежий поиск» решает ChatView.
    const topicMatch = t.match(TOPIC_PREFIX_RE);
    if (topicMatch && topicMatch[1].trim()) {
        return { kind: 'new-search', reason: 'topic-prefix' };
    }

    if (META_QUERY_RE.test(t)) return { kind: 'meta-query' };
    if (NEW_SEARCH_EXPLICIT_RE.test(t)) return { kind: 'new-search', reason: 'explicit-marker' };
    // Regex по режиму + negative-чек на ложные library-intent-фразы.
    const libraryIntentRe = stickiness === 'sticky' ? LIBRARY_INTENT_RE_STICKY : LIBRARY_INTENT_RE;
    if (libraryIntentRe.test(t) && !LIBRARY_INTENT_FALSE_POSITIVE_RE.test(t)) {
        return { kind: 'new-search', reason: 'library-intent' };
    }
    // [ВОЛНА 18-b / RELATIONS-ROUTING] Сравнение/конъюнкция main+main —
    // fresh search (сброс курсора — через shouldResetCursor ниже по потоку,
    // ChatView:4039 detectNewSearchQuery → PR-18 transfer → Path 3 → gather).
    const relationRouting = classifyRelationRouting(t, ctx.classifierCtx);
    if (relationRouting === 'comparison') {
        relationRouterStats.comparisonFired++; // [OVERHAUL В0 — ЗАМЕР N10]
        return { kind: 'new-search', reason: 'comparison-marker' };
    }
    if (relationRouting === 'conj-main') {
        relationRouterStats.conjFired++; // [OVERHAUL В0 — ЗАМЕР N10]
        return { kind: 'new-search', reason: 'conjunction-marker' };
    }
    if (hasCursor && SWITCH_BOOK_RE.test(t)) return { kind: 'switch-book-hint' };
    // Continuation — только на голом маркере (вся строка целиком):
    // «дальше про лечение» — это subject-query.
    if (hasCursor && BARE_CONTINUATION_RE.test(t)) return { kind: 'continuation' };
    // Глагольные continuation-фразы: «дай следующую», «покажи ещё»,
    // «перейди дальше», «продолжи», «дай ещё информации».
    if (hasCursor && VERB_LED_CONTINUATION_RE.test(t)) return { kind: 'continuation' };
    // Vague follow-up («и ещё про это», «ну и что дальше»): внятного субъекта
    // нет (все стоп/короткие), но курсор активен — считаем продолжением
    // сессии: пользователь ведёт диалог в рамках открытой главы.
    const subjectWord = findSubjectWord(t, ctx.classifierCtx);
    if (subjectWord) return { kind: 'subject-query', subjectWord };
    if (hasCursor) return { kind: 'continuation' };

    return { kind: 'none' };
}

/**
 * Найти «предметное» слово — ЛУЧШЕЕ ПО РАНГУ, а не первое по порядку
 * (порядок слов в русском не соответствует важности: «повышенный алт у
 * кошки» → якорь должен быть «алт», не «повышенный»).
 *
 * Каждому кандидату присваивается ранг
 *     rank = dictHit × classWeight × positionPenalty
 *   dictHit: 2 — словарное попадание (Tier 1), 1 — морфологическое/фразовое
 *            (Tier 2–5), 0.5 — Tier-6 default (ненадёжное);
 *   positionPenalty: 1.0 для первого кандидата, 0.85 для остальных
 *            (лёгкое предпочтение началу предложения при прочих равных).
 * Порог длины: словарные термины проходят с ≥3 символов («алт», «пцр»,
 * «зуб»), не-словарные — ≥5 (шумовой фильтр).
 *
 * Примеры:
 *   findSubjectWord('повышенный алт у кошки причины', ctx) → 'алт' (dict, T1)
 *   findSubjectWord('опиши как проявляется мастоцитома', ctx) → 'мастоцитома'
 *   findSubjectWord('кошка 17 лет худеет', ctx) → 'худеет' (T6, 0.5-ранг,
 *        но единственный кандидат — fallback-семантика сохранена)
 */
export function findSubjectWord(
    text: string,
    classifierCtx?: { aliasState: AliasState; cache: ClassifierCache },
): string | null {
    const t = (text || '').toLowerCase().trim();
    if (!t) return null;

    const words = t
        .split(/[\s,;.!?()«»"'-]+/)
        .map(w => w.trim())
        .filter(w => w.length >= 3);  // слова < 3 симв. — не кандидаты вовсе

    if (classifierCtx) {
        const medicalClasses: ConceptClass[] = ['nosology', 'drug', 'entity', 'anatomy', 'procedure', 'laboratory'];
        type Cand = { word: string; rank: number; order: number };
        const cands: Cand[] = [];
        let order = 0;
        for (const w of words) {
            if (isStop(w)) continue;
            if (isVerbWord(w)) continue;
            // [ВОЛНА 18-b] Маркеры сравнения — не subjectWord («разница» из
            // словаря владельца лабораторией 3.0 вытесняла реальные термины).
            if (isComparisonMarkerToken(w)) continue;
            try {
                const cls = classifyConceptSync(w, classifierCtx.aliasState, classifierCtx.cache);
                if (!cls || !medicalClasses.includes(cls.class)) continue;
                const isDictHit = !!(cls.source && cls.source.startsWith('tier1'));
                const isTier6 = cls.source === 'tier6-default';
                // Порог длины: словарные — от 3, прочие — от 5.
                if (w.length < (isDictHit ? 3 : 5)) continue;
                const dictHit = isDictHit ? 2 : (isTier6 ? 0.5 : 1);
                const weight = cls.weight ?? 1;
                const positionPenalty = order === 0 ? 1.0 : 0.85;
                cands.push({ word: w, rank: dictHit * weight * positionPenalty, order });
                order++;
            } catch {
                // сбой классификатора — фолбэк на логику ниже
            }
        }
        if (cands.length > 0) {
            cands.sort((a, b) => b.rank - a.rank || a.order - b.order);
            return cands[0].word;
        }
    }

    // Фолбэк: первое длинное не-stop-не-verb слово.
    for (const w of words) {
        if (isStop(w)) continue;
        // Глагольные слова не должны стать subjectWord.
        if (isVerbWord(w)) continue;
        // [ВОЛНА 18-b] Маркеры сравнения — не subjectWord и во фолбэке
        // («разница дозировок» → «дозировок», не «разница»).
        if (isComparisonMarkerToken(w)) continue;
        return w;
    }
    return null;
}

/**
 * Должен ли caller сбросить library cursor при этом намерении?
 *
 * Сброс — только при явном новом поиске: subject-query при активной сессии
 * ищется внутри текущего источника (глава→книга через
 * gatherWithinCursorMultiPage / searchWithinChapter), а meta-query имеет
 * dedicated handler (buildMetaQuerySystemMessage в ChatView), который
 * перехватывает запрос до детекторов нового поиска. Cursor остаётся
 * активным в обоих случаях.
 */
export function shouldResetCursor(intent: ResolvedIntent): boolean {
    return intent.kind === 'new-search';
}

/** Должен ли caller запустить deep mode? (новый поиск или предметный запрос) */
export function shouldUseDeepMode(intent: ResolvedIntent): boolean {
    return intent.kind === 'new-search' || intent.kind === 'subject-query';
}

// ==========================================================================
//  ЧАСТЬ 2: LibrarySession
// ==========================================================================

/**
 * Footer-подложка под ответом ИИ: источник + pills навигации (при наличии
 * cursor) + полный список глав-кандидатов (shelf) для dropdown-переходов.
 */
export interface LibraryFooter {
    bookName: string;
    heading: string;
    page: number;
    pagesTotal: number;
    pagesRemaining: number;
    /** Полный размер полки (все кандидаты, включая без PDF). */
    shelfSize: number;
    /** Индекс текущей главы в shelf. */
    shelfCurrentIndex: number;
    /** Сколько глав уже посещено. */
    shelfVisitedCount: number;
    /** Сколько глав выбрано для сравнения (правый клик). */
    shelfSelectedCount: number;
    /** Полный список глав для dropdown. */
    shelf?: ShelfEntry[];
    rawCite: string;
    pdfLinktext: string;
    outlinePath: string;
    chapterFrom: number;
    chapterTo: number;
    /** Опционально — есть только в deep mode. Если нет — pills не рендерятся. */
    cursor?: LibraryCursor;
    /**
     * navStatus из bundle — причина состояния навигации.
     *
     * Значения: 'ok' | 'end-of-book' | 'start-of-book' |
     * 'cursor-version-mismatch' | 'cursor-pdf-unavailable' |
     * 'cursor-pdf-missing' | 'cursor-translation-missing'.
     *
     * Прокидывается из bundle в updateSessionFromBundle и в
     * applyBundleNavStatusToFooter (ChatView-хелпер для мест, не идущих
     * через updateSessionFromBundle).
     */
    navStatus?: string;
    /**
     * searchPath из bundle — для UI-бейджа маршрута; единый union
     * LibrarySearchPath (с 'domain' и 'chapter-explosion'),
     * синхронизирован с типом бандла.
     */
    searchPath?: LibrarySearchPath;
}

/**
 * Единый state library-сессии.
 *
 * Все поля обновляются атомарно через методы. Caller НЕ должен
 * модифицировать поля напрямую.
 *
 * Состояния:
 *   - idle: cursor=null, footer=null, sources=[] (нет активной сессии)
 *   - active: cursor≠null, footer≠null, sources≠[] (deep mode, есть навигация)
 *   - simple: cursor=null, footer≠null, sources≠[] (library нашёл, но не deep)
 */
export interface LibrarySessionState {
    cursor: LibraryCursor | null;
    footer: LibraryFooter | null;
    sources: SourceRef[];
}

/** Создать пустую сессию (idle state). */
export function createEmptySession(): LibrarySessionState {
    return { cursor: null, footer: null, sources: [] };
}

/** Построить footer из курсора (полный footer с pills). */
export function buildFooterFromCursor(cursor: LibraryCursor | null): LibraryFooter | null {
    // Null-гард: caller может передать null (гонки после сброса сессии).
    if (!cursor) return null;
    const availablePages = cursor.availablePages ?? [];
    const idx = availablePages.indexOf(cursor.currentPage);
    const remaining = idx >= 0 ? availablePages.length - idx - 1 : 0;
    const shelf = cursor.shelf || [];
    const visitedCount = shelf.filter(s => s.visited).length;
    const selectedCount = shelf.filter(s => s.selected).length;
    return {
        bookName: cursor.bookName,
        heading: cursor.heading,
        page: cursor.currentPage,
        pagesTotal: availablePages.length,
        pagesRemaining: remaining,
        // Полная информация о полке.
        shelfSize: shelf.length,
        shelfCurrentIndex: cursor.currentIndex,
        shelfVisitedCount: visitedCount,
        shelfSelectedCount: selectedCount,
        shelf,
        rawCite: cursor.rawCite,
        pdfLinktext: cursor.pdfLinktext,
        outlinePath: cursor.outlinePath,
        chapterFrom: cursor.chapterFrom,
        chapterTo: cursor.chapterTo,
        cursor,
    };
}

/** Построить "simple" footer из library hit (без cursor, без pills). */
export function buildFooterFromHit(hit: {
    noteName: string;
    filePath: string;
    heading: string;
    pdfName?: string;
    pdfPage?: number;
    rawCite?: string;
}): LibraryFooter {
    return {
        bookName: hit.noteName,
        heading: hit.heading,
        page: hit.pdfPage ?? 0,
        pagesTotal: 0,
        pagesRemaining: 0,
        // Simple footer — без shelf (не deep mode).
        shelfSize: 0,
        shelfCurrentIndex: -1,
        shelfVisitedCount: 0,
        shelfSelectedCount: 0,
        shelf: undefined,
        rawCite: hit.rawCite || (hit.pdfName && hit.pdfPage ? `[[${hit.pdfName}#page=${hit.pdfPage}]]` : ''),
        pdfLinktext: hit.pdfName || '',
        outlinePath: hit.filePath,
        chapterFrom: hit.pdfPage ?? 0,
        chapterTo: hit.pdfPage ?? 0,
    };
}

/**
 * Обновить сессию из AssembledContext.
 *
 * Логика:
 *   - coverage='empty' → reset.
 *   - есть libraryCursor → active state.
 *   - есть libraryFirstHit, но нет cursor → simple state.
 *   - иначе → reset footer.
 */
export function updateSessionFromAssembled(
    prev: LibrarySessionState,
    assembled: {
        coverage: 'grounded' | 'empty';
        sources: SourceRef[];
        libraryCursor?: LibraryCursor;
        libraryFirstHit?: {
            noteName: string;
            filePath: string;
            heading: string;
            pdfName?: string;
            pdfPage?: number;
            rawCite?: string;
        };
    },
): LibrarySessionState {
    if (assembled.coverage === 'empty'
        && !(assembled.libraryCursor?.shelfOnly && assembled.libraryCursor.shelf?.length)) return createEmptySession();

    if (assembled.libraryCursor) {
        return {
            cursor: assembled.libraryCursor,
            footer: buildFooterFromCursor(assembled.libraryCursor),
            sources: assembled.libraryCursor.shelfOnly ? [] : assembled.sources,
        };
    }

    if (assembled.libraryFirstHit) {
        return {
            cursor: null,
            footer: buildFooterFromHit(assembled.libraryFirstHit),
            sources: assembled.sources,
        };
    }

    return { cursor: null, footer: null, sources: assembled.sources };
}

/** Обновить сессию из library bundle (для continuation / {{library}}). */
export function updateSessionFromBundle(
    prev: LibrarySessionState,
    bundle: {
        source: 'library' | 'none';
        cursor?: LibraryCursor;
        hits?: Array<{
            noteName: string;
            filePath: string;
            heading: string;
            pdfName?: string;
            pdfPage?: number;
            rawCite?: string;
        }>;
        // navStatus + searchPath из bundle (optional).
        navStatus?: string;
        // Единый union — синхронизирован с LibraryBundle.searchPath.
        searchPath?: LibrarySearchPath;
    },
): LibrarySessionState {
    // Пробрасываем navStatus + searchPath из bundle в footer: строим футер,
    // затем аннотируем его bundle-level полями (сам курсор их не несёт).
    const annotateFooter = (footer: LibraryFooter | null): LibraryFooter | null => {
        if (!footer) return null;
        if (bundle?.navStatus) footer.navStatus = bundle.navStatus;
        if (bundle?.searchPath) footer.searchPath = bundle.searchPath;
        return footer;
    };

    // source='none' (напр. end-of-book из stepInBook) с курсором, но без hits:
    // footer строим из курсора — pills должны жить, иначе пользователь не
    // видит, где он, и не может нажать «назад».
    if (!bundle || bundle.source === 'none' || !bundle.hits || bundle.hits.length === 0) {
        const cursor = bundle?.cursor ?? null;
        return {
            cursor,
            footer: annotateFooter(cursor ? buildFooterFromCursor(cursor) : null),
            sources: cursor?.shelfOnly ? [] : prev.sources,
        };
    }

    const firstHit = bundle.hits[0];
    if (bundle.cursor) {
        return {
            cursor: bundle.cursor,
            footer: annotateFooter(buildFooterFromCursor(bundle.cursor)),
            sources: bundle.hits.map(h => ({
                path: h.filePath, page: h.pdfPage, raw: h.rawCite, label: h.heading,
            })).filter(s => s.raw || s.path),
        };
    }

    return {
        cursor: null,
        footer: annotateFooter(buildFooterFromHit(firstHit)),
        sources: bundle.hits.map(h => ({
            path: h.filePath, page: h.pdfPage, raw: h.rawCite, label: h.heading,
        })).filter(s => s.raw || s.path),
    };
}

/** Сбросить сессию. */
export function resetSession(): LibrarySessionState {
    return createEmptySession();
}
