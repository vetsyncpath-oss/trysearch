// ============================================================================
//  IntentResolver.ts
//  Therapeutic / diagnostic / prognostic intent detection.
//
//  Детект пользовательских запросов вида «чем лечить», «как
//  диагностировать», «какой прогноз», «дозировка препарата» и т.п. Для
//  каждого сработавшего intent-паттерна добавляет implicit subsubject
//  концепт в output ConceptBuilder'а (Stage 4 конвейера buildConcepts).
//
//  ВАЖНО: этот IntentResolver НЕ заменяет resolveIntent() из LibraryCore.ts
//  (canonical high-level resolver: meta-query / new-search / continuation /
//  subject-query / none). Он работает на более низком уровне — детектит
//  терапевтический/diagnostic/prognostic intent внутри subject-query,
//  чтобы добавить implicit subsubject концепт в concept list.
//
//  Пример: «Чем лечить лимфому у кошек»
//    ConceptBuilder explicit:  [ {лимфома: nosology}, {кошек: species} ]
//    IntentResolver implicit:  [ {лечение: subsubject, isImplicit: true} ]
//    Итоговый concept list:    [лимфома, кошек, лечение(implicit)]
//
//  Soft penalty note: все кандидаты с score > 0 попадают в shelf независимо
//  от IntentResolver. Implicit концепты имеют weight 1.5 (как обычные
//  subsubject), не выше — они уточняют coverage scoring, но не доминируют.
//
//  ⚠ Экспорт INTENT_PATTERNS (и тип IntentPattern) вне этого модуля не
//  потребляется: реально используются detectIntentConcepts (ConceptBuilder,
//  Stage 4), detectKindIntent (LibraryRetriever, S0) и тип IntentConcept
//  (ConceptBuilder). Оба первых — кандидаты на снятие export-модификатора.
// ============================================================================

// ── Word boundary helpers ──────────────────────────────────────────────────
//
//  ВАЖНО: JavaScript's `\b` основан на `\w` = `[a-zA-Z0-9_]`, который НЕ
//  включает кириллицу. Поэтому `\b` не сработает на переходах
//  «пробел → кириллическая буква» или «кириллическая буква → пробел».
//  Используем явные character classes для корректной работы с RU-текстом
//  (тот же приём — в ConceptBuilder: SPECIES_RU_REGEX, NAMED_ENTITY_REGEX).

/** Конец слова: не буква/цифра (zero-width lookahead). [N15 FIX / ВОЛНА 2] */
// [N15 FIX / ВОЛНА 2] Границы слова — LOOKAROUND, не перечисление пунктуации:
// прежний класс `[,.;!?«»"'()\[\]{}]` не содержал `:`, `/`, `-`, `–`, `—` —
// «Лечение: диарея у собак» и «диарея/лечение» теряли интент (граница
// после «Лечение» — `:` ∉ WB). Lookaround покрывает их и любые будущие
// разделители; для .test() семантика эквивалентна прежней на пробелах.
const WB = '(?![а-яёa-z0-9])';

/** Начало слова: не буква/цифра (zero-width lookbehind). [N15 FIX / ВОЛНА 2] */
const WBS = '(?<![а-яёa-z0-9])';

// ── Types ──────────────────────────────────────────────────────────────────

/**
 * Implicit concept, производимый IntentResolver'ом.
 *
 * Совместим с ConceptBuilder.Concept — ConceptBuilder будет мерджить эти
 * концепты в свой output (с дедупликацией по `source`: если пользователь
 * уже ввёл «лечение» явно, implicit концепт будет отброшен).
 *
 * Поле `class` всегда равно 'subsubject' — это единственный класс
 * концептов, который IntentResolver умеет добавлять неявно.
 *
 * Поле `isImplicit: true` — флаг для ConceptBuilder и downstream-логов,
 * чтобы отличать implicit (intent-derived) концепты от explicit
 * (user-typed) концептов.
 *
 * Поле `canonicalSubsubject` опционально — для implicit концептов
 * source уже IS canonical subsubject term, поэтому поле не устанавливается
 * (ConceptBuilder использует `?? source` fallback при чтении).
 */
export interface IntentConcept {
    /** Exact descriptive phrases consumed before standalone-token alias lookup. */
    matchedPhrases?: string[];
    /** Список терминов для matching'а. Всегда [canonical subsubject term]. */
    terms: string[];
    /** Canonical subsubject term (то же, что terms[0]). */
    source: string;
    /** Всегда 'subsubject' — IntentResolver добавляет только subsubject концепты. */
    class: 'subsubject';
    /** Вес концепта для weighted coverage в LibraryScoring. 1.0–1.5. */
    weight: number;
    /** Синонимы для cross-synonym matching. Пустой массив для implicit концептов. */
    synonyms: string[];
    /** Всегда true — флаг implicit концепта (добавлен через IntentResolver). */
    isImplicit: true;
    /** Описание intent'а для логов (например, «therapeutic intent (RU)»). */
    intentDescription: string;
    /**
     * Canonical subsubject term (опционально — для совместимости с
     * ConceptBuilder.Concept). IntentResolver НЕ устанавливает это поле,
     * т.к. `source` уже содержит canonical term. ConceptBuilder читает
     * через `?? source` fallback.
     */
    canonicalSubsubject?: string;
}

/**
 * Один intent-паттерн → canonical subsubject концепт.
 *
 * Паттерн — RegExp, который матчит пользовательский запрос (case-insensitive).
 * subsubject — canonical термин из SUBSUBJECT_TERMS (Stage 1,
 * LibraryAliasDictionary.ts), который будет добавлен как implicit концепт.
 */
export interface IntentPattern {
    /** A bounded section-request phrase, whose words are not separate subjects. */
    consumePhrase?: boolean;
    /** RegExp для матчинга intent'а в запросе. Always case-insensitive. */
    pattern: RegExp;
    /** Canonical subsubject term из SUBSUBJECT_TERMS. */
    subsubject: string;
    /** Вес концепта: 1.5 для специфичных intents, 1.0 для общих (descriptive). */
    weight: number;
    /** Описание intent'а для логов. */
    description: string;
}

// ── Intent patterns ────────────────────────────────────────────────────────
//
//  ~21 паттерн, организованных по intent-категориям. RU + EN варианты
//  разнесены в отдельные паттерны (canonical subsubject terms отличаются:
//  «лечение» vs «treatment», «диагностика» vs «diagnosis»).
//
//  Morphological patterns: символьные классы [а-яё]* покрывают RU-окончания
//  («лечение» матчится в «лечении», «лечением» и т.д.; «\b» в JS не работает
//  с кириллицей — см. комментарий выше).
//
//  Canonical subsubject terms взяты из SUBSUBJECT_TERMS
//  (LibraryAliasDictionary.ts):
//    'лечение', 'treatment', 'дозировка', 'dosage',
//    'противопоказания', 'диагностика', 'diagnosis',
//    'дифференциальный диагноз', 'клинические признаки',
//    'прогноз', 'prognosis', 'этиология', 'etiology',
//    'патогенез', 'pathogenesis', 'классификация', 'classification',
//    'профилактика', 'prevention', 'введение', 'introduction'.

export const INTENT_PATTERNS: IntentPattern[] = [
    // Section requests must be recognized as a unit before e.g. "картина"
    // receives unrelated aliases picture/painting. No disease names here.
    {
        pattern: new RegExp(`${WBS}(?:морфологическ[а-яё]*\\s+(?:картин[а-яё]*|описани[а-яё]*|признак[а-яё]*|особенност[а-яё]*)|morpholog(?:ic|ical)\\s+(?:features?|appearance|picture|description))${WB}`, 'i'),
        subsubject: 'морфология', weight: 1.5, description: 'morphological section request', consumePhrase: true,
    },
    {
        pattern: new RegExp(`${WBS}(?:(?:гистологическ|гистопатологическ|микроскопическ)[а-яё]*\\s+(?:картин[а-яё]*|описани[а-яё]*|признак[а-яё]*|особенност[а-яё]*)|hist(?:olog|opatholog)(?:ic|ical)\\s+(?:features?|appearance|picture|description))${WB}`, 'i'),
        subsubject: 'гистология', weight: 1.5, description: 'histological section request', consumePhrase: true,
    },
    {
        pattern: new RegExp(`${WBS}(?:цитологическ[а-яё]*\\s+(?:картин[а-яё]*|описани[а-яё]*|признак[а-яё]*|особенност[а-яё]*)|cytolog(?:ic|ical)\\s+(?:features?|appearance|picture|description))${WB}`, 'i'),
        subsubject: 'цитология', weight: 1.5, description: 'cytological section request', consumePhrase: true,
    },
    {
        pattern: new RegExp(`${WBS}(?:клиническ[а-яё]*\\s+картин[а-яё]*|clinical\\s+(?:picture|presentation|features))${WB}`, 'i'),
        subsubject: 'клинические признаки', weight: 1.5, description: 'clinical section request', consumePhrase: true,
    },
    // ─── Therapeutic intent (RU) ─────────────────────────────────────────
    //  «чем лечить», «как лечить», «лекарство от/для», «препарат от/для»,
    //  bare «лечение» / «терапия» (also matches prepositional «лечении» etc.)
    {
        pattern: new RegExp(
            // [N15 FIX / ВОЛНА 2] Гнездо «леч-» расширено с литералов
            // `чем лечить|как лечить` (прогон V2: «чем лечат диарею у собак»,
            // «как лечится диарея» — интент терялся) до глагольной парадигмы:
            // лечить/лечат/лечит/лечится/лечатся/лечиться/лечиться-аться.
            `${WBS}(?:(?:чем|как)\\s+леч(?:ить|ат|ит|ится|атся|иться|аться)|лекарств[а-яё]*\\s+(?:от|для)|препарат\\s+(?:от|для)|терапи[а-яё]*|лечени[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'лечение',
        weight: 1.5,
        description: 'therapeutic intent (RU)',
    },

    // ─── Therapeutic intent (EN) ─────────────────────────────────────────
    //  «how to treat», «treatment for», «therapy for», «medication for»,
    //  «drug for»
    {
        pattern: new RegExp(
            `${WBS}(?:how\\s+to\\s+treat|treatment\\s+for|therapy\\s+for|medication\\s+for|drug\\s+for)${WB}`,
            'i',
        ),
        subsubject: 'treatment',
        weight: 1.5,
        description: 'therapeutic intent (EN)',
    },

    // ─── Dosage intent (RU) ──────────────────────────────────────────────
    //  «дозировка» (bare — покрывает «дозировка кошки», «дозировка диминазина»),
    //  «доза препарата», «дозы для», «дозирование»
    {
        pattern: new RegExp(
            `${WBS}(?:дозировк[а-яё]*|дозировани[а-яё]*|доз[а-яё]*\\s+(?:препарата|лекарства|для))${WB}`,
            'i',
        ),
        subsubject: 'дозировка',
        weight: 1.5,
        description: 'dosage intent (RU)',
    },

    // ─── Dosage intent (EN) ──────────────────────────────────────────────
    //  «dosage for», «dose of», «dosing of»
    {
        pattern: new RegExp(
            `${WBS}(?:dosage\\s+for|dose\\s+of|dosing\\s+of)${WB}`,
            'i',
        ),
        subsubject: 'dosage',
        weight: 1.5,
        description: 'dosage intent (EN)',
    },

    // ─── Contraindication intent (RU) ────────────────────────────────────
    //  «противопоказания», «нельзя», «побочные»
    {
        pattern: new RegExp(
            `${WBS}(?:противопоказан[а-яё]*|нельзя\\s+[а-яё]+|побочн[а-яё]*|побочк[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'противопоказания',
        weight: 1.5,
        description: 'contraindication intent (RU)',
    },

    // ─── Diagnostic intent (RU) ──────────────────────────────────────────
    //  «как диагностировать», «диагностика», «как определить», «как распознать»
    {
        pattern: new RegExp(
            // [N15 FIX / ВОЛНА 2] Симметрия с терапевтическим: добавлено
            // «чем» (покрывалось только «как») — «чем диагностируют
            // панкреатит» теперь тоже диагностический интент.
            `${WBS}(?:(?:как|чем)\\s+диагностир[а-яё]*|диагностик[а-яё]*|как\\s+определить|как\\s+распознать)${WB}`,
            'i',
        ),
        subsubject: 'диагностика',
        weight: 1.5,
        description: 'diagnostic intent (RU)',
    },

    // ─── Diagnostic intent (EN) ──────────────────────────────────────────
    //  «how to diagnos», «diagnosis of», «how to detect», «how to identify»
    {
        pattern: new RegExp(
            `${WBS}(?:how\\s+to\\s+diagnos|diagnosis\\s+of|how\\s+to\\s+detect|how\\s+to\\s+identify)${WB}`,
            'i',
        ),
        subsubject: 'diagnosis',
        weight: 1.5,
        description: 'diagnostic intent (EN)',
    },

    // ─── Differential diagnosis intent (RU) ──────────────────────────────
    //  «дифференциальный», «отличить от»
    {
        pattern: new RegExp(
            `${WBS}(?:дифференциал[а-яё]*|отличить\\s+от|дифференциальн[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'дифференциальный диагноз',
        weight: 1.5,
        description: 'differential diagnosis intent (RU)',
    },

    // ─── Symptoms intent (RU) ────────────────────────────────────────────
    //  «симптомы», «признаки», «проявления», «как проявляется»
    {
        pattern: new RegExp(
            `${WBS}(?:симптом[а-яё]*|признак[а-яё]*|проявл[а-яё]*|как\\s+проявля[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'клинические признаки',
        weight: 1.5,
        description: 'symptoms intent (RU)',
    },

    // ─── Prognostic intent (RU) ──────────────────────────────────────────
    //  «прогноз», «какой прогноз», «выживаемость», «исход чего»
    {
        pattern: new RegExp(
            `${WBS}(?:прогноз[а-яё]*|какой\\s+прогноз|выживаем[а-яё]*|исход\\s+чего)${WB}`,
            'i',
        ),
        subsubject: 'прогноз',
        weight: 1.5,
        description: 'prognostic intent (RU)',
    },

    // ─── Prognostic intent (EN) ──────────────────────────────────────────
    //  «prognosis of», «survival rate», «outcome of»
    {
        pattern: new RegExp(
            `${WBS}(?:prognosis\\s+of|survival\\s+rate|outcome\\s+of)${WB}`,
            'i',
        ),
        subsubject: 'prognosis',
        weight: 1.5,
        description: 'prognostic intent (EN)',
    },

    // ─── Etiological intent (RU) ─────────────────────────────────────────
    //  «причины», «от чего», «почему появляется», «этиология»
    {
        pattern: new RegExp(
            `${WBS}(?:причин[а-яё]*|от\\s+чего|почему\\s+появля[а-яё]*|этиолог[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'этиология',
        weight: 1.5,
        description: 'etiological intent (RU)',
    },

    // ─── Etiological intent (EN) ─────────────────────────────────────────
    //  «cause of», «etiology of», «why ... happen/occur»
    {
        pattern: new RegExp(
            // happens?/occurs?/occurred? — буква обязательна: s?-альтернатива
            // без обязательной части матчила бы пустую строку.
            `${WBS}(?:cause\\s+of|etiology\\s+of|why\\s+[a-z]+\\s+(?:happens?|occurs?|occurred?))${WB}`,
            'i',
        ),
        subsubject: 'etiology',
        weight: 1.5,
        description: 'etiological intent (EN)',
    },

    // ─── Pathogenesis intent (RU) ────────────────────────────────────────
    //  «патогенез», «механизм развития», «патофизиология»
    {
        pattern: new RegExp(
            `${WBS}(?:патогенез[а-яё]*|механизм\\s+развит[а-яё]*|патофизиолог[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'патогенез',
        weight: 1.5,
        description: 'pathogenesis intent (RU)',
    },

    // ─── Pathogenesis intent (EN) ────────────────────────────────────────
    //  «pathogenesis of», «mechanism of»
    {
        pattern: new RegExp(
            `${WBS}(?:pathogenesis\\s+of|mechanism\\s+of)${WB}`,
            'i',
        ),
        subsubject: 'pathogenesis',
        weight: 1.5,
        description: 'pathogenesis intent (EN)',
    },

    // ─── Classification / grading intent (RU) ────────────────────────────
    //  «классификация», «градирование», «грейдинг», «стадия», «стадирование»
    {
        pattern: new RegExp(
            `${WBS}(?:классификац[а-яё]*|градиров[а-яё]*|грейдинг|стади[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'классификация',
        weight: 1.5,
        description: 'classification intent (RU)',
    },

    // ─── Classification / grading intent (EN) ────────────────────────────
    //  «classification of», «grading of», «staging of»
    {
        pattern: new RegExp(
            `${WBS}(?:classification\\s+of|grading\\s+of|staging\\s+of)${WB}`,
            'i',
        ),
        subsubject: 'classification',
        weight: 1.5,
        description: 'classification intent (EN)',
    },

    // ─── Prevention intent (RU) ──────────────────────────────────────────
    //  «профилактика», «предотвращение», «как предотвратить»
    {
        pattern: new RegExp(
            `${WBS}(?:профилактик[а-яё]*|предотвращ[а-яё]*|как\\s+предотврат[а-яё]*)${WB}`,
            'i',
        ),
        subsubject: 'профилактика',
        weight: 1.5,
        description: 'prevention intent (RU)',
    },

    // ─── Prevention intent (EN) ──────────────────────────────────────────
    //  «prevention of», «prevent ...», «how to prevent»
    {
        pattern: new RegExp(
            `${WBS}(?:prevention\\s+of|prevent\\s+[a-z]+|how\\s+to\\s+prevent)${WB}`,
            'i',
        ),
        subsubject: 'prevention',
        weight: 1.5,
        description: 'prevention intent (EN)',
    },

    // ─── Descriptive intent (RU) — weight 1.0 (general, не уточняет запрос) ─
    //  «что такое», «расскажи о», «опиши что», «описание чего»
    //  Canonical subsubject = «введение» (general description section).
    {
        pattern: new RegExp(
            `${WBS}(?:что\\s+такое|расскажи\\s+о|опиши\\s+что|описание\\s+чего)${WB}`,
            'i',
        ),
        subsubject: 'введение',
        weight: 1.0,
        description: 'descriptive intent (RU)',
    },

    // ─── Descriptive intent (EN) — weight 1.0 (general) ──────────────────
    //  «what is», «describe», «tell me about»
    {
        pattern: new RegExp(
            `${WBS}(?:what\\s+is|describe|tell\\s+me\\s+about)${WB}`,
            'i',
        ),
        subsubject: 'introduction',
        weight: 1.0,
        description: 'descriptive intent (EN)',
    },
];

// ── detectIntentConcepts ───────────────────────────────────────────────────

/**
 * Детектить intent в запросе пользователя и вернуть implicit subsubject концепты.
 *
 * Для каждого сработавшего intent-паттерна создаётся IntentConcept с
 * canonical subsubject term (например, «лечение», «диагностика», «прогноз»).
 * ConceptBuilder мерджит эти концепты в свой output (с дедупликацией по
 * `source`: если пользователь уже ввёл «лечение» явно, implicit концепт
 * будет отброшен на уровне ConceptBuilder, не IntentResolver).
 *
 * **Multiple intents possible**: запрос «диагностика и лечение лимфомы»
 * сгенерирует 2 implicit концепта («диагностика» + «лечение»).
 *
 * **Deduplication**: если 2 разных паттерна матчат один и тот же canonical
 * subsubject (например, RU-паттерн «чем лечить» и RU-паттерн «лекарство от»
 * оба матчатся и оба возвращают subsubject='лечение'), создаётся только
 * ОДИН implicit концепт (first match wins). RU и EN варианты НЕ
 * дедуплицируются (canonical terms разные: «лечение» vs «treatment»).
 *
 * **Weight policy**:
 *   - 1.5 для специфичных intents (therapeutic, diagnostic, dosage, etc.)
 *     — они уточняют запрос и должны учитываться в coverage scoring.
 *   - 1.0 для общих intents (descriptive: «что такое», «what is») —
 *     они не уточняют запрос, просто указывают на общий контекст.
 *
 * @param query Сырой текст запроса пользователя (RU/EN/mixed).
 * @returns Массив implicit IntentConcept'ов (может быть пустым).
 *
 * @example
 *   detectIntentConcepts('Чем лечить лимфому у кошек')
 *   → [{ source: 'лечение', class: 'subsubject', weight: 1.5,
 *       isImplicit: true, intentDescription: 'therapeutic intent (RU)', ... }]
 *
 * @example
 *   detectIntentConcepts('Диминазин дозировка кошки')
 *   → [{ source: 'дозировка', class: 'subsubject', weight: 1.5,
 *       isImplicit: true, intentDescription: 'dosage intent (RU)', ... }]
 *
 * @example
 *   detectIntentConcepts('диагностика и лечение лимфомы')
 *   → [
 *       { source: 'диагностика', weight: 1.5, ... },
 *       { source: 'лечение', weight: 1.5, ... },
 *     ]
 *
 * @example
 *   detectIntentConcepts('что такое мастоцитома')
 *   → [{ source: 'введение', weight: 1.0, ... }]
 *
 * @example
 *   detectIntentConcepts('лимфома у кошек')
 *   → []   (no intent signal — pure subject query)
 */
export function detectIntentConcepts(query: string): IntentConcept[] {
    const q = (query || '').toLowerCase();
    if (!q.trim()) return [];

    const implicitConcepts: IntentConcept[] = [];
    const seenSubsubjects = new Set<string>();
    const phraseRanges = INTENT_PATTERNS.filter(p => p.consumePhrase).flatMap(p =>
        [...q.matchAll(new RegExp(p.pattern.source, 'gi'))].map(m => ({ from: m.index!, to: m.index! + m[0].length })));

    for (const intent of INTENT_PATTERNS) {
        const matches = [...q.matchAll(new RegExp(intent.pattern.source, 'gi'))]
            .filter(m => intent.consumePhrase || !phraseRanges.some(r => m.index! >= r.from && m.index! + m[0].length <= r.to));
        if (matches.length) {
            // Дедупликация по canonical subsubject: если 2 паттерна матчат
            // одно и то же canonical term, создаём только один концепт.
            // (First match wins — порядок в INTENT_PATTERNS имеет значение
            // для выбора description, но canonical term один и тот же.)
            if (seenSubsubjects.has(intent.subsubject)) continue;
            seenSubsubjects.add(intent.subsubject);

            implicitConcepts.push({
                terms: [intent.subsubject],
                source: intent.subsubject,
                class: 'subsubject',
                weight: intent.weight,
                synonyms: [],
                isImplicit: true,
                intentDescription: intent.description,
                ...(intent.consumePhrase ? { matchedPhrases: matches.map(m => m[0]) } : {}),
            });
        }
    }

    return implicitConcepts;
}

// ── [Ф6] Kind-intent детект ─────────────────────────────────────────────
// Паттерн «статья|article|publication|обзор|paper» в запросе →
// preferKind='article' → порядок групп к ИИ разворачивается (article-pool
// первым), kindGroupWeight инвертируется (β для книг). Вызов — в
// LibraryRetriever (S0, qs.preferKind); LibraryShelfAssembly читает только
// qs.preferKind (⚠ его импорт detectKindIntent — висячий, без вызова).
// Словарь прогнан по golden-набору v2 (ворота G6-г: «атопический дерматит
// диагностика» — book-first сохранён; «статья об атопическом дерматите» —
// article-pool первым; ложные срабатывания слова «статья» в медицинском
// контексте разбираются на воротах).
const KIND_INTENT_ARTICLE_PATTERN = new RegExp(
    // [N15 FIX / ВОЛНА 2] `стать[а-яё]*` → закрытая парадигма существительного
    // «статья» (переиспользована ARTICLE_ROUTINE_MARKER_TERMS ниже):
    // стем `стать` ловил глагол — «как стать ветеринаром» получал
    // kind-article. Глагол больше не маркер.
    `${WBS}(?:статья|статьи|статье|статью|статьёй|статьей|статей|статьям|статьями|статьях|article|publication|обзор[а-яё]*|paper)s?${WB}`,
    'i',
);

/**
 * [Ф6] Kind-intent: запрос прямо просит статью/публикацию/обзор?
 * @returns 'article' | null (null = default book-first).
 */
export function detectKindIntent(query: string): 'article' | null {
    if (!query) return null;
    return KIND_INTENT_ARTICLE_PATTERN.test(query) ? 'article' : null;
}

// ── [ВОЛНА 19 / ARTICLE-ROUTINE] Маркеры вида «статья» ───────────────────
// Рутина статей (LibraryArticleSearch) включается СТРОГИМ паттерном — БЕЗ
// «обзор»: «обзор литературы» — легитимный тип ГЛАВЫ книги, двусмысленное
// слово остаётся только в мягком [Ф6] detectKindIntent выше (статус-кво:
// preferKind-перестановка пулов, β=0.9 книгам). «Статья»/paper/publication
// в медицинском запросе — практически всегда просьба ДОКУМЕНТА-статьи.
const ARTICLE_ROUTINE_PATTERN = new RegExp(
    // [N15 FIX / ВОЛНА 2] `стать[а-яё]*` → закрытая парадигма «статья»
    // (без глагола «стать»): «как стать ветеринаром» уходило в обособленную
    // рутину статей — теперь обычный subject-путь.
    `${WBS}(?:статья|статьи|статье|статью|статьёй|статьей|статей|статьям|статьями|статьях|article|paper|publication)s?${WB}`,
    'i',
);

/**
 * [ВОЛНА 19 / ARTICLE-ROUTINE] Маркерное множество: слово запроса, которое
 * означает ВИД документа, а не содержание. Формы «статья» — полная RU-парадигма
 * (статья/статьи/статье/статью/статьёй/статей/статьям/статьями/статьях
 * покрываются стемом «стать» + отдельные формы без «ь») + EN-слова.
 * Матчинг — по concept.source (исходный токен запроса, см. ConceptBuilder
 * §types), НЕ по terms/aliases: чужой концепт с алиасом «paper» не задет.
 */
const ARTICLE_ROUTINE_MARKER_TERMS = new Set([
    // [N15 FIX / ВОЛНА 2] RU-парадигма «статья» (только существительное):
    // «стать»-глагол удалён — concept.source='стать' («как стать
    // ветеринаром») больше не включает рутину статей.
    'статья', 'статьи', 'статье', 'статью', 'статьёй', 'статьей',
    'статей', 'статьям', 'статьями', 'статьях',
    // EN-маркеры вида
    'article', 'articles', 'paper', 'papers',
    'publication', 'publications',
]);

/**
 * [ВОЛНА 19 / ARTICLE-ROUTINE] Запрос явно просит статью?
 * Строгое подмножество [Ф6] (без «обзор»). Возвращает true → LibraryQueryIntake
 * дропает маркерные концепты и ставит qs.articleIntent (особое состояние),
 * Retriever запускает обособленную рутину LibraryArticleSearch.
 */
export function detectArticleRoutineIntent(query: string): boolean {
    if (!query) return false;
    return ARTICLE_ROUTINE_PATTERN.test(query);
}

/**
 * [ВОЛНА 19 / ARTICLE-ROUTINE] Концепт — маркер вида «статья»?
 * Структурный минимум ({ source }) вместо типа Concept: без импорта
 * ConceptBuilder (у того — runtime-импорт IntentResolver для Stage 4;
 * структурная типизация исключает цикл вовсе).
 */
export function isArticleMarkerConcept(concept: { source: string }): boolean {
    const s = String(concept?.source ?? '').toLowerCase().trim();
    return s.length > 0 && ARTICLE_ROUTINE_MARKER_TERMS.has(s);
}
