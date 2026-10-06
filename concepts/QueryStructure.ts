// ============================================================================
//  QueryStructure — structure-lite парсер запроса (КОД-ВОЛНА 2)
// ============================================================================
//
// Спецификация: docs/structure-lite-spec.md (Task 22); смоук-прототип:
// scripts/smoke_structure_lite.js (Task 23, 46/46 на реальных решётках
// владельца). Дельты прототипа, вошедшие сюда (смоук-отчёт §3.5):
//   - источник стоп-слов — инъекция opts.isStop (спека-дельта №1);
//   - «-ой»/«-ей» — ДВЕ интерпретации (m-nom / f|m-gen), G2 решает по
//     финалу партнёра;
//   - instr/prep-финалы (-ым/-им/-ом/-ем/мн.) — согласование только по
//     роду, caseConf не ставится;
//   - несогласованный adj → 'unstructured' (нейтрален);
//   - G2-кандидаты: ближайший noun-like справа, при отказе — слева;
//   - partnerStem = лёгкий локальный стем (срез одной гласной/ь, len ≥ 5).
//
// Дизайн (§3 спеки):
//   - ЧИСТЫЕ функции, ноль зависимостей от plugin/словаря-качеств:
//     решётки и стоп-слова приходят ИНЪЕКЦИЕЙ через opts (isStop —
//     TextUtils, speciesSet — SPECIES_DIRECT из ConceptClassifier,
//     classHints — Stage 3 классификации ConceptBuilder'а,
//     subsubjectCanonSet — SUBSUBJECT_TERMS из LibraryAliasDictionary).
//     «Хардкодим механизм, не данные» (§6.0): ноль словарных записей.
//   - G0: сегментация по [,;] ДО токенизации (K4: tokenizeLocal стирает
//     запятые — comma-list «рвота, диарея, анорексия» требует сегментов);
//     порядок токенов и дубли СОХРАНЯЮТСЯ (не дедуп, K4).
//   - G1: shape-решётки — adj-финалы RU_ADJ_FINALS (обобщение
//     isAdjectiveEndingLocal; НЕ сливать с ADJ_SUFFIXES Stage 1 — другая
//     семантика, запрет PR-3), species, латиница → unstructured,
//     прочее ≥4 симв. → noun-like.
//   - G2: согласование adj↔noun только ВНУТРИ сегмента.
//   - G3: падеж noun-like — только confident (gen от adj-ген-партнёра
//     или финал -ов/-ев); ambig → head-кандидат по умолчанию, НЕ демоутим
//     (геометрия ру-падежей не позволяет дёшево больше).
//   - G-инверсия (K2): функциональная голова (subsubject по classHints
//     или canonSet) при ≥1 комплементе в сегменте → 'functional-head'
//     (eligible-правило для 6b, не множитель — разрыв рангов dictHit 2
//     vs 0.5 множителем не мостится).
//
// Инварианты (§3.3):
//   - детерминизм: чистая функция, одинаковый вход → одинаковый выход;
//   - нейтраль по умолчанию: неуверенное = unstructured/ambig = текущее
//     поведение конвейера;
//   - структура НИКОГДА не удаляет токены и не меняет их формы —
//     только помечает роли.
//
// Потребители: ConceptBuilder.buildConcepts (Stage 5.5 → 6b — якорная
// нормализация), волна 4 (SearchTrace-телеметрия ролей), волна 6
// (R2-триггер RS: partnerStem модификаторов).
// ============================================================================

/** Роль токена в структуре запроса (двухосевая рамка Tasks 18-19). */
export type TokenRole =
    | 'head'            // номинатив-кандидат / голова NP
    | 'modifier-adj'    // прилагательное, согласованное с головой
    | 'modifier-gen'    // уверенно генитивное существительное
    | 'functional-head' // subsubject-голова при наличии ген-комплемента (G-инверсия)
    | 'species'
    | 'unstructured';   // EN-токен, омонимия, служебное — нейтрально

/** [ВОЛНА 4 / ТЕЛЕМЕТРИЯ РОЛЕЙ] Механизм назначения роли (K11): значение
 * проставляется парсером В МОМЕНТ присвоения роли — пост-фактум из финального
 * StructToken не выводим (ambig-head и G3-head неотличимы, modifier-gen от
 * adj-партнёра и от -ов/-ев-финала неразличимы). Экспорт — для RoleTelemetry. */
export type RoleMechanism =
    | 'g1-shape'        // species / латиница / короткие / стоп (G0-G1)
    | 'g2-agreement'    // adj↔noun согласование (G2); gender-only head
    | 'g3-case'         // confident-падеж: gen от adj-партнёра / -ов/-ев (G3)
    | 'g-inversion'     // функциональная голова при комплементе (K2)
    | 'g0-ambig';       // head-кандидат по умолчанию / несогласованный adj

/** Структурный токен запроса (порядковый, с дублями — не дедуп). */
export interface StructToken {
    raw: string;                 // оригинальный регистр
    lower: string;
    role: TokenRole;
    roleSource?: RoleMechanism;  // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ] механизм (K11)
    gender?: 'm' | 'f' | 'n' | 'pl';
    caseConf?: 'nom' | 'gen';    // только confident-определения; undefined = ambig
    partnerStem?: string;        // для modifier-*: лёгкий стем партнёра (R2-триггер)
    consumedByPhrase?: boolean;  // Stage 1/2 съел (orphaned-modifier контекст)
    segmentIndex: number;        // сегмент [,;]
}

/** Результат структурного парса запроса. */
export interface QueryStructure {
    tokens: StructToken[];
    parseQuality: 'full' | 'partial' | 'none';
    segments: number;            // число непустых comma/semicolon-сегментов
}

/** Опции парсера — вся внешняя лексика инъекцией (модуль чист). */
export interface ParseStructureOpts {
    /** Токены, съеденные Stage 1/2 (слова фраз) — consumedByPhrase. */
    usedTokens?: ReadonlySet<string>;
    /** SPECIES_DIRECT (ConceptClassifier) — роль species без связей. */
    speciesSet?: ReadonlySet<string>;
    /** TextUtils.isStop — стоп-слова (спека-дельта №1 смоук-отчёта). */
    isStop?: (t: string) => boolean;
    /** Map<tokenLower, ConceptClass> из Stage 3 — подсказка G-инверсии. */
    classHints?: ReadonlyMap<string, string>;
    /** SUBSUBJECT_TERMS (LibraryAliasDictionary) — каноны функц. голов. */
    subsubjectCanonSet?: ReadonlySet<string>;
}

// ─── G1: adj-решётка (обобщение isAdjectiveEndingLocal) ────────────────────
// Кортежи [финал, род, падеж]; c === null → instr/prep (роль adj остаётся,
// caseConf не ставится). 'fm' — двойная интерпретация «-ой»/«-ей»
// (m-nom «большой дом» / f|m-gen «острой задержки») — G2 решает по партнёру.
// Проверка от 3-символьных финалов к 2-символьным (порядок массива).
// ЭКСПОРТ для будущего переиспользования в ConceptClassifier Tier 2d
// (TODO-1, §7 спеки, шаг 4 — отдельная гигиеническая правка).

type AdjGenderCode = 'm' | 'f' | 'n' | 'pl' | 'fm';
type AdjCaseCode = 'nom' | 'gen' | null;

export const RU_ADJ_FINALS: ReadonlyArray<readonly [string, AdjGenderCode, AdjCaseCode]> = [
    // 3-символьные финалы — приоритет
    ['ого', 'm', 'gen'], ['его', 'm', 'gen'],
    ['ыми', 'pl', null], ['ими', 'pl', null],
    ['ых', 'pl', 'gen'], ['их', 'pl', 'gen'],
    // 2-символьные
    ['ая', 'f', 'nom'], ['яя', 'f', 'nom'],
    ['ые', 'pl', 'nom'], ['ие', 'pl', 'nom'],
    ['ое', 'n', 'nom'], ['ее', 'n', 'nom'],
    ['ый', 'm', 'nom'], ['ий', 'm', 'nom'],
    ['ой', 'm', 'nom'], ['ой', 'fm', 'gen'],
    ['ей', 'fm', 'gen'],
    ['ую', 'f', 'gen'], ['юю', 'f', 'gen'],
    ['ым', 'm', null], ['им', 'm', null], ['ом', 'm', null], ['ем', 'm', null],
    ['ою', 'f', null], ['ею', 'f', null],
];

/** Все adj-интерпретации токена (финалы 2–3 симв., основа ≥3 — зеркало Tier 2d). */
function adjCandidates(lower: string) {
    const cands: Array<{ g: AdjGenderCode; c: AdjCaseCode }> = [];
    for (const [fin, g, c] of RU_ADJ_FINALS) {
        if (lower.length - fin.length >= 3 && lower.endsWith(fin)) cands.push({ g, c });
    }
    return cands;
}

/** Локальный лёгкий стем для partnerStem (задержка→задержк, живота→живот). */
function lightStem(w: string) {
    // [N7 FIX / ВОЛНА 4] foldYo (инлайн — модуль намеренно без импортов):
    // локальная копия лёгкого стема сворачивает ё→е (входы — сырой запрос/каноны).
    const f = w.replace(/[ёЁ]/g, m => (m === 'ё' ? 'е' : 'Е'));
    if (f.length >= 5 && /[аеёиоуыэюяь]$/.test(f)) return f.slice(0, -1);
    return f;
}

const VOWELISH = 'аеёиоуыэюя';

/**
 * G2: совместимость финала партнёра с интерпретацией adj (род + падеж).
 * c === null (instr/prep) — согласование только по роду (gender-only).
 */
function nounFinalCompat(g: AdjGenderCode, c: AdjCaseCode, partnerLower: string): boolean {
    if (/(ов|ев|ёв)$/.test(partnerLower)) return c === 'gen'; // gen-pl confident (G3)
    const f = partnerLower.slice(-1);
    if (c === null) { // gender-only (instr/prep)
        if (g === 'm') return !VOWELISH.includes(f) || f === 'ь';
        if (g === 'f') return f === 'а' || f === 'я' || f === 'ь';
        if (g === 'n') return f === 'о' || f === 'е';
        if (g === 'pl') return f === 'ы' || f === 'и';
        return false;
    }
    const key = g + '-' + c;
    switch (key) {
        case 'm-nom': return !VOWELISH.includes(f) || f === 'ь';
        case 'f-nom': return f === 'а' || f === 'я' || f === 'ь';
        case 'n-nom': return f === 'о' || f === 'е';
        case 'pl-nom': return f === 'ы' || f === 'и';
        case 'm-gen': return f === 'а' || f === 'я';
        case 'f-gen': return f === 'ы' || f === 'и';
        case 'n-gen': return f === 'а' || f === 'я';
        case 'fm-gen': return f === 'а' || f === 'я' || f === 'ы' || f === 'и';
        default: return false;
    }
}

// Внутренний токен парсинга: промежуточные роли ('adj-cand'/'noun-like')
// гарантированно сужаются алгоритмом до TokenRole до возврата
// (adj-cand → modifier-adj | unstructured; noun-like → head |
// modifier-gen | functional-head) — финальный cast снимает их честно.
type ParseToken = Omit<StructToken, 'role'> & {
    role: TokenRole | 'adj-cand' | 'noun-like';
    _adj?: Array<{ g: AdjGenderCode; c: AdjCaseCode }>;
    _adjPartner?: { caseConf?: 'nom' | 'gen' };
};

/**
 * parseQueryStructure — G0 сегментация/токенизация → G1 shape → G2
 * согласование → G3 падеж → G-инверсия. Консервативная версия:
 * «демоутим только уверенное», всё ambig — нейтрально (head-кандидат).
 */
export function parseQueryStructure(
    query: string,
    opts?: ParseStructureOpts,
): QueryStructure {
    opts = opts || {};
    // [N14 FIX / ВОЛНА 2] Предвычисленное стем-множество канонов subsubject:
    // Set(lightStem(канон)). Покрывает падежные формы в G1 — «лечении» →
    // lightStem → «лечени» == lightStem(«лечение») → «лечении» не станет
    // adj-кандидатом, хотя кончается на «ие». Без этого «лечение/воспаление/
    // заболевание» (финал «ие» ∈ RU_ADJ_FINALS) получали роль modifier-adj,
    // а истинная голова — head; искажались RED/GREEN-телеметрия (RoleTelemetry)
    // и R2-атрибуция rescue (RescueStage). Связка с N6: «лечение» дефектно и
    // в стеммере (волна 4) — правки идут рядом по плану.
    const subsubjectStems = opts.subsubjectCanonSet
        ? new Set([...opts.subsubjectCanonSet].map(c => lightStem(String(c).toLowerCase())))
        : undefined;
    const tokens: ParseToken[] = [];
    const rawSegments = String(query ?? '').split(/[,;]+/);
    const segments = rawSegments.filter(s => s.trim().length > 0).length;

    // G0 + G1: сегментация, пословная разбивка (порядок + дубли), shape.
    rawSegments.forEach((seg, si) => {
        const cleaned = seg.replace(/[^A-Za-z\u0400-\u04FF0-9\-\s]/g, ' ');
        for (const rawTok of cleaned.split(/\s+/)) {
            if (!rawTok) continue;
            const lower = rawTok.toLowerCase();
            const t: ParseToken = {
                raw: rawTok, lower, role: 'unstructured',
                consumedByPhrase: !!(opts.usedTokens && opts.usedTokens.has(lower)),
                segmentIndex: si,
            };
            // G0: числительные / короткие / стоп-слова — не участвуют в связях.
            if (/^\d+$/.test(lower) || lower.length <= 3 ||
                (opts.isStop && opts.isStop(lower))) { t.roleSource = 'g1-shape'; tokens.push(t); continue; }
            // G1: adj-кандидат (финалы 2–3, длина ≥5 — зеркало Tier 2d).
            // [N14 FIX / ВОЛНА 2] Слова-функциональные головы (subsubject:
            // «лечение», «воспаление», «диагностика»…) — НЕ adj-кандидаты:
            // класс известен из Stage 3 (classHints) или канона
            // (subsubjectCanonSet → стем-множество покрывает падежи).
            // Слово без adj-роли уходит в noun-like → функциональная голова
            // через G-инверсию K2 — как «диагностика» сегодня (контроль
            // таблицы N14). Слова-НЕ-каноны с финалом «ие» («острая»,
            // «хронические») не задеты — adj-связи сохранены.
            const subjStem = (subsubjectStems && subsubjectStems.has(lightStem(lower)))
                || opts.classHints?.get(lower) === 'subsubject'
                || opts.subsubjectCanonSet?.has(lower);
            const adj = !subjStem && /[а-яё]/i.test(lower) && lower.length >= 5 ? adjCandidates(lower) : [];
            if (adj.length > 0) { t._adj = adj; t.role = 'adj-cand'; tokens.push(t); continue; }
            // G1: species (роль, без связей).
            if (opts.speciesSet && opts.speciesSet.has(lower)) { t.role = 'species'; t.roleSource = 'g1-shape'; tokens.push(t); continue; }
            // G1: латиница / прочее → unstructured; кириллица → noun-like.
            if (!/[а-яё]/i.test(lower)) { t.roleSource = 'g1-shape'; tokens.push(t); continue; }
            t.role = 'noun-like';
            tokens.push(t);
        }
    });

    // G2: согласование (внутри сегмента; приоритет партнёра справа,
    // при отказе — ближайший слева; дальше не ищем — консервативность).
    let links = 0;
    tokens.forEach((A, i) => {
        if (A.role !== 'adj-cand') return;
        const cands: ParseToken[] = [];
        for (let j = i + 1; j < tokens.length && tokens[j].segmentIndex === A.segmentIndex; j++) {
            if (tokens[j].role === 'noun-like') { cands.push(tokens[j]); break; } // ближайший справа
        }
        if (cands.length === 0) {
            for (let j = i - 1; j >= 0 && tokens[j].segmentIndex === A.segmentIndex; j--) {
                if (tokens[j].role === 'noun-like') { cands.push(tokens[j]); break; } // ближайший слева
            }
        }
        for (const cand of cands) {
            let done = false;
            for (const interp of A._adj ?? []) {
                if (nounFinalCompat(interp.g, interp.c, cand.lower)) {
                    A.role = 'modifier-adj';
                    A.roleSource = 'g2-agreement'; // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ]
                    A.gender = interp.g === 'fm' ? 'f' : interp.g;
                    A.caseConf = interp.c === null ? undefined : interp.c;
                    A.partnerStem = lightStem(cand.lower);
                    cand._adjPartner = { caseConf: interp.c === null ? undefined : interp.c };
                    links++;
                    done = true;
                    break;
                }
            }
            if (done) break; // консервативно: ближайший подходящий
        }
        if (A.role === 'adj-cand') { A.role = 'unstructured'; A.roleSource = 'g0-ambig'; } // несогласованный adj — нейтрален
    });

    // G3: падеж noun-like (confident only; ambig → head-кандидат).
    let maxNounPerSeg = 0;
    const segNoun = new Map<number, number>();
    tokens.forEach(t => {
        if (t.role !== 'noun-like') return;
        if (t._adjPartner) {
            if (t._adjPartner.caseConf === 'gen') { t.role = 'modifier-gen'; t.caseConf = 'gen'; t.roleSource = 'g3-case'; }
            else if (t._adjPartner.caseConf === 'nom') { t.role = 'head'; t.caseConf = 'nom'; t.roleSource = 'g3-case'; }
            else { t.role = 'head'; t.roleSource = 'g2-agreement'; } // gender-only связь (instr/prep) — caseConf не ставим
        } else if (/(ов|ев|ёв)$/.test(t.lower)) {
            t.role = 'modifier-gen'; t.caseConf = 'gen'; t.roleSource = 'g3-case'; // gen-pl confident
        } else {
            t.role = 'head'; t.roleSource = 'g0-ambig'; // ambig → head-кандидат по умолчанию, НЕ демоутим
        }
        segNoun.set(t.segmentIndex, (segNoun.get(t.segmentIndex) ?? 0) + 1);
    });
    for (const v of segNoun.values()) maxNounPerSeg = Math.max(maxNounPerSeg, v);

    // G-инверсия (K2): функциональная голова = subsubject-класс (classHints
    // из Stage 3) или канон SUBSUBJECT_TERMS; при ≥1 комплементе в сегменте
    // (modifier-gen / head) — роль functional-head (6b исключит из eligible).
    // [v3.3 / Fix A — AUDIT_KATAGEN_V3_2 §5] Двухпроходность + канон-тайбрейк.
    // Однопроходная версия мутировала роли ВНУТРИ обхода: при ДВУХ
    // subsubject-токенах в сегменте («катаген морфология»: катаген — словарный
    // class-subject, морфология — канонный аспект) флипался всегда ПЕРВЫЙ по
    // порядку — СУБЪЕКТ := functional-head (терял якорность), аспект
    // оставался head → main = АСПЕКТ; якорь зависел только от порядка слов
    // («морфология катагена» давала main=катаген — противоположный якорь от
    // тех же слов). Два источника «subsubject-ности» неравноценны: курируемый
    // канон аспект-слов (морфология/терапия/дозировка/лечение) и словарный
    // класс субъекта-процесса (катаген в канон НЕ входит) — тайбрейк между
    // ними и закрывает дефект.
    // Проход 1: кандидаты по ИСХОДНЫМ ролям, БЕЗ мутации в цикле (все
    // isFunc-токены сегмента видят друг друга head-ами). Проход 2 —
    // тайбрейк ПО СЕГМЕНТУ (G0-сегменты независимы): один кандидат — флип
    // как раньше (K2 «терапия живота»); при >1 — флипаются ТОЛЬКО канонные
    // аспект-слова, словарный class-subject остаётся head; все-не-канон или
    // все-канон — статус-кво однопроходной версии (все, кроме последнего;
    // последний — только при не-isFunc комплементе в сегменте).
    const invSegments = new Map<number, Array<{ t: ParseToken; canon: boolean }>>();
    tokens.forEach(N => {
        if (N.role !== 'head' && N.role !== 'modifier-gen') return;
        const canon = !!(opts.subsubjectCanonSet && opts.subsubjectCanonSet.has(N.lower));
        const isFunc = canon || !!(opts.classHints && opts.classHints.get(N.lower) === 'subsubject');
        if (!isFunc) return;
        const hasComplement = tokens.some(M =>
            M !== N && M.segmentIndex === N.segmentIndex &&
            (M.role === 'modifier-gen' || M.role === 'head'));
        if (!hasComplement) return;
        const arr = invSegments.get(N.segmentIndex);
        if (arr) arr.push({ t: N, canon });
        else invSegments.set(N.segmentIndex, [{ t: N, canon }]);
    });
    invSegments.forEach(group => {
        const invToFlip: ParseToken[] = [];
        if (group.length === 1) {
            // Статус-кво K2: единственный subsubject-токен сегмента — аспект
            // («терапия» отдаёт якорность комплементу «живота»).
            invToFlip.push(group[0].t);
        } else {
            const canonOnly = group.filter(g => g.canon);
            if (canonOnly.length > 0 && canonOnly.length < group.length) {
                // Fix A: смешанный сегмент — флипаются только канонные
                // аспект-слова; словарный class-subject (катаген) остаётся
                // head и держит якорность.
                invToFlip.push(...canonOnly.map(g => g.t));
            } else {
                // Статус-кво однопроходной версии (вырожденные сегменты —
                // все-не-канон / все-канон): все, кроме последнего; последний
                // флипается только при не-isFunc комплементе (субъекте).
                const seg = group[0].t.segmentIndex;
                const hasPlainComplement = tokens.some(M =>
                    group.every(g => g.t !== M) && M.segmentIndex === seg &&
                    (M.role === 'modifier-gen' || M.role === 'head'));
                invToFlip.push(...group.slice(0, -1).map(g => g.t));
                if (hasPlainComplement) invToFlip.push(group[group.length - 1].t);
            }
        }
        for (const N of invToFlip) {
            N.role = 'functional-head';
            N.roleSource = 'g-inversion'; // [ВОЛНА 4 / ТЕЛЕМЕТРИЯ]
        }
    });

    // parseQuality (§3.2): full — есть разрешённые G2-связи или ≥2 noun-like
    // в одном сегменте; partial — токены есть, confident-связей нет;
    // none — <2 структурных токенов (правила 6b отключены, §4.2).
    const structural = tokens.filter(t =>
        t.role === 'modifier-adj' || t.role === 'modifier-gen' ||
        t.role === 'head' || t.role === 'functional-head').length;
    let parseQuality: QueryStructure['parseQuality'] = 'none';
    if (links > 0 || maxNounPerSeg >= 2) parseQuality = 'full';
    else if (structural >= 2) parseQuality = 'partial';

    // Чистка служебных полей (промежуточные роли уже сужены — инвариант
    // алгоритма, см. ParseToken).
    for (const t of tokens) { delete t._adj; delete t._adjPartner; }
    return { tokens: tokens as StructToken[], parseQuality, segments };
}
