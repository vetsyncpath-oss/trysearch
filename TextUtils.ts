/**
 * TextUtils.ts
 *
 * Единый источник примитивов, общих для поиска и индексации:
 *  - стоп-слова RU/EN (точные + префиксы) и проверка isStop;
 *  - токенизация (tokenize) и минимальная длина термина (MIN_TERM_LEN);
 *  - семейство word-boundary матчеров: wbContains / wbCountOccurrences /
 *    wbContainsStem / wbCountStem / wbContainsStemLoose (+ лёгкий стеммер
 *    stemRuLight и сравнение основ wordsStemEqual);
 *    [ВОЛНА 21b / R3] wbContainsStem/wbCountStem для многословных игл —
 *    пословный фразовый стем текст-сайда (wbContainsStemPhrase: смежные
 *    окна, стем каждого слова, согласование порядка) — F6-фразы («костный
 *    мозг» → «костного мозга») больше не слепы; одиночные иглы — байт-в-байт
 *    прежняя семантика;
 *  - плоский скоринг страницы по терминам (scorePageForTerms);
 *  - хэш cyrb53, алиасы frontmatter (extractAliases), чистка заголовков
 *    (cleanHeadingForScoring, stripPdfWikilinks), извлечение PDF-викилинков
 *    (extractPdfWikilink);
 *  - концепт-хелперы для BodySearch: checkConceptsCoverage,
 *    phraseIntersectPages, passesBodyConceptFilter, dedupeBodyShelfByChapter,
 *    extractBestSnippet;
 *  - NFC-нормализация путей (normalizePdfPath / normalizeLinktext).
 *
 * Импортировать отсюда, а не определять локально в каждом модуле.
 */

// ==================================================================================
// СТОП-СЛОВА (точное совпадение)
// ==================================================================================

// Русские и английские служебные слова. Отдельные группы:
//  - разговорные «подробнее/конкретнее/точнее…» — не должны становиться темой
//    запроса (subjectWord);
//  - «ещё» — ё-вариант к 'еще' (нужны обе формы);
//  - мета-реплики о книге/источнике («в книге НАПИСАНО», «в главе ГОВОРИТСЯ»)
//    — предметом запроса не бывают, иначе поиск идёт по слову «книге»
//    и матчит почти каждую заметку.
export const RU_STOP_WORDS = new Set([
    // русские служебные слова
    'и', 'в', 'во', 'не', 'что', 'он', 'на', 'я', 'с', 'со', 'как', 'а', 'то', 'все',
    'она', 'так', 'его', 'но', 'да', 'ты', 'к', 'у', 'же', 'вы', 'за', 'бы', 'по',
    'только', 'ее', 'мне', 'было', 'вот', 'от', 'меня', 'еще', 'нет', 'о', 'об', 'из',
    'ему', 'теперь', 'когда', 'даже', 'ну', 'вдруг', 'ли', 'если', 'уже', 'или', 'ни',
    'быть', 'был', 'него', 'до', 'вас', 'нибудь', 'опять', 'уж', 'вам', 'ведь', 'там',
    'потом', 'себя', 'ничего', 'ей', 'может', 'они', 'тут', 'где', 'есть', 'надо', 'ней',
    'для', 'мы', 'тебя', 'их', 'чем', 'была', 'сам', 'чтоб', 'без', 'будто', 'человек',
    'чего', 'раз', 'тоже', 'себе', 'под', 'будет', 'ж', 'тогда', 'кто', 'этот', 'того',
    'потому', 'этого', 'какой', 'совсем', 'ним', 'здесь', 'этом', 'один', 'почти', 'мой',
    'тем', 'чтобы', 'нее', 'сейчас', 'были', 'куда', 'зачем', 'всех', 'никогда', 'можно',
    'при', 'наконец', 'два', 'другой', 'хоть', 'после', 'над', 'больше', 'тот',
    'через', 'эти', 'нас', 'про', 'всего', 'них', 'какая', 'много', 'разве', 'три',
    'эту', 'моя', 'впрочем', 'хорошо', 'свою', 'этой', 'перед', 'иногда', 'лучше',
    'чуть', 'том', 'нельзя', 'такой', 'им', 'более', 'всегда', 'конечно', 'всю', 'между',
    'это',
    // разговорные filler'ы — не тема запроса (subjectWord)
    'подробнее', 'поподробнее', 'подробней', 'поподробней',
    'конкретнее', 'точнее', 'яснее', 'понятнее',
    // Metapоисковые и разговорные
    'привет', 'спасибо', 'благодарю', 'благодар', 'пожалуйста',
    'ок', 'ok', 'спс',
    'какие', 'какое',
    'могу', 'могли', 'можешь', 'можете',
    'нужно', 'хочу', 'хотел', 'хотим',
    'должен', 'должны', 'должно',
    'тех',
    'её', 'наш', 'ваш',
    'либо',
    'каких',
    // ё-вариант к 'еще': в словаре нужны обе формы.
    'ещё',
    // Мета-реплики о книге/источнике не бывают предметом запроса
    // («в книге НАПИСАНО», «в главе ГОВОРИТСЯ»). Падежные формы — здесь;
    // exact 'книга'/'книги' — в STOP_PREFIXES.
    'книге', 'книгу', 'книгой', 'главе', 'главу', 'главой',
    'написано', 'сказано', 'говорится', 'упоминается', 'упомянута',
    'описано', 'указано', 'показано',
    // английские служебные слова
    'the', 'and', 'is', 'in', 'to', 'of', 'that', 'this', 'for', 'on', 'with', 'as',
    'are', 'was', 'but', 'by', 'from', 'at', 'which', 'be', 'an', 'or', 'not', 'have',
    'has', 'had', 'it', 'its', 'they', 'their', 'we', 'our', 'you', 'your', 'can',
    'will', 'would', 'could', 'should', 'about', 'more', 'some', 'one', 'all', 'also',
    'any', 'other', 'new', 'up', 'out', 'like', 'just', 'time', 'make', 'people',
    'year', 'good', 'them', 'see', 'use', 'how', 'each', 'she', 'do', 'did', 'him',
    'his', 'been', 'who', 'than', 'now', 'into', 'then', 'so', 'when',
]);

// ==================================================================================
// СТОП-ПРЕФИКСЫ (совпадение по началу слова)
// ==================================================================================

// Служебно-библиотечная лексика — маркеры КОМАНДЫ, а не содержания
// («библиотек…», «поиск», «search»…). Здесь только имена-существительные;
// глагольные формы («найди», «расскажи»…) — в VERB_PREFIXES. Формы точные,
// не жадные: 'книга'/'книги', а не 'книг' (матчил бы «книговедение»).
export const STOP_PREFIXES: readonly string[] = [
    'библиотек', 'хранилище', 'хранилища', 'литератур', 'учебник',
    'книга', 'книги',
    'поиск', 'search', 'library', 'vault', 'look',
];

// ==================================================================================
// ПРОВЕРКА СТОП-СЛОВА
// ==================================================================================

export function isStop(t: string): boolean {
    if (!t) return true;
    // NFC-нормализация: буфер обмена macOS даёт NFD, и сравнение молча падает.
    const tl = (t || '').normalize('NFC').toLowerCase().trim();
    if (!tl) return true;
    if (RU_STOP_WORDS.has(tl)) return true;
    for (const p of STOP_PREFIXES) {
        if (tl === p || tl.startsWith(p)) return true;
    }
    return false;
}

// ==================================================================================
// WORD-BOUNDARY ПОИСК ВХОЖДЕНИЙ
// ==================================================================================
// «Буква» = латиница/кириллица/цифра. Вхождение считается отдельным словом,
// только если по обе стороны от него — не-буквы (начало/конец строки, пробел,
// пунктуация): «гист» не матчит «гистопатология».

const isLetterChar = (ch: string): boolean => /[a-zа-яё0-9]/i.test(ch);

// ── лёгкий стеммер (сравнение слово-в-слово) ─────────────────────────────────
//
// Срезает самое длинное частотное русское окончание, не трогая основу короче
// 3 букв; не-кириллица возвращается как есть (словоформы латиницы добирает
// caller). Это эвристика, а не морфоанализатор: возможны лишние совпадения
// («рана» ≈ «рано»), что для буста порядка слов приемлемо (recall важнее
// precision, бонус ограничен ×1.5).
//
// Отличие от wbContainsStem: там needle ищется В ТЕКСТЕ (evidence), здесь
// сравниваются ДВА отдельных слова — основа позиционного матчинга
// computeQueryOrderBonus (LibraryScoring.ts).

// [N6 FIX / ВОЛНА 4] Полная таблица флексий: добавлены -ых/-их/-ым/-им
// (род./дат. мн. прилагательных: прогон V2 — 19/27 падежных пар промахов),
// -ами/-ями (творит. мн. существительных), парадигма -ия (ия/ию/ией/ием/
// ии — сводит «лечение/лечения/лечению/лечением/лечении» к одной основе
// «лечен»: «лечение» срезает «ие», «лечения» — добавленную «ия»),
// беглые -ок/-ек («желудок»/«кошек»).
// [N7 FIX / ВОЛНА 4] «ёв» удалён из списка: после foldYo он дублирует «ев».
// ЭКСПОРТ (была приватной): таблица нужна wbContainsStem (N3) как единый
// источник флексий — см. RU_INFLECTIONS_SET ниже.
export const RU_LIGHT_ENDINGS = [
    'ого', 'его', 'ому', 'ему', 'ыми', 'ими',
    'иями', 'иям', 'иях',                                // [N6] творит./дат./предл. мн. парадигмы -ия
    'ия', 'ию', 'ией', 'ием', 'ии',                     // [N6] «лечение»↔«лечения» — одна основа «лечен»
    'ами', 'ями',                                        // [N6] творит. мн. существительных
    'ая', 'яя', 'ое', 'ее', 'ые', 'ие', 'ой', 'ей', 'ый', 'ий',
    'ых', 'их', 'ым', 'им',                              // [N6] род./дат. мн.
    'ом', 'ем', 'ах', 'ях', 'ам', 'ям', 'ов', 'ев',
    'ую', 'юю', 'ью', 'ок', 'ек',                        // [N6] беглые гласные
    'а', 'я', 'о', 'е', 'ы', 'и', 'у', 'ю', 'й', 'ь',
].sort((a, b) => b.length - a.length);

// [N3 FIX / ВОЛНА 4] Единая таблица флексий для проверки хвоста в
// wbContainsStem: хвост слова текста после основы иглы — ТОЛЬКО элемент
// этого множества ('' ∈ set — точное слово). Защита от дрейфа концепта
// («опухоль» ≠ «опухолевый») становится структурной: «евый» — не флексия.
export const RU_INFLECTIONS_SET: ReadonlySet<string> = new Set(['', ...RU_LIGHT_ENDINGS]);

const HAS_CYRILLIC_RE = /\p{Script=Cyrillic}/u;
const RU_LIGHT_MIN_STEM = 3;

// [N7 FIX / ВОЛНА 4] Орфографическая свёртка ё→е для слоя МАТЧИНГА
// (никогда — для отображения: цитаты/сниппеты идут мимо матчёров).
// Прогон V2: свёртки не было нигде — «лёгкие» ≠ «легкие» в обе стороны
// (wbContains/wbContainsStem/tokenize), «мертворождением» ≠ «мёртворождение»;
// единственное место равенства е/ё — беглая гласная. Точки применения:
// tokenize (обе ветки), wbContains/wbContainsPrefix/wbContainsStem*,
// stemRuLight, фразовый слой (splitPhraseWords/getPhraseScan) и локальные
// lightStem-копии (QueryStructure/QRD). Кеш тела — версия 3→4 (ребилд).
export const foldYo = (s: string): string =>
    String(s ?? '').replace(/[ёЁ]/g, m => (m === 'ё' ? 'е' : 'Е'));

// [N3 FIX / ВОЛНА 4] Основа иглы для wbContainsStem: срез самого длинного
// известного окончания (RU_LIGHT_ENDINGS), если остаток ≥ 4; иначе — слово
// без среза (своя собственная основа: «нефрит» не режем — «ит» ∉ окончания;
// «гения» с «ия»→«ген» < 4 — не режем). Гарантия: основа ≥4 для иглы ≥6 —
// как и в прежнем коде, но срез морфологический, а не слепой -2.
// [Ф2a / v6-ЭКСПОРТ] нужна индексации стем-ключей termPages (BodySearchCache
// .buildFileIndex) и лукап-фолбэку termPagesGet: ОДНОСЛОВНЫЕ аргументы
// (токены tokenize однословны; многословную строку срезает по хвосту фразы —
// вызывать только на отдельных словах).
export function cutRuInflection(w: string): string {
    for (const end of RU_LIGHT_ENDINGS) {
        if (w.length - end.length >= 4 && w.endsWith(end)) {
            return w.slice(0, w.length - end.length);
        }
    }
    return w;
}

/**
 * Лёгкая основа слова: lowercase + foldYo [N7] + срез самого длинного русского
 * окончания (основа ≥3) + правило беглых гласных [N6]; не-кириллица — как есть.
 *
 * [N6 FIX / ВОЛНА 4] Правило беглых гласных (ПОСЛЕ среза окончания): основа
 * кончается на {к,х}, перед которой СОГЛАСНАЯ → в косвенных формах там
 * появляется/исчезает гласная — срезаем и её: кошка→кошк→кош (кошек→кош ✓),
 * желудка→желудк→желуд (желудок→желуд ✓ — срез «ок»), лёгкие→лёгк→лёг
 * (лёгких→лёгх→лёг ✓ — к/х-чередование сводится).
 * «г» ИСКЛЮЧЕНО из правила: согласный+г (мозг/долг) — БЕЗ беглой, срез
 * ломал бы «мозг»↔«мозга» (план §11.2 прямо требует «мозг — не трогаем»;
 * все примеры плана покрываются {к,х}). Гласная перед {к,г,х} — не трогаем
 * (шок/мозг/берег — основа без среза остаётся).
 * Осознанные ограничения (задокументированы регрессионной таблицей):
 * «рана»≈«рано» (существующее слияние, recall>precision для буста порядка);
 * НЕидемпотентность сохраняется (повторный вызов срезает дальше:
 * «мастоцитома»→«мастоцитом», повтор→«мастоцит») — КОНТРАКТ: стем
 * применяется один раз (grep вложенных вызовов при имплементации — чисто).
 *
 * Примеры: «бактериального» и «бактериальный» → 'бактериальн';
 * «цистита» и «цистит» → 'цистит'; «лечение»/«лечения» → 'лечен';
 * «кошка»/«кошек»/«кошками» → 'кош'; 'Cats' → 'cats'.
 */
export function stemRuLight(word: string): string {
    const lower = foldYo(String(word ?? '').toLowerCase()); // [N7 FIX]
    if (!lower) return lower;
    if (!HAS_CYRILLIC_RE.test(lower)) return lower;
    for (const end of RU_LIGHT_ENDINGS) {
        if (lower.length - end.length >= RU_LIGHT_MIN_STEM && lower.endsWith(end)) {
            const stem = lower.slice(0, lower.length - end.length);
            // [N6 FIX] Беглые гласные: {к,х} после согласной — срез и её
            // (основа после среза ≥ RU_LIGHT_MIN_STEM: «кошк»→«кош» — 3).
            if (stem.length - 1 >= RU_LIGHT_MIN_STEM && stem.length >= 2 &&
                /[кх]$/.test(stem) && /[бвгджзйклмнпрстфцчшщ]$/.test(stem.slice(0, -1))) {
                return stem.slice(0, -1);
            }
            return stem;
        }
    }
    return lower;
}

/**
 * Равенство двух слов по лёгким основам (регистр не важен). Покрывает
 * падежи/число русских существительных и прилагательных. Осознанные ложные
 * совпадения: «рана» ≈ «рано» (эвристика стеммера); «почки» ≠ «печень».
 */
export function wordsStemEqual(a: string, b: string): boolean {
    if (!a || !b) return false;
    const la = foldYo(a.toLowerCase()), lb = foldYo(b.toLowerCase()); // [N7 FIX]
    if (la === lb) return true;
    return stemRuLight(la) === stemRuLight(lb) && stemRuLight(la).length >= RU_LIGHT_MIN_STEM;
}

/**
 * Число слов в тексте, стем-равных заданному (cap maxCount). Дополняет
 * wbCountStem: защита того матчера от прилагательных-производных
 * («опухоль» ≠ «опухолевый») заодно режет ПАДЕЖИ прилагательных
 * («бактериального» ≠ «бактериальный»), а здесь это одно слово в разных
 * формах и считается. Вызывающий код берёт max(wbCountStem,
 * countStemEqualWords): первый сильнее в EN мн. числе
 * (reticulocytes↔reticulocyte), второй — в русских падежах прилагательных.
 */
export function countStemEqualWords(text: string, word: string, maxCount: number = 25): number {
    if (!text || !word) return 0;
    const target = String(word).toLowerCase();
    if (target.length < 3) return 0;
    let count = 0;
    const words = String(text).toLowerCase().split(/[^\p{L}\p{N}_]+/u);
    for (const w of words) {
        if (count >= maxCount) break;
        if (w && w.length >= 3 && wordsStemEqual(w, target)) count++;
    }
    return count;
}

// ── [ВОЛНА 21b / R3] Пословный фразовый стем текст-сайда ─────────────────────
//
// F6 (аудит «красный костный мозг», §4.1): wbContainsStem резал -2 ОТ ВСЕЙ
// ФРАЗЫ («костный мозг» → основа «костный мо») — многословный терм был слеп
// к падежным формам собственной фразы: «костный мозг» не матчит заголовок
// «ПАТОЛОГИЯ КОСТНОГО МОЗГА». Фикс: для игл из ≥2 слов — стем КАЖДОГО слова
// + согласование порядка + СМЕЖНОСТЬ (слайдинг-окно по словам текста).
// Падежная форма фразы сохраняет соседство слов («костного мозга»), поэтому
// gap 0: разрыв («костная ткань … мозга») и инверсия («мозг костный») — no
// match, точность main-матча выше bag-of-words (прецедент HOTFIX-13 для
// parents — несмежный bag — остаётся в своей функции без изменений).

/** Разделитель слов для фразового матчинга (пробелы/пунктуация/дефисы). */
const PHRASE_WORD_SPLIT_RE = /[^\p{L}\p{N}_]+/u;

/** Слова нижнего регистра иглы/фразы (пустые отфильтрованы).
 *  [Ф2a / v6-экспорт] нужна BodySearchCache.buildFileIndex (pillStems —
 *  пословные stemRuLight строк пилюль). */
export function splitPhraseWords(s: string): string[] {
    // [N7 FIX / ВОЛНА 4] foldYo: фразовый слой матчит е/ё-варианты (раньше
    // «лёгкие» ≠ «легкие» и в фразах).
    return foldYo(String(s ?? '').toLowerCase()).split(PHRASE_WORD_SPLIT_RE).filter(w => w.length > 0);
}

/** Кеш сплита haystack + ленивые stemRuLight-основы его слов (LRU-2). */
interface PhraseScan {
    hay: string;
    words: string[];
    stems: (string | undefined)[];
}
const phraseScanCache: PhraseScan[] = [];

/**
 * Сплит haystack на слова (lowercase) с ленивыми основами. Ключ — САМА
 * строка (равенство по значению): доминирующий паттерн скоринга —
 * чередование «headingLow / bodyLow» НА КАЖДЫЙ терм (LibraryScoring:
 * wbCountStem(headingLow, t) → wbCountStem(bodyLow, t) → …), поэтому
 * LRU-2 держит ОБЕ строки кандидата резидентно — цикл «кандидат × концепт
 * × терм» переиспользует два сплита вместо N сплитов по O(n) на терм.
 * Семантика — чистая функция от haystack (кеш не меняет результат).
 */
function getPhraseScan(haystack: string): PhraseScan {
    for (let k = 0; k < phraseScanCache.length; k++) {
        const c = phraseScanCache[k];
        if (c.hay === haystack) {
            if (k > 0) {
                phraseScanCache.splice(k, 1);
                phraseScanCache.unshift(c);
            }
            return c;
        }
    }
    const words = foldYo(haystack.toLowerCase()).split(PHRASE_WORD_SPLIT_RE).filter(w => w.length > 0); // [N7 FIX]
    const scan: PhraseScan = { hay: haystack, words, stems: new Array<string | undefined>(words.length) };
    phraseScanCache.unshift(scan);
    if (phraseScanCache.length > 2) phraseScanCache.length = 2;
    return scan;
}

/** stemRuLight i-го слова скана — с заполнением ленивого слота. */
function phraseStemAt(scan: PhraseScan, i: number): string {
    let s = scan.stems[i];
    if (s === undefined) {
        s = stemRuLight(scan.words[i]);
        scan.stems[i] = s;
    }
    return s;
}

/**
 * Беглая гласная: основы равны с точностью до ОДНОЙ удалённой «е»/«ё» в
 * более длинной («узел» ≡ «узл(ы/а)…»: узлы→«узл», узел→«узел» — разница
 * ровно в беглой «е»; то же семейство: «котел»/«котлы», «палец»/«пальцы»).
 * Служит подканалом (b2) ТОЛЬКО фразового предиката: номинатив ед./мн.
 * («лимфатический узел» ↔ «лимфатические узлы») — после среза окончаний
 * основы «лимфатическ» равны, а «узел»/«узл» расходятся беглой гласной.
 * Ложные срабатывания ограничены: разница длин ровно 1, удаление — строго
 * «е»/«ё», и всё это внутри смежного окна с остальными словами фразы.
 * Длина КОРОТКОЙ основы ≥3 (конвенция RU_LIGHT_MIN_STEM).
 */
function stemFugitiveEqual(a: string, b: string): boolean {
    if (a === b) return false; // тривиальное равенство закрывает канал (b)
    const [long, short] = a.length > b.length ? [a, b] : [b, a];
    if (long.length - short.length !== 1 || short.length < RU_LIGHT_MIN_STEM) return false;
    for (let k = 0; k < long.length; k++) {
        if ((long[k] === 'е' || long[k] === 'ё') &&
            long.slice(0, k) + long.slice(k + 1) === short) {
            return true;
        }
    }
    return false;
}

/**
 * Пословное совпадение слова иглы со словом текста (объединение каналов):
 *  (a) точное равенство (lowercase) — короткие неизменяемые слова-предлоги
 *      («и», «у», «в») матчатся ТОЛЬКО так и держат смежность фразы;
 *  (b) stemRuLight-равенство основ (двунаправленно) — согласование падежей,
 *      включая прилагательные: «костный» ≡ «костного» ≡ «костном» (основа
 *      «костн»); «опухоли» ≡ «опухоль»; «мозг» ≡ «мозга»;
 *  (b2) беглая гласная «е»/«ё» (stemFugitiveEqual) — номинатив ед./мн.
 *      мужских -ел/-ец слов: «лимфатический узел» ↔ «лимфатические узлы»;
 *  (c) одиночный матчер wbContainsStem(слово-текста, слово-иглы) — RU-стем
 *      ≥6 с adjective-защитой, EN-мн. число, NOMINAL_NIE — зеркалит ветку
 *      одиночных слов: «анемии» → «анемий» (суффикс «й» допустим, а
 *      stemRuLight режет «ий» слишком жадно). Рекурсия конечна: слово —
 *      не фраза, фразовая ветка внутри вернёт false сразу.
 * Быстрый выход по несовместимым длинам (|Δ|>5 невозможен ни в одном канале:
 * срез окончания ≤3 у (b)/(c), суффикс ≤3 у (c), беглая гласная +1 у (b2))
 * — до стем-вычислений.
 */
function phraseWordMatches(
    needleWord: string,
    needleStem: string,
    scan: PhraseScan,
    i: number,
): boolean {
    const textWord = scan.words[i];
    if (needleWord === textWord) return true;                                    // (a)
    const textStem = phraseStemAt(scan, i);
    if (needleStem === textStem && needleStem.length >= RU_LIGHT_MIN_STEM) return true;  // (b)
    if (stemFugitiveEqual(needleStem, textStem)) return true;                    // (b2)
    const d = needleWord.length - textWord.length;
    if (d > 5 || d < -5) return false;                                           // быстрый выход
    // (c-pre) Для кириллических игл-слов канал (c) = ТОЛЬКО RU-ветка одиночного
    // матчера, которая требует textWord.startsWith(основа-2) — проверяем ДО
    // вызова: на реальном теле почти все слова отпадают здесь (латиница в
    // корпусе редка — ей остаётся полный путь ниже).
    if (needleWord.length >= 6 && HAS_CYRILLIC_RE.test(needleWord) &&
        !textWord.startsWith(needleWord.slice(0, -2))) {
        return false;
    }
    return wbContainsStem(textWord, needleWord);                                 // (c)
}

/**
 * [ВОЛНА 21b / R3] Фразовый стем per-word: есть ли игла (≥2 слов) в тексте
 * КАК СМЕЖНАЯ ПОСЛЕДОВАТЕЛЬНОСТЬ стем-равных слов. «костный мозг» →
 * «ПАТОЛОГИЯ КОСТНОГО МОЗГА» ✓ («костн»+«мозг»); «в красном костном мозге» ✓.
 * Двунаправленно (предикат (b)): игла-род. ↔ текст-им. тоже матчится.
 * Над-набор прежней whole-phrase ветки: её contiguous-stem — частный случай
 * окна. НЕ-фраза (<2 слов после сплита) → false (вызывающий идёт одиночным
 * путём). Экспорт — для точечных потребителей и смоука.
 */
export function wbContainsStemPhrase(haystack: string, needle: string): boolean {
    if (!haystack || !needle) return false;
    const needleWords = splitPhraseWords(needle);
    if (needleWords.length < 2) return false;
    const needleStems = needleWords.map(stemRuLight);
    const scan = getPhraseScan(haystack);
    const n = needleWords.length;
    for (let i = 0; i + n <= scan.words.length; i++) {
        let ok = true;
        for (let j = 0; j < n; j++) {
            if (!phraseWordMatches(needleWords[j], needleStems[j], scan, i + j)) {
                ok = false;
                break;
            }
        }
        if (ok) return true;
    }
    return false;
}

/**
 * Счётная пара к wbContainsStemPhrase: число смежных окон-вхождений фразы
 * (каждое точное контигуальное вхождение — окно; двойного счёта нет —
 * счётчик ЗАМЕЩАЕТ exactCount, а не складывается с ним). Кап maxCount.
 */
function wbCountStemPhrase(haystack: string, needle: string, maxCount: number): number {
    const needleWords = splitPhraseWords(needle);
    if (needleWords.length < 2) return 0;
    const needleStems = needleWords.map(stemRuLight);
    const scan = getPhraseScan(haystack);
    const n = needleWords.length;
    let count = 0;
    for (let i = 0; i + n <= scan.words.length && count < maxCount; i++) {
        let ok = true;
        for (let j = 0; j < n; j++) {
            if (!phraseWordMatches(needleWords[j], needleStems[j], scan, i + j)) {
                ok = false;
                break;
            }
        }
        if (ok) count++;
    }
    return count;
}

/**
 * Есть ли needle в haystack как отдельное слово (word-boundary, точное
 * вхождение подстроки).
 */
export function wbContains(haystack: string, needle: string): boolean {
    if (!needle || !haystack || haystack.length < needle.length) return false;
    // [N7 FIX / ВОЛНА 4] Свёртка ё→е ОБЕИХ операндов (регистр сохраняется —
    // как в прежнем точном канале): «легкие» матчит «лёгкие». Раньше —
    // false в обе стороны (прогон V2), единственное место равенства е/ё
    // было в беглой гласной стемминга.
    const hay = foldYo(haystack);
    const ndl = foldYo(needle);
    let from = 0;
    while (true) {
        const idx = hay.indexOf(ndl, from);
        if (idx === -1) return false;
        if (idx > 0 && isLetterChar(hay[idx - 1])) {
            from = idx + 1;
            continue;
        }
        const after = idx + ndl.length;
        if (after < hay.length && isLetterChar(hay[after])) {
            from = idx + 1;
            continue;
        }
        return true;
    }
}

/**
 * Число word-boundary вхождений needle, с потолком maxCount (защита от глав
 * с сотнями повторов).
 */
export function wbCountOccurrences(haystack: string, needle: string, maxCount: number = 25): number {
    if (!needle || !haystack || haystack.length < needle.length) return 0;
    // [FIX P1-8-семейство / OVERHAUL] Свёртка ё→е обеих операндов — числовой
    // близнец обязан повторять семантику wbContains (которая сворачивает,
    // N7): до сих пор wbContains(«легкие» в «лёгкие»)=true, а счётчик — 0.
    // Единственный потребитель — wbCountStem (точный слой); его дедупликация
    // «word !== nLow» корректна только при свёрнутом exact-пассе.
    const hay = foldYo(haystack);
    const ndl = foldYo(needle);
    let count = 0;
    let from = 0;
    while (count < maxCount) {
        const idx = hay.indexOf(ndl, from);
        if (idx === -1) break;
        if (idx > 0 && isLetterChar(hay[idx - 1])) {
            from = idx + 1;
            continue;
        }
        const after = idx + ndl.length;
        if (after < hay.length && isLetterChar(hay[after])) {
            from = idx + 1;
            continue;
        }
        count++;
        from = idx + ndl.length;
    }
    return count;
}

/**
 * Есть ли слово в haystack, НАЧИНАЮЩЕЕСЯ с prefix (граница проверяется
 * слева; хвост любой). Пример: «мастоцитом» находит «мастоцитома»,
 * «мастоцитоме», «мастоцитомы».
 *
 * ⚠ СЕЙЧАС не используется: wbContainsStem встраивает собственную проверку,
 * потребители не импортируют — кандидат на удаление.
 */
export function wbContainsPrefix(haystack: string, prefix: string): boolean {
    if (!prefix || !haystack) return false;
    const low = foldYo(haystack.toLowerCase()); // [N7 FIX]
    const pre = foldYo(prefix.toLowerCase());   // [N7 FIX]
    let from = 0;
    while (true) {
        const idx = low.indexOf(pre, from);
        if (idx === -1) return false;
        if (idx > 0 && isLetterChar(low[idx - 1])) {
            from = idx + 1;
            continue;
        }
        return true;
    }
}

/**
 * Стем-осведомлённый word-boundary матч: сначала точное вхождение (wbContains),
 * затем — для слов ≥6 символов — лёгкая морфология.
 *
 * Русский (кириллица ≥6): основа = needle без последних 2 символов; основа
 * должна начинать слово, а хвост-суффикс быть ≤3 букв и НЕ прилагательным
 * окончанием («опухоль» не должен матчить «опухолевый» — другой концепт).
 * Английский (латиница ≥6): снятие конечного -s (не -ss) покрывает
 * множественное число в обе стороны ("reticulocytes" ↔ "reticulocyte");
 * допустимые суффиксы после основы: '', 's', 'es', 'ed', 'ing', 'er',
 * 'ers' — но НЕ 'ly'/'ness'/'ment'/'tion' (это уже другие слова).
 *
 * КОРОТКИЕ русские слова (4–5 симв.) стемятся ТОЛЬКО точным вхождением:
 * порог ≥6 — осознанный компромисс (короткие основы «ко»/«кос» дают шум
 * «корова»/«косилка»). Не снижать без пересмотра false positive rate на
 * реальном контенте; точечные исключения — явной таблицей, не общим
 * механизмом.
 *
 * Примеры: ('Мастоцитома собак', 'мастоцитоме') → true (основа
 * «мастоцитом»); (…, 'мастоцитома') → true (точное); ('Strongylides',
 * 'мастоцитоме') → false.
 *
 * [ВОЛНА 21b / R3 — F6] МНОГОСЛОВНАЯ игла (≥2 слов после сплита): пословный
 * фразовый стем текст-сайда — смежные окна стем-равных слов с согласованием
 * порядка (wbContainsStemPhrase). «костный мозг» → «ПАТОЛОГИЯ КОСТНОГО
 * МОЗГА» ✓ (прежде whole-phrase slice(-2) давал основу «костный мо» — слепота
 * F6); двунаправленно — игла-род. ↔ текст-им. тоже матчится; над-набор
 * прежней фразовой ветки (её contiguous-stem — частный случай окна), поэтому
 * после провала фразовой ветки код ниже для фраз недостижим по смыслу и
 * завершается сразу. Одиночные иглы — байт-в-байт прежняя семантика.
 */
export function wbContainsStem(haystack: string, needle: string): boolean {
    if (!needle || !haystack) return false;
    // 1. Точное вхождение (word-boundary)
    if (wbContains(haystack, needle)) return true;
    // 1b. [ВОЛНА 21b / R3 — F6] Фразовая игла (≥2 слов): пословный стем
    //     смежными окнами. Для не-фраз (<2 слов) возвращает false —
    //     продолжаем одиночным путём ниже (байт-в-байт прежнее поведение).
    if (wbContainsStemPhrase(haystack, needle)) return true;
    if (splitPhraseWords(needle).length >= 2) return false;
    // 2. [N3 FIX / ВОЛНА 4] Stem-матч для русских слов ≥6: основа иглы —
    //    срез ИЗВЕСТНОЙ флексии (cutRuInflection, не слепой -2), хвост слова
    //    текста после основы — ТОЛЬКО известная флексия (Set-лукап), не
    //    «любые ≤3 символа». Прогон V2: слепой -2 давал 10/10 ложных
    //    срабатываний (нефрит→нефроз/нефрон, артрит→артроз, лимфома→лимфоцит)
    //    и (зеркально) ложный пропуск «нефритом» (хвост «итом» 4>3). Теперь:
    //    нефроз не содержит основу «нефрит» → честное no; «нефритом» =
    //    нефрит+«ом», «ом» ∈ таблица → MATCH. Прилагательные — структурная
    //    защита: «опухоль»→«опухолевый» — хвост «евый» ∉ флексии → no.
    //    [N7 FIX] foldYo обоих операндов (основа и хвост — свёрнутые).
    if (needle.length >= 6 && /[а-яё]/i.test(needle)) {
        const nLow = foldYo(needle.toLowerCase());            // [N7]
        const stem = cutRuInflection(nLow);                   // [N3] ≥4 всегда
        if (stem.length >= 4) {
            const low = foldYo(haystack.toLowerCase());       // [N7]
            let from = 0;
            while (true) {
                const idx = low.indexOf(stem, from);
                if (idx === -1) break;
                // Граница слова перед основой.
                if (idx > 0 && isLetterChar(low[idx - 1])) {
                    from = idx + 1;
                    continue;
                }
                // Полное слово после основы.
                let wordEnd = idx + stem.length;
                while (wordEnd < low.length && isLetterChar(low[wordEnd])) wordEnd++;
                const suffix = low.slice(idx + stem.length, wordEnd);

                // Хвост — ТОЛЬКО известная флексия ('' ∈ set — точное слово;
                // «ие»/«ий» после -ние-основ — существительные, прошли общим
                // путём: 'ие'/'ий' ∈ RU_LIGHT_ENDINGS).
                if (RU_INFLECTIONS_SET.has(suffix)) {
                    return true;  // инфлексия того же слова — допустимо
                }
                from = idx + 1;
            }
            return false;
        }
    }
    // 3. Английские слова ≥6 символов: единственное/множественное число в обе
    //    стороны ("reticulocytes" ↔ "reticulocyte"). Суффиксы после основы —
    //    только формы ТОГО ЖЕ слова (перечень в docblock выше).
    if (needle.length >= 6 && /[a-z]/i.test(needle) && !/[а-яё]/i.test(needle)) {
        const low = haystack.toLowerCase();
        const needleLow = needle.toLowerCase();

        // 3a. needle во множественном → пробуем основу без конечного -s.
        let stem: string | null = null;
        // [FIX M5.7 / OVERHAUL] -es-ветка больше не перезаписывается -s-веткой
        // (прежде присваивание здесь же затиралось ниже — ⚠-комментарий это
        // признавал). Снимаем -es только когда основа кончается на s/x/z/ch/sh
        // (морфология англ. множественного: box→boxes, watch→watches,
        // esophagus→esophaguses); регулярные +s-множественные (diseases→
        // disease) остаются на -s-ветке ниже — срез -es давал бы мусор
        // «diseas».
        if (needleLow.endsWith('es') && needleLow.length > 8) {
            const tryEs = needleLow.slice(0, -2);
            if (/[sxz]$|ch$|sh$/.test(tryEs)) {
                stem = tryEs;
            }
        }
        if (stem === null && needleLow.endsWith('s') && !needleLow.endsWith('ss')) {
            stem = needleLow.slice(0, -1);  // reticulocytes → reticulocyte
        }

        if (stem && stem.length >= 5) {
            // Ищем основу как целое слово в тексте.
            let from = 0;
            while (true) {
                const idx = low.indexOf(stem, from);
                if (idx === -1) break;
                // Граница слова перед основой.
                if (idx > 0 && isLetterChar(low[idx - 1])) {
                    from = idx + 1;
                    continue;
                }
                // Полное слово после основы.
                let wordEnd = idx + stem.length;
                while (wordEnd < low.length && isLetterChar(low[wordEnd])) wordEnd++;
                const suffix = low.slice(idx + stem.length, wordEnd);

                // Суффикс — форма того же слова (перечень в docblock выше).
                if (suffix.length === 0 ||
                    suffix === 's' || suffix === 'es' ||
                    suffix === 'ed' || suffix === 'ing' ||
                    suffix === 'er' || suffix === 'ers') {
                    return true;
                }
                from = idx + 1;
            }
        }

        // 3b. needle в единственном → ищем в тексте форму с -s/-es.
        if (!stem) {
            // не кончается на -s → единственное число: проверяем needle+'s'/'es'
            const pluralS = needleLow + 's';
            if (wbContains(low, pluralS)) return true;
            const pluralEs = needleLow + 'es';
            if (wbContains(low, pluralEs)) return true;
        }
    }
    return false;
}

/**
 * Суффикс — прилагательное окончание? Тогда стем-матч отвергается:
 * производное прилагательное — другой концепт, не форма того же слова.
 * ВНИМАНИЕ: вызывается только для суффиксов ≤3 букв; длинные префиксы во
 * втором регэкспе ('видн', 'ельн', 'альн', 'ическ'…) при этом недостижимы.
 */
function isAdjectiveEnding(suffix: string): boolean {
    // Короткие прилагательные окончания — точный признак.
    if (/^(ый|ий|ой|ое|ая|яя|ые|ие|ого|его|ому|ему|ыми|ими|ов|ев|ин|н)$/.test(suffix)) return true;
    // Длинные производные суффиксы — недостижимы при суффиксе ≤3 букв (балласт).
    if (/^(видн|ельн|альн|ическ|очн|арн|ирн|ист|ическ)/.test(suffix)) return true;
    return false;
}

// [FIX P2 / -ние 2026-09-25] Needle «-ние/-ния/-нию/-ний» — отглагольное
// существительное (лечение, воспаление, давление…). Его текстовые формы
// «основа + ие/ий» — падежная инфлексия ТОГО ЖЕ слова (род. запроса
// «воспаления» → им. текст «воспаление»; «лечение» → «лечений»), а НЕ
// прилагательное согласование: adjective-отсечение для них не применяется
// в wbContainsStem / wbCountStem.
const NOMINAL_NIE_RE = /н(ие|ия|ию|ий)$/;

/**
 * «Рыхлый» стем-матчер для rescue: спасение additional-only глав, чьи токены
 * не покрыты словарём концептов.
 *
 * Почему не wbContainsStem: его защита от прилагательных режет согласование
 * ПАДЕЖЕЙ — «маргинальной» (род.) не матчит «маргинальная» (им.), а для
 * rescue пользовательская фраза ОБЯЗАНА находить главу «Маргинальная зона…».
 * Для концепт-скоринга та же защита нужна (дрейф «опухоль»→«опухолевый») —
 * поэтому матчера ДВА.
 *
 * Русский needle ≥6: основы с усечением -2 И -1; суффикс в тексте ≤3 букв,
 * прилагательные окончания ДОПУСТИМЫ (падеж одного слова, не дрейф концепта).
 * Короткий (4–5): усечение -1, суффикс ≤1 буквы («зоны»→«зона», но не
 * «коты»→«котёл»). Латиница — только точное вхождение.
 *
 * НЕ использовать для концепт-скоринга — только rescue редких непокрытых
 * токенов (ложные срабатывания пренебрежимы: слово редкое).
 */
export function wbContainsStemLoose(haystack: string, needle: string): boolean {
    if (!needle || !haystack) return false;
    // 1. Точное вхождение (word-boundary)
    if (wbContains(haystack, needle)) return true;
    if (!/[а-яё]/i.test(needle)) {
        // Латинские — только exact (та же политика, что у wbContainsStem).
        return false;
    }
    const low = haystack.toLowerCase();
    if (needle.length >= 6) {
        // 2. Два усечения needle: -2 (падежные окончания) и -1 (class change).
        const stems = [needle.slice(0, -2), needle.slice(0, -1)];
        for (const stem of stems) {
            if (stem.length < 4) continue;
            let from = 0;
            while (true) {
                const idx = low.indexOf(stem, from);
                if (idx === -1) break;
                if (idx > 0 && isLetterChar(low[idx - 1])) { from = idx + 1; continue; }
                let wordEnd = idx + stem.length;
                while (wordEnd < low.length && isLetterChar(low[wordEnd])) wordEnd++;
                const suffix = low.slice(idx + stem.length, wordEnd);
                // suffix 0–3 — любое окончание (включая adjective: «ая»/«ой» —
                // это согласование падежей ОДНОГО слова, а не дрейф концепта).
                if (suffix.length <= 3) return true;
                from = idx + 1;
            }
        }
        return false;
    }
    // 3. Короткие русские needle (4–5 символов): узкий путь — усечение -1 и
    // суффикс в haystack ≤1 буквы. Покрывает односложные склонения
    // «зоны»→«зона/зоне/зону», «коты»→«кот/кота/коту»; НЕ пускает
    // «коты»→«котёл» (суффикс «ёл» = 2). Риск редких коллизий («зоны»→
    // «зонт») приемлем: последствие — лишь спасение главы со штрафом ×0.3.
    if (needle.length >= 4) {
        const stem = needle.slice(0, -1);
        if (stem.length >= 3) {
            let from = 0;
            while (true) {
                const idx = low.indexOf(stem, from);
                if (idx === -1) break;
                if (idx > 0 && isLetterChar(low[idx - 1])) { from = idx + 1; continue; }
                let wordEnd = idx + stem.length;
                while (wordEnd < low.length && isLetterChar(low[wordEnd])) wordEnd++;
                const suffix = low.slice(idx + stem.length, wordEnd);
                if (suffix.length <= 1) return true;
                from = idx + 1;
            }
        }
    }
    return false;
}

/**
 * Число вхождений: точные + стем-совпадения поверх (без двойного счёта).
 *
 * Асимметрия с wbContainsStem (осознанная): матчер принимает суффикс по
 * одному условию RU_INFLECTIONS_SET (защита от прилагательных у него
 * СТРУКТУРНАЯ — «евый» ∉ флексии), счётчик ДОПОЛНИТЕЛЬНО отвергает
 * прилагательные окончания (isAdjectiveEnding) — кроме двух исключений:
 *   - «ие»/«ий» для -ние-семейства (FIX P2 — падеж существительного);
 *   - «ов»/«ев» [Ф1а] — родительный падеж мн.ч. существительного
 *     («кроликов», «лейкоцитов», «ретикулоцитов»): матчер их УЖЕ видит
 *     (слепой зоны кандидатогенерации нет), а счётчик занижал TF —
 *     эмуляция Q5: p1062 TF=11 при 23 реальных формах «кролик*».
 *
 * [ВОЛНА 21b / R3] Многословная игла: счёт смежных фразовых окон
 * (wbCountStemPhrase) — каждое точное контигуальное вхождение фразы — окно,
 * над-набор прежнего «exact + whole-phrase-stem» без двойного счёта
 * (счётчик ЗАМЕЩАЕТ exactCount). Одиночные иглы — байт-в-байт прежняя
 * семантика.
 */
export function wbCountStem(haystack: string, needle: string, maxCount: number = 25): number {
    if (!needle || !haystack) return 0;
    // [ВОЛНА 21b / R3] Фразовая игла — счёт окон; не-фраза (<2 слов) → 0
    // (вызывающий продолжит одиночным путём ниже).
    if (splitPhraseWords(needle).length >= 2) {
        return wbCountStemPhrase(haystack, needle, maxCount);
    }
    let count = 0;
    // 1. Точные вхождения
    const exactCount = wbCountOccurrences(haystack, needle, maxCount);
    count += exactCount;
    if (count >= maxCount) return count;
    // 2. Стем-совпадения (дополнительно к точным).
    // [FIX P2-3 / OVERHAUL] Зеркало wbContainsStem (N3/N7), а не слепой -2:
    // основа иглы — cutRuInflection (срез ИЗВЕСТНОЙ флексии), хвост слова
    // текста после основы — ТОЛЬКО известная флексия (RU_INFLECTIONS_SET),
    // foldYo ОБОИХ операндов. Прежний слепой срез считал «терапевт» формой
    // «терапии» (шум), пропускал «нефритом» (хвост «итом» длиннее 3) и
    // «поражение лёгких» при игле «легких» (нет свёртки «ё») — все четыре
    // кейса реверифицированы прогоном (см. probes/suite.mjs P2-3a..d).
    if (needle.length >= 6 && /[а-яё]/i.test(needle)) {
        const nLow = foldYo(needle.toLowerCase());
        const stem = cutRuInflection(nLow);
        if (stem.length >= 4) {
            const low = foldYo(haystack.toLowerCase());
            let from = 0;
            while (count < maxCount) {
                const idx = low.indexOf(stem, from);
                if (idx === -1) break;
                if (idx > 0 && isLetterChar(low[idx - 1])) {
                    from = idx + 1;
                    continue;
                }
                // Извлекаем полное слово и проверяем, что это не exact match
                let wordEnd = idx + stem.length;
                while (wordEnd < low.length && isLetterChar(low[wordEnd])) wordEnd++;
                const word = low.slice(idx, wordEnd);
                // Хвост — ТОЛЬКО известная флексия (структурная защита от
                // прилагательных — общая с wbContainsStem: «опухолевый» не
                // считается вхождением «опухоли», «евый» ∉ set).
                // [FIX P2 / -ние] «ие»/«ий» для needle «-ние»-семейства —
                // падеж существительного, не прилагательное (NOMINAL_NIE_RE).
                // [Ф1а] «ов»/«ев» — род. падеж мн.ч. существительного
                // (кролик→кроликов, лейкоцит→лейкоцитов): не отвергается
                // adjective-чеком — иначе TF занижался вдвое против
                // реальной частотности (см. docblock функции).
                const suffix = low.slice(idx + stem.length, wordEnd);
                if (word !== nLow && RU_INFLECTIONS_SET.has(suffix)
                    && (!isAdjectiveEnding(suffix)
                        || suffix === 'ов' || suffix === 'ев'
                        || (NOMINAL_NIE_RE.test(nLow) && (suffix === 'ие' || suffix === 'ий')))) {
                    count++;
                }
                from = idx + stem.length;
            }
        }
    }
    return count;
}

// ==================================================================================
// ЕДИНОЕ ЯДРО ПЛОСКОГО СКОРИНГА СТРАНИЦ
// ==================================================================================

/** Размер «заголовочной зоны» страницы (первые N символов): вхождение термина
 *  здесь считается заголовочным и получает бонус (см. scorePageForTerms). */
export const PAGE_HEADING_AREA_CHARS = 500;

/**
 * Единое ядро плоского скоринга страницы по терминам — «+1 за тело, +2 за
 * заголовок». Единственная реализация, которой делят ОБА маршрута поиска
 * внутри главы: findBestPagesForTerms (deep-модуль) и локальный fallback
 * searchWithinChapter (BM25-ветка остаётся в LibraryInChapterSearch).
 *
 * За каждый терм ≥3 символов:
 *   +1 — вхождение в текст страницы (word-boundary стем, wbContainsStem);
 *   +2 — дополнительно, если терм есть в первых PAGE_HEADING_AREA_CHARS
 *        символах (точный substring) — и ТОЛЬКО при найденном body-вхождении
 *        (итоговый вес заголовочного мэтча = 3×).
 *
 * Термины lowercase-ятся внутри; текст ожидается уже lowercase (контракт
 * вызывателей: textLow).
 *
 * НЮАНС: substring-бонус в заголовочной зоне намеренно БЕЗ word-boundary
 * («дозировка» в «дозировке» — тоже substring).
 *
 * @param textLow Текст страницы в lowercase.
 * @param terms   Термины (любой регистр; <3 симв. пропускаются).
 * @returns Скор страницы (0 = ни один терм не найден).
 */
export function scorePageForTerms(textLow: string, terms: readonly string[]): number {
    if (!textLow || !terms || terms.length === 0) return 0;
    let score = 0;
    const headingArea = textLow.slice(0, PAGE_HEADING_AREA_CHARS);
    for (const term of terms) {
        const tl = term.toLowerCase();
        if (tl.length < 3) continue;
        if (wbContainsStem(textLow, tl)) {
            score += 1;
            // [FIX P2-13 / OVERHAUL] foldYo-паритет заголовочного бонуса:
            // тело (+1) матчится стем-матчером (со свёрткой «ё»), бонус (+2)
            // был сырым includes — страница «жёлчный пузырь» при терме
            // «желчный» недобирала 2 балла (проверено прогоном P2-13).
            // Word-boundary по-прежнему НЕ проверяется — намеренно
            // («дозировка» в «дозировке» — тоже substring, см. докблок выше).
            if (foldYo(headingArea).includes(foldYo(tl))) {
                score += 2; // заголовочное вхождение: суммарный вес 3×
            }
        }
    }
    return score;
}

// ==================================================================================
// ГЛАГОЛЬНЫЕ ПРЕФИКСЫ (для findSubjectWord: отделить команду от темы)
// ==================================================================================

export const VERB_PREFIXES: readonly string[] = [
    'лечи', 'диагностир', 'опиши', 'опиш', 'дай', 'дайте',
    'расскажи', 'покажи', 'сделай', 'сделайте', 'проведи', 'проведите',
    'характеристи', 'сравни', 'сравните', 'найди', 'поищи',
    'объясни', 'объяснить', 'укажи', 'перечисли', 'назови',
    // «продолж» — иначе «продолжи» улетает в поиск как тема запроса.
    'продолж', 'продолжи',
    // [FIX P3-17 / OVERHAUL] Императивы множественного (-те): граница слова
    // после префикса требовала НЕ-букву — «расскажите» = «расскажи»+«те»
    // проваливала проверку и падала в T1/T3/topics-pass как контент-токен,
    // замусоривая uncovered-токены (прогон P3-17: найдите/покажите/
    // объясните/поищите — НЕ глаголы). Явные формы вместо послоговой
    // эвристики: -те продуктивно только у императивов, ложных срабатываний
    // на существительных нет («зайте»-класс не существует).
    'расскажите', 'покажите', 'найдите', 'поищите', 'объясните',
    'перечислите', 'назовите', 'укажите', 'продолжайте', 'опишите',
    'диагностируйте', 'характеризуйте', 'лечите',
    'describe', 'explain', 'show', 'find', 'compare', 'list',
    'summarize', 'outline', 'name',
];

// [FIX -ость / regression «кишечная непроходимость» 2026-09-25] Короткие
// мягкознаковые СУЩЕСТВИТЕЛЬНЫЕ, оканчивающиеся на «ть»/«ти», — инфинитивный
// regex в isVerbWord ловил их как глаголы. «кость»/«пасти» — анатомия
// (ротовая полость), «смерть» — частый заголовочный термин.
export const NOUN_SOFT_SIGN_EXACT: ReadonlySet<string> = new Set([
    'кость', 'кости',
    'смерть', 'смерти', 'смертей',
    'пасть', 'пасти',
    'суть', 'тяжесть', 'шесть', 'честь', 'месть',
    'печать', 'кровать', 'новость', 'новости',
]);

/**
 * Глагол ли слово: NFC + lowercase; инфинитивные окончания (-ть/-ться/-ти)
 * ловятся до префиксов (после префикса «диагностир-» идёт буква, и простой
 * startsWith не сработал бы); префикс должен совпадать до границы слова —
 * следующий символ не буква (иначе 'listen' матчится как 'list').
 *
 * [FIX -ость] Номинальный суффикс -ость («непроходимость», «недостаточность»,
 * «токсичность», «чувствительность», «продолжительность»…) оканчивается на
 * «ть» и ловился инфинитивным тестом как глагол — ВЕСЬ продуктивный класс
 * существительных выбрасывался из токенов ДО словарного lookup (gather
 * терял голову фразы: «кишечная непроходимость» → концепт только
 * «кишечная»). Исключение стоит ДО инфинитивного теста: инфинитивы на
 * -ость не заканчиваются, регрессии на настоящих глаголах нет.
 */
export function isVerbWord(w: string): boolean {
    if (!w) return false;
    const wl = w.normalize('NFC').toLowerCase();
    // [FIX -ость] Номинальный суффикс — существительное, не глагол.
    if (/ость$/.test(wl)) return false;
    // [FIX -ость] Мягкознаковые существительные из whitelist (см. константу
    // выше) — «кость», «смерть», «пасть», «тяжесть».
    if (NOUN_SOFT_SIGN_EXACT.has(wl)) return false;
    // Инфинитивы: «лечить», «диагностировать», «сравнить».
    if (/(ть|ться|ти)$/.test(wl)) return true;
    for (const p of VERB_PREFIXES) {
        if (wl === p) return true;
        if (wl.startsWith(p)) {
            // Граница слова после префикса (см. docblock).
            if (wl.length === p.length || !/[a-zа-яё]/i.test(wl[p.length])) {
                return true;
            }
        }
    }
    return false;
}


// ==================================================================================
// МИНИМАЛЬНАЯ ДЛИНА ТЕРМИНА — единая константа для всех слоёв
// ==================================================================================

/**
 * Единая минимальная длина поискового термина (3). Если пороги слоёв
 * расходятся, короткие термины («пцр», «ифа», «алт», «pss») индексируются,
 * но не искомятся — термин рвётся между слоями.
 */
export const MIN_TERM_LEN = 3;

// ==================================================================================
// ТОКЕНИЗАЦИЯ
// ==================================================================================

/**
 * [N8 FIX / ВОЛНА 7, часть 3] Общая чистка extra-терма (tokenize extra-путь
 * и validateRescueTerms — F9-а): NFC + foldYo + срез маркеров списков и
 * нумерации. Одиночные дефисы сохраняются («a-fib», «сердечно-сосудистый»).
 */
export function cleanExtraTerm(raw: unknown): string {
    return foldYo(String(raw ?? '')
        .normalize('NFC')
        .replace(/^[\s\-–—•*·>]+/, '')
        .replace(/^\d+[.)]\s*/, '')
        .trim()
        .toLowerCase());
}

/**
 * Токены текста: NFC → lowercase → всё вне алфавита (латиница + кириллица +
 * цифры + дефис) в пробел; отбрасываются короче minLength, стоп-слова и
 * «чистые» числа из 1–3 цифр. extra — дополнительные термины (lowercase,
 * ≥minLength, без стоп-фильтра). Результат дедуплицирован.
 * [N7] foldYo обеих веток; [N8.3] `-{2,}` → разделитель, extra — через
 * cleanExtraTerm (NFC + маркеры).
 */
export function tokenize(text: string, minLength = 3, extra?: string[]): string[] {
    if (!text && (!extra || extra.length === 0)) return [];
    const tokens: string[] = [];

    if (text) {
        // [N7 FIX / ВОЛНА 4] foldYo: токены сворачиваются — «лёгкие» и «легкие»
        // один токен (раньше — два разных, индекс тела наследовал проблему).
        // [N8 FIX / ВОЛНА 7, часть 3] `-{2,}` → разделитель ДО основного replace:
        // дефис в разрешённом классе пропускал токен «---» (3 симв.) через
        // все фильтры — не стоп-слово, не 1-3-цифренное. Одиночный дефис
        // СОХРАНЯЕТСЯ («a-fib», «сердечно-сосудистый»).
        const cleaned = foldYo(text.normalize('NFC').toLowerCase())
            .replace(/-{2,}/g, ' ')
            .replace(/[^A-Za-z\u0400-\u04FF0-9\-\s]/g, ' ');
        for (const t of cleaned.split(/\s+/)) {
            if (!t) continue;
            if (t.length < minLength) continue;
            if (isStop(t)) continue;
            if (/^\d{1,3}$/.test(t)) continue;
            tokens.push(t);
        }
    }

    if (extra && extra.length > 0) {
        for (const e of extra) {
            // [N8 FIX / ВОЛНА 7, часть 3] extra-путь: NFC + срез маркеров
            // списков (общая логика с F9-а: «- нефрит»/«1. нефрит» из
            // LLM-ответа больше не проходят как есть; раньше — только
            // toLowerCase().trim()).
            const el = cleanExtraTerm(e);
            if (el.length >= minLength) tokens.push(el);
        }
    }

    return [...new Set(tokens)];
}

// ==================================================================================
// ХЭШИРОВАНИЕ
// ==================================================================================

/** Быстрый 53-битный хэш (cyrb53). */
export function cyrb53(str: string, seed = 0): number {
    let h1 = 0xdeadbeef ^ seed, h2 = 0x41c6ce57 ^ seed;
    // Итерация по code points (не суррогатным половинам): символы вне BMP
    // (emoji) иначе схлопываются в одинаковые хэши.
    for (const cp of str) {
        const ch = cp.codePointAt(0)!;
        h1 = Math.imul(h1 ^ ch, 2654435761);
        h2 = Math.imul(h2 ^ ch, 1597334677);
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909);
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909);
    return 4294967296 * (2097151 & h2) + (h1 >>> 0);
}

// ==================================================================================
// FRONTMATTER-ХЕЛПЕРЫ
// ==================================================================================

/**
 * Алиасы из frontmatter: поля aliases/alias, массив или строка. Используется
 * в PropertyBasedKnowledgeGraph.ts и NoteSemanticManager.ts.
 */
export function extractAliases(frontmatter: any): string[] {
    const aliases: string[] = [];
    const push = (val: any) => {
        if (Array.isArray(val)) {
            val.forEach(v => aliases.push(String(v).trim()));
        } else if (val != null && String(val).trim()) {
            aliases.push(String(val).trim());
        }
    };
    push(frontmatter?.aliases);
    push(frontmatter?.alias);
    return aliases.filter(a => a.length > 0);
}

// ==================================================================================
// VIEW TYPE GUARDS
// ==================================================================================

/** Это view Excalidraw? (проверка по getViewType) */
export function isExcalidrawView(view: unknown): boolean {
    return typeof (view as any)?.getViewType === 'function'
        && (view as any).getViewType() === 'excalidraw';
}

// ==================================================================================
// PDF-ВИКИЛИНКИ
// ==================================================================================
//
// Единые regex + helper для линков вида:
//   [[file.pdf#page=32&offset=311,479,0|p.718]]  — книги: страница в #page=
//   [[file.pdf|p.7]] / [[file.pdf|p.1-2]]        — статьи: страница (или
//                                                   диапазон) в алиасе
//   [[file.pdf]]                                  — без страницы (считается 1-я)

const RE_PDF_WITH_PAGE = /\[\[([^\]|#]+?\.pdf)[^\]]*?#page=(\d+)[^\]]*?\]\]/i;
const RE_PDF_WITHOUT_PAGE = /\[\[([^\]|#]+?\.pdf)(?:[^\]]*?)\]\]/i;
// Странично-алиасная форма: [[file.pdf|p.123]] или [[file.pdf|p.123-124]] (статьи).
const RE_PDF_WITH_ALIAS_PAGE = /\[\[([^\]|#]+?\.pdf)\|p\.?\s*(\d+)(?:\s*[-–—]\s*\d+)?\s*\]\]/i;

/**
 * Чистка заголовка перед скорингом: снимает markdown-маркеры (###), ведущие
 * номера глав («1.6.2», «278 -»), отдельные числа (но НЕ аббревиатуры вида
 * T4/MCT/fPLI — между буквой и цифрой нет границы слова), разметку выделений
 * (звёздочки и подчёркивания), HTML-entity; схлопывает пробелы.
 *
 * ВАЖНО: вики-линки [[…]] НЕ удаляются — слова из имени PDF («Dogs and
 * Cats») участвуют в матчинге запроса, их удаление ломает поиск.
 *
 * Вызывается ПЕРЕД скоринговыми функциями (checkConceptsCoverage, wbCountStem,
 * …); для извлечения линков/цитат/отображения используется исходный заголовок.
 *
 * Пример: "### 278 - Pancreatitis in Cats [[pdf-X.pdf#page=13|p.13]]"
 *         → "Pancreatitis in Cats [[pdf-X.pdf#page=13|p.13]]".
 */
export function cleanHeadingForScoring(heading: string): string {
    if (!heading) return '';

    let cleaned = heading;

    // 1. Markdown-маркеры заголовка — только в начале строки.
    cleaned = cleaned.replace(/^#{1,6}\s+/, '');

    // 2. Ведущие номера глав (цифры/точки/дефисы/пробелы); «T4»/«MCT» не задеты.
    cleaned = cleaned.replace(/^[\d.\-–—\s]+/, '');

    // 3. Отдельные числа — только чисто числовые токены: «278» уходит,
    //    «T4»/«MCT» нет (нет \b внутри слова).
    // [FIX P2-4 / OVERHAUL] \b в JS определён по [A-Za-z0-9_]: кириллическая
    // буква — «не-словесный» символ → между «В» и «12» граница ЕСТЬ →
    // «В12-дефицитная анемия» превращалась в «В -дефицитная анемия», «Т4 и
    // ТТГ» — в «Т и ТТГ» (латинское T4 выживало — асимметрия ровно по
    // алфавиту). Юникод-классы (\p{L}\p{N}, флаг u) лечат: цифробуквенные
    // термины сохраняются, чистые числа удаляются как раньше.
    cleaned = cleaned.replace(/(^|[^\p{L}\p{N}])(\d+)(?=[^\p{L}\p{N}]|$)/gu, '$1 ');

    // 4. Разметка жирного/курсива.
    cleaned = cleaned.replace(/\*{1,2}|_{1,2}/g, '');

    // 5. HTML-entity.
    cleaned = cleaned.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');

    // 6. Пробелы схлопнуть.
    cleaned = cleaned.replace(/\s+/g, ' ').trim();

    return cleaned;
}


export interface PdfWikilinkMatch {
    /** linktext (имя файла или путь) без #page= и без |alias */
    linktext: string;
    /** Номер страницы (1 если не указан) */
    page: number;
    /** Полный raw wikilink (для подстановки в rawCite) */
    raw: string;
}

/**
 * Убрать из заголовка PDF-вики-линки: имя файла — атрибут КНИГИ, не секции.
 * Без этого слова из имени («Feline», «Diagnosis») дают фантомные совпадения
 * концептов у КАЖДОЙ секции книги — системный буст по названию, а не по
 * содержанию.
 *
 * Убираются только PDF-линки ([[….pdf…]] любой формы); контентные линки
 * ([[Алопеция|Alopecia]]) сохраняются — их display-текст часть заголовка.
 * Применяется в headingOnlyCoverage (precision-множители diversity/
 * concentration); coverage/evidence видят ПОЛНЫЙ заголовок (recall не тронут).
 */
export function stripPdfWikilinks(text: string): string {
    if (!text) return '';
    // Регэксп: `.pdf` + ЛЮБОЙ хвост до ]] (без вложенных скобок) — покрывает
    // [[B.pdf]], [[B.pdf#page=N]], [[B.pdf|p.N]], [[B.pdf#page=N|p.N]].
    return text.replace(/\[\[[^\][]*\.pdf[^\][]*\]\]/gi, ' ');
}


/**
 * [W1 / A1 — OVERHAUL v3] Pure-матчер: соответствует ли translations-файл
 * (transPath + pdfPath из frontmatter его кеш-записи) pdf-имени из викилинка
 * заголовка кандидата ([[pdf-Book.pdf#page=N]] → «pdf-Book.pdf»)?
 *
 * Два канала (оба case-insensitive, по basename):
 *   1) точное совпадение basename pdfPath ≡ basename linktext;
 *   2) конвенция нейминга переводческого плагина: translations-файл
 *      называется «<pdf-имя>.translations.md» или «<имя-без-.pdf>.translations.md».
 *
 * Pure (без I/O) — тестируется гейт-скриптом W1.
 */
export function transPathMatchesPdfName(
    transPath: string,
    pdfPath: string | null | undefined,
    pdfLinktext: string,
): boolean {
    if (!transPath || !pdfLinktext) return false;
    const wanted = pdfLinktext.toLowerCase().replace(/^.*\//, '').trim();
    if (!wanted) return false;
    const wantedNoExt = wanted.replace(/\.pdf$/, '');

    const base = String(pdfPath ?? '').toLowerCase().replace(/^.*\//, '');
    if (base && base === wanted) return true;

    const transLower = transPath.toLowerCase();
    return transLower.endsWith(wanted + '.translations.md')
        || (wantedNoExt.length > 0 && transLower.endsWith(wantedNoExt + '.translations.md'));
}


/**
 * Извлечь первый PDF wikilink из текста.
 *
 * @param text  Любой текст (heading line, raw heading, следующие строки)
 * @returns     Match или null если wikilink не найден
 *
 * @example
 * extractPdfWikilink("[[pdf-Book.pdf#page=32&offset=311,479,0|p.718]]")
 * // → { linktext: "pdf-Book.pdf", page: 32, raw: "[[pdf-Book.pdf#page=32&offset=311,479,0|p.718]]" }
 *
 * extractPdfWikilink("[[pdf-Article.pdf|p.1-2]]")
 * // → { linktext: "pdf-Article.pdf", page: 1, raw: "[[pdf-Article.pdf|p.1-2]]" }
 *
 * extractPdfWikilink("[[pdf-Article.pdf|Article Title]]")
 * // → { linktext: "pdf-Article.pdf", page: 1, raw: "[[pdf-Article.pdf|Article Title]]" }
 *
 * extractPdfWikilink("## Heading without link")
 * // → null
 */
export function extractPdfWikilink(text: string): PdfWikilinkMatch | null {
    if (!text) return null;
    // 1. Явный #page=N (книги)
    const m1 = text.match(RE_PDF_WITH_PAGE);
    if (m1) {
        return {
            linktext: m1[1].trim(),
            page: parseInt(m1[2], 10),
            raw: m1[0],
        };
    }
    // 2. Странично-алиасная форма: |p.N или |p.N-M (статьи)
    const m1b = text.match(RE_PDF_WITH_ALIAS_PAGE);
    if (m1b) {
        return {
            linktext: m1b[1].trim(),
            page: parseInt(m1b[2], 10),
            raw: m1b[0],
        };
    }
    // 3. Без page — берём страницу 1
    const m2 = text.match(RE_PDF_WITHOUT_PAGE);
    if (m2) {
        return {
            linktext: m2[1].trim(),
            page: 1,
            raw: m2[0],
        };
    }
    return null;
}

// ==================================================================================
// КОНЦЕПТ-ХЕЛПЕРЫ (для BodySearch)
// ==================================================================================

/**
 * Концепт — группа семантически эквивалентных терминов (ru + en алиасы).
 * Используется в BodySearch и LibraryRetriever.
 */
export interface Concept {
    terms: string[];
}

/**
 * Какие концепты найдены в тексте (матчинг терминов через wbContainsStem —
 * русские склонения и английские суффиксы).
 *
 * @returns matchedConcepts — число найденных; perConcept — по каждому.
 */
export function checkConceptsCoverage(
    text: string,
    concepts: Concept[],
): { matchedConcepts: number; perConcept: boolean[] } {
    if (!text || !concepts || concepts.length === 0) {
        return { matchedConcepts: 0, perConcept: [] };
    }
    const low = text.toLowerCase();
    const perConcept = concepts.map(c =>
        c.terms.some(t => wbContainsStem(low, t.toLowerCase()))
    );
    return {
        matchedConcepts: perConcept.filter(Boolean).length,
        perConcept,
    };
}

// ==================================================================================
// ПЕРЕСЕЧЕНИЕ ФРАЗ ПО ПОСТРАНИЧНОМУ ИНДЕКСУ
// ==================================================================================
//
// termPages-индекс (BodySearchCache) хранит ТОЛЬКО одиночные токены, поэтому
// многословный алиас («аспирационная пневмония») напрямую не ищется. Фраза
// считается присутствующей на странице ⇔ КАЖДОЕ её слово (≥3 симв.)
// проиндексировано и содержит эту страницу в диапазоне (strict AND); слова
// <3 симв. — шум, пропускаются; если валидных слов не осталось — [].

/**
 * Пересечение постраничных списков слов фразы по single-token termPages.
 *
 * @param termPages   Индекс файла: Map<token_lower, page_numbers[]>.
 * @param words       Слова фразы (split по пробелам; слова < 3 символов
 *                    пропускаются — они не индексируются).
 * @param rangeStart  Начало диапазона страниц (включительно).
 * @param rangeEnd    Конец диапазона страниц (включительно).
 * @returns           Отсортированный по возрастанию список страниц, где ВСЕ
 *                    слова фразы присутствуют; [] если хотя бы одно слово
 *                    не проиндексировано/не в диапазоне. Pure function.
 */
export function phraseIntersectPages(
    termPages: Map<string, number[]>,
    words: string[],
    rangeStart: number,
    rangeEnd: number,
    stemFallback?: boolean,
): number[] {
    // Только индексируемые слова (короткие termPages не хранит).
    // [FIX P1-8 / OVERHAUL] foldYo-паритет лукапов: ключи termPages свёрнуты
    // на стороне индексации (tokenize), а слова фразы приходили как есть —
    // «поражение лёгких» не находила ключ «легких». Свёртка сохраняет длину
    // строки, порядок и все индексы — безопасна для дальнейшей логики.
    const validWords = words
        .map(w => foldYo(String(w ?? '').toLowerCase()))
        .filter(w => !!w && w.length >= 3);
    if (validWords.length === 0) return [];

    // Strict AND: собираем списки страниц каждого слова; пустой список любого
    // слова → фразы на странице нет.
    const perWordPages: number[][] = [];
    for (const word of validWords) {
        // [Ф2a / v6] Стем-фолбэк лукапа слова: страницы с косвенными формами
        // («молочной железы» под словом «молочная») — union точного ключа и
        // стем-ключа (см. termPagesGet). Опционально: по умолчанию (все
        // легаси-вызовы) — прежний точный лукап, поведение байт-в-байт.
        const pages = stemFallback === true
            ? termPagesGet(termPages, word)
            : termPages.get(word);
        if (!pages || pages.length === 0) return [];
        const inRange = pages.filter(p => p >= rangeStart && p <= rangeEnd);
        if (inRange.length === 0) return [];
        perWordPages.push(inRange);
    }

    // Пересечение (начиная с самых коротких списков — сравнения дешевле).
    perWordPages.sort((a, b) => a.length - b.length);
    let result: number[] = perWordPages[0].slice();
    for (let i = 1; i < perWordPages.length; i++) {
        result = result.filter(p => perWordPages[i].indexOf(p) !== -1);
    }

    // По возрастанию, без дублей.
    return Array.from(new Set(result)).sort((a, b) => a - b);
}

/**
 * [Ф2a / v6] Лукап терма в termPages-индексе: точный ключ ∪ стем-ключ.
 *
 * v6-индексация кладёт рядом с точным токеном стем-ключ cutRuInflection
 * (основа ≥4, только если основа — основа словарного терма), UNION-ом
 * объединяя списки страниц (спека §2). Этот лукап — зеркальная сторона:
 * страницы со словоформами («кроликов» под термом «кролик») видны и при
 * точном запросе канонической формы, и при запросе самой формы.
 *
 * Порядок результата: по возрастанию, без дублей (обе стороны отсортированы
 * по возрастанию — merge за O(n+m)).
 *
 * @param termPages  Индекс файла: Map<token_lower, page_numbers[]>.
 * @param termLower  Терм: уже lowercase + foldYo (как в searchInFiles).
 * @returns          Список страниц или undefined (нет ни точного, ни стем-
 *                   ключа). Массив ВОЗВРАЩАЕТСЯ ПО ССЫЛКЕ из индекса при
 *                   точном одиночном попадании — вызывающий НЕ мутирует.
 */
export function termPagesGet(
    termPages: Map<string, number[]>,
    termLower: string,
): number[] | undefined {
    const direct = termPages.get(termLower);
    // Стем-фолбэк: только однословный терм с основой ≥4, отличной от слова
    // (равенство — тот же ключ, точный лукап уже всё покрыл). Основы <4
    // («кож» от «кожа») v6 не индексирует — граница П1, ручной словарь.
    if (termLower.length >= 5) {
        const stem = cutRuInflection(termLower);
        if (stem !== termLower && stem.length >= 4) {
            const stemPages = termPages.get(stem);
            if (stemPages && stemPages.length > 0) {
                // Стем-ветка ВСЕГДА возвращает копию (контракт: точный одиночный
                // хит — ссылка, стем/union — свежий массив; мутация результата
                // стем-ветки не должна задевать список индекса).
                if (!direct || direct.length === 0) return stemPages.slice();
                // Union двух отсортированных списков без дублей.
                const out: number[] = [];
                let i = 0, j = 0;
                while (i < direct.length && j < stemPages.length) {
                    const a = direct[i], b = stemPages[j];
                    if (a === b) { out.push(a); i++; j++; }
                    else if (a < b) { out.push(a); i++; }
                    else { out.push(b); j++; }
                }
                while (i < direct.length) { out.push(direct[i++]); }
                while (j < stemPages.length) { out.push(stemPages[j++]); }
                return out;
            }
        }
    }
    return direct;
}

// ==================================================================================
// [W2 / B1 — OVERHAUL v3] MAP-RESCUE: тиры спасения по строкам карты главы.
//
// Промежуточный слой между heading (точный, слепой к содержимому) и body
// (полный, тяжёлый, top-N-ограниченный): строки-«как будто заголовки»
// (topics) из eager-индекса BodySearchCache v5. Потребители: дроп №3
// (LibraryCandidateCollector — rescue additional-only кандидатов) и
// species-каскад (mapText). Pure functions — гейт-скрипт W2.
// ==================================================================================

/** Строка карты с постраничной привязкой (topic/keyword строка страницы). */
export interface MapRescueLine {
    page: number;
    text: string;
    /** [Ф2a / Р1-2] Пословные stemRuLight-основы текста строки — из индекса
     *  pillStems (v6, дедуп по строке). Опционально: v5-запись/вне кеша —
     *  undefined, evaluateMapRescue работает легаси-семантикой wbContainsStem. */
    stems?: readonly string[];
}

/**
 * Пакет запроса для map-rescue: производное от концептов + непокрытых
 * токенов. Считается ОДИН раз на вызов coverage-фильтра.
 *
 * Инварианты против осколков (кейс «карцинома молочной железы»):
 *   - mainStems — СЫРЫЕ слова (≥5 симв.) main-семьи (terms + synonyms +
 *     source), включая слова ФРАЗОВЫХ алиасов («карцинома» из «карцинома
 *     молочной железы» — поглощённый синонимом R4 head-слово, единственный
 *     способ увидеть строку «Солидная карцинома»). СЫРЫЕ, не застемленные:
 *     wbContainsStem стемит иглу сам (контракт «стем один раз» — двойной
 *     стем «карцином»→«карцино» ломал матч);
 *   - ИЗ mainStems ИСКЛЮЧЕНЫ слова, чей стем совпадает со стемом слов фраз
 *     ДОПОЛНИТЕЛЬНЫХ концептов (anatomy «молочная железа» → стемы
 *     «молоч»/«желез» — без исключения T1/T3 откроют железа-коллизии).
 */
export interface MapRescueQueryPack {
    /** Сырые однословные термы main-семьи ≥5 симв (осколки исключены). */
    mainStems: string[];
    /** Multi-word фразы (пословные массивы, сырые слова) main + anatomy (T2). */
    phrases: string[][];
    /** Непокрытые токены запроса ≥5 симв (готовые иглы для wbContainsStemLoose). */
    uncovered: string[];
    /** Сырые видовые термы запроса ≥3 симв («собаки», «dogs»). */
    speciesStems: string[];
}

/** Вердикт map-rescue для кандидата. */
export interface MapRescueVerdict {
    /** 0 = не спасён; 1/2/3 — тир (сила убывает). */
    tier: 0 | 1 | 2 | 3;
    /** Множитель softFilterPenalty после спасения (1 = не спасён). */
    floor: number;
    /** Строки, давшие тир (page-точечные — для page-focus). */
    matchedLines: MapRescueLine[];
    /** Разные фразы, совпавшие в строках (для T2b-буста W5). */
    matchedPhraseCount: number;
    /** Вид запроса подтверждён строкой тира («…у собак»). */
    speciesConfirmed: boolean;
}

/** Тиры спасения (floor — множитель штрафа: T1 мягче, T3 как сегодня). */
export const MAP_RESCUE_FLOORS: Readonly<Record<1 | 2 | 3, number>> = {
    1: 0.7,  // uncovered + main-stem в ОДНОЙ строке — без доп. штрафа
    2: 0.5,  // полная фраза main/anatomy в строке
    3: 0.3,  // глава-конъюнкция (в разных строках) — как сегодняшний rescue
};

/** Минимальный структурный тип концепта для пакета (TextUtils без импортов). */
interface MapRescueConceptLike {
    class?: string;
    isMain?: boolean;
    terms?: string[];
    synonyms?: string[];
    source?: string;
}

/**
 * Собрать пакет запроса для map-rescue из концептов и непокрытых токенов.
 *
 * Правила (см. инварианты MapRescueQueryPack):
 *   - shard-стемы: слова ≥5 симв. фраз НЕ-main концептов (anatomy/species/…);
 *   - mainStems: слова ≥5 симв. main-семьи (terms+synonyms+source) МИНУС
 *     shard-стемы — «карцинома» остаётся (слова фраз самого main), «железы»
 *     уходит (слово anatomy-концепта);
 *   - phrases: multi-word термы main (все) + anatomy (полные фразы);
 *   - speciesStems: слова ≥3 видов. концептов.
 */
export function buildMapRescueQueryPack(
    concepts: MapRescueConceptLike[],
    uncoveredTokens: string[],
): MapRescueQueryPack {
    const empty: MapRescueQueryPack = { mainStems: [], phrases: [], uncovered: [], speciesStems: [] };
    if (!Array.isArray(concepts) || concepts.length === 0) return empty;

    const isMain = (c: MapRescueConceptLike) => c.isMain === true;
    const mainConcepts = concepts.filter(isMain);

    // 1. Shard-стемы: слова фраз ДОПОЛНИТЕЛЬНЫХ концептов (осколки).
    const shardStems = new Set<string>();
    for (const c of concepts) {
        if (isMain(c)) continue;
        for (const t of c.terms ?? []) {
            for (const w of String(t).split(/\s+/)) {
                if (w.length >= 5) shardStems.add(stemRuLight(w));
            }
        }
    }

    // 2. mainStems (сырые слова, осколки исключены по стемам) + фразы main.
    const mainStems = new Set<string>();
    const phrases: string[][] = [];
    for (const c of mainConcepts) {
        const allTerms = [...(c.terms ?? []), ...(c.synonyms ?? [])];
        if (c.source) allTerms.push(c.source);
        for (const t of allTerms) {
            const words = String(t).toLowerCase().split(/\s+/).filter(w => w.length >= 3);
            if (words.length === 0) continue;
            if (words.length >= 2) {
                phrases.push(words);
                for (const w of words) {
                    if (w.length >= 5 && !shardStems.has(stemRuLight(w))) {
                        mainStems.add(w);
                    }
                }
            } else if (words[0].length >= 5 && !shardStems.has(stemRuLight(words[0]))) {
                mainStems.add(words[0]);
            }
        }
    }

    // 3. Фразы anatomy (полные — T2-канал «молочной железы» в строке).
    for (const c of concepts) {
        if (isMain(c) || c.class !== 'anatomy') continue;
        for (const t of c.terms ?? []) {
            const words = String(t).toLowerCase().split(/\s+/).filter(w => w.length >= 3);
            if (words.length >= 2) phrases.push(words);
        }
    }

    // 4. Видовые термы (сырые слова — стемит wbContainsStem).
    const speciesStems = new Set<string>();
    for (const c of concepts) {
        if (c.class !== 'species') continue;
        for (const t of c.terms ?? []) {
            for (const w of String(t).toLowerCase().split(/\s+/)) {
                if (w.length >= 3) speciesStems.add(w);
            }
        }
    }

    return {
        mainStems: [...mainStems],
        phrases,
        uncovered: (uncoveredTokens ?? []).filter(t => !!t && t.length >= 5),
        speciesStems: [...speciesStems],
    };
}

/**
 * Оценить тир спасения кандидата по строкам его карты (окно главы).
 *
 * Тиры (floor — множитель softFilterPenalty, ЖЕ резче — хуже):
 *   T1 ×0.7 — uncovered-токен И main-stem в ОДНОЙ строке
 *             («Солидная карцинома»: солидная + карцином);
 *   T2 ×0.5 — ВСЕ слова фразы main/anatomy в строке
 *             («Стадирование образований молочной железы у собак»);
 *   T3 ×0.3 — main-stem и uncovered в РАЗНЫХ строках одной главы.
 *
 * Запреты (гейты против шума): structural-alone, species-alone, одиночный
 * main-stem без конъюнкции с uncovered/фразой — НЕ спасуют (каждый тир
 * требует либо полной фразы, либо конъюнкции с uncovered).
 * speciesConfirmed: вид запроса в строке, давшей T1/T2 (не отдельный тир).
 */
export function evaluateMapRescue(
    lines: MapRescueLine[],
    pack: MapRescueQueryPack,
): MapRescueVerdict {
    const no: MapRescueVerdict = { tier: 0, floor: 1, matchedLines: [], matchedPhraseCount: 0, speciesConfirmed: false };
    if (!Array.isArray(lines) || lines.length === 0) return no;
    if (!pack || (pack.mainStems.length === 0 && pack.phrases.length === 0)) return no;
    if (pack.uncovered.length === 0 && pack.phrases.length === 0) return no;

    // [W2-фикс] Иглы mainStems/speciesStems — СЫРЫЕ слова: wbContainsStem
    // стемит иглу сам (контракт «стем один раз» — двойной стем ломал матч
    // «карцином» → «карцино»). uncovered — через wbContainsStemLoose
    // (согласование прилагательных: «солидная» ↔ «Солидные»).
    const mainNeedles = pack.mainStems.map(s => s.toLowerCase());
    const speciesNeedles = pack.speciesStems.map(s => s.toLowerCase());
    const uncoveredNeedles = pack.uncovered.map(u => u.toLowerCase());

    const t1Lines: MapRescueLine[] = [];
    const t2Lines: MapRescueLine[] = [];
    let hasUncovered = false;
    let hasMainStem = false;
    let speciesConfirmed = false;
    const matchedPhraseIdx = new Set<number>();

    for (const ln of lines) {
        const text = String(ln?.text ?? '').toLowerCase();
        if (!text) continue;

        // [Ф2a / Р1-2] main-иглы и слова фраз — mapStemContains: легаси-
        //  семантика wbContainsStem (ветвь 1) + стем-ветвь по готовым основам
        //  строки из pillStems (ветвь 2, только v6). Без основ — байт-в-байт
        //  прежний матчинг. uncovered — wbContainsStemLoose как прежде
        //  (слова запроса, не карты); species — wbContainsStem (короткие
        //  видовые иглы <4 вне ветви 2 — П1).
        const lineStems = ln.stems;
        const lineUncovered = uncoveredNeedles.some(u => wbContainsStemLoose(text, u));
        const lineMain = mainNeedles.some(s => mapStemContains(text, s, lineStems));
        if (lineUncovered) hasUncovered = true;
        if (lineMain) hasMainStem = true;

        let lineT1 = false;
        if (lineUncovered && lineMain) {
            t1Lines.push(ln);
            lineT1 = true;
        }

        let lineT2 = false;
        for (let pi = 0; pi < pack.phrases.length; pi++) {
            const words = pack.phrases[pi];
            if (words.every(w => mapStemContains(text, w.toLowerCase(), lineStems))) {
                t2Lines.push(ln);
                matchedPhraseIdx.add(pi);
                lineT2 = true;
                break;  // одна фраза на строку достаточно
            }
        }

        // speciesConfirmed — вид запроса в строке, давшей тир (синергия).
        if ((lineT1 || lineT2)
            && speciesNeedles.some(s => wbContainsStem(text, s))) {
            speciesConfirmed = true;
        }
    }

    if (t1Lines.length > 0) {
        return { tier: 1, floor: MAP_RESCUE_FLOORS[1], matchedLines: t1Lines, matchedPhraseCount: matchedPhraseIdx.size, speciesConfirmed };
    }
    if (t2Lines.length > 0) {
        return { tier: 2, floor: MAP_RESCUE_FLOORS[2], matchedLines: t2Lines, matchedPhraseCount: matchedPhraseIdx.size, speciesConfirmed };
    }
    if (hasMainStem && hasUncovered) {
        return { tier: 3, floor: MAP_RESCUE_FLOORS[3], matchedLines: [], matchedPhraseCount: 0, speciesConfirmed: false };
    }
    return no;
}

// ==================================================================================
// [W2 — OVERHAUL v3] «Как будто заголовки» (topics): каноническая эвристика.
//
// Единственный источник для ЛЮБОГО потребителя: ленивая карта курсора
// (LibraryChapterMapIndex.extractPageKeywords) и eager-индекс BodySearchCache
// v5 (topicPages) — идентичные строки в пилюлях и в map-rescue.
//
// Признаки строки-«призрака» форматирования исходного PDF (подзаголовок,
// элемент классификации, подпись к рисунку, шапка таблицы — overlay не
// различает классы, шрифтовых атрибутов нет): короткая, начинается с
// заглавной, без знаков препинания в конце, не число. Кап 3/страницу —
// антишум пилюль (позиционный, first-3-wins — осознанное ограничение,
// зафиксированное решением владельца D1: текущее качество устраивает).
// ==================================================================================

/**
 * Извлечь «как будто заголовки» из сырого текста страницы.
 *
 * @param pageText  Сырой overlay-текст страницы (RU).
 * @returns         До 3 строк-кандидатов (в порядке следования).
 */
export function extractPseudoHeadingTopics(pageText: string): string[] {
    if (!pageText) return [];
    const topics: string[] = [];
    for (const line of pageText.split('\n')) {
        const trimmed = line.trim();
        if (trimmed.length < 4 || trimmed.length > 60) continue;
        if (/[,.;:!?]$/.test(trimmed)) continue;
        if (trimmed.split(/\s+/).length > 8) continue;
        if (!/^[А-ЯЁA-Z]/.test(trimmed)) continue;
        if (/^\d+$/.test(trimmed)) continue;
        topics.push(trimmed);
    }
    return topics.slice(0, 3);
}

// ==================================================================================
// [W3 / B2 — OVERHAUL v3] Topics-pass: ключи и построчный матчинг.
//
// Recall-слой ДО parents|chapter explosion: строка карты главы (topicPages)
// как доказательство секционности. Ключи по убыванию специфичности:
//   0 — полная multi-word фраза main-концепта в ОДНОЙ строке;
//   1 — конъюнкция uncovered + main-стем в ОДНОЙ строке (T1-семантика);
//   2 — однословный main-терм ≥5 (за антишумом — корпус-фреквенсия на скане);
//   3 — словарный терм не-main концепта ≥5 (subsubject/anatomy/procedure —
//       канал «катагена»; species/generic исключены).
// Несловарный uncovered-токен ОДИН кандидата не создаёт (только в конъюнкции
// с main — ключ 1). Pure functions — гейт-скрипт W3.
// ==================================================================================

/** Ключи topics-pass (производное от концептов + непокрытых токенов). */
export interface TopicsPassKeys {
    /** Ключ 0: пословные массивы multi-word фраз main-концептов. */
    mainPhrases: string[][];
    /** Ключ 2: однословные main-термы ≥5 симв. */
    mainTerms: string[];
    /** Ключ 1: непокрытые токены запроса ≥5 симв. */
    uncovered: string[];
    /** Ключ 3: однословные словарные термы не-main концептов ≥5 симв. */
    dictTerms: string[];
}

/** Тип ключа, сматчившего строку (-1 = строка не матчится). */
export type TopicsPassKeyType = 0 | 1 | 2 | 3 | -1;

/** Минимальный структурный тип концепта (TextUtils без импортов). */
interface TopicsPassConceptLike {
    class?: string;
    isMain?: boolean;
    terms?: string[];
    synonyms?: string[];
    source?: string;
}

/**
 * Собрать ключи topics-pass. main-семья = terms + synonyms + source; не-main
 * словарные = terms (species/generic исключены). Все ключи — нижний регистр.
 */
export function buildTopicsPassKeys(
    concepts: TopicsPassConceptLike[],
    uncoveredTokens: string[],
): TopicsPassKeys {
    const keys: TopicsPassKeys = { mainPhrases: [], mainTerms: [], uncovered: [], dictTerms: [] };
    if (!Array.isArray(concepts)) return keys;

    const isMain = (c: TopicsPassConceptLike) => c.isMain === true;
    for (const c of concepts) {
        const allTerms = [...(c.terms ?? []), ...(c.synonyms ?? []), c.source ?? '']
            .filter(t => !!t && t.length > 0);
        if (isMain(c)) {
            for (const t of allTerms) {
                const words = String(t).toLowerCase().split(/\s+/).filter(w => w.length >= 3);
                if (words.length >= 2) keys.mainPhrases.push(words);
                // [Ф1b] порог однословного main-ключа ≥5 → ≥4: синхронно с
                // MAP_STEM_MIN_NEEDLE (mapStemContains) — до v6-ребилда К1
                // матчит 4-симв. ключи легаси-семантикой (точные + стем ≥6),
                // после — и по стем-основам пилюль (pillStems).
                else if (words.length === 1 && words[0].length >= 4) keys.mainTerms.push(words[0]);
            }
        } else if (c.class !== 'species' && c.class !== 'generic') {
            for (const t of c.terms ?? []) {
                const w = String(t).toLowerCase().trim();
                // [Ф1b] ≥5 → ≥4 — синхронно с mainTerms (см. комментарий выше).
                if (w.length >= 4 && !w.includes(' ')) keys.dictTerms.push(w);
            }
        }
    }
    keys.uncovered = [...new Set((uncoveredTokens ?? [])
        .filter(t => !!t && t.length >= 5).map(t => t.toLowerCase()))];
    keys.mainTerms = [...new Set(keys.mainTerms)];
    keys.dictTerms = [...new Set(keys.dictTerms)];
    return keys;
}

/**
 * Сматчить строку карты (lowercase) по ключам topics-pass.
 * Возвращает тип сильнейшего ключа (меньше = специфичнее) или -1.
 *
 * [Ф2a / Р1-2] Третий параметр — стем-основы строки из индекса pillStems
 * (v6): mainTerms/dictTerms матчатся mapStemContains (легаси-ветвь 1 +
 * минимальные словоформы ветвью 2 — «кролики» ↔ «Гематология морских
 * свинок»). Без основ (v5-запись) — байт-в-байт прежний матчинг. Фразы
 * (ключ 0) и uncovered (ключ 1) — как прежде: пословный стем фраз ≥6
 * (wbContainsStem), луз-матч непокрытых.
 */
export function matchTopicLineForPass(
    lineLower: string,
    keys: TopicsPassKeys,
    stems?: ReadonlySet<string> | readonly string[],
): TopicsPassKeyType {
    if (!lineLower || !keys) return -1;
    // 0: полная main-фраза.
    for (const words of keys.mainPhrases) {
        if (words.every(w => wbContainsStem(lineLower, w))) return 0;
    }
    const lineMain = keys.mainTerms.some(t => mapStemContains(lineLower, t, stems));
    // 1: конъюнкция uncovered + main.
    if (lineMain
        && keys.uncovered.some(u => wbContainsStemLoose(lineLower, u))) {
        return 1;
    }
    // 2: одиночный main-терм.
    if (lineMain) return 2;
    // 3: словарный терм не-main концепта.
    for (const dt of keys.dictTerms) {
        if (mapStemContains(lineLower, dt, stems)) return 3;
    }
    return -1;
}

// ==================================================================================
// [П2 / Р1-2 / Ф1b] МИНИМАЛЬНЫЕ СЛОВОФОРМЫ ДЛЯ КАНАЛОВ КАРТЫ
// ==================================================================================

/** Минимальная длина ОДНОСЛОВНОЙ иглы для стем-ветки карты: ≥4 симв.
 *  Короткие термины («зуд», «нос», «уха») — ручные алиасы (решение П1:
 *  порог ≥6 в wbContainsStem/wbCountStem не трогаем). */
export const MAP_STEM_MIN_NEEDLE = 4;

/**
 * Пословные лёгкие основы текста — Set для O(1)-лукапов mapStemContains.
 * Стем-токены считаются ОДИН раз на строку/страницу: вызывающий кеширует
 * результат (К3 — на страницу при построении карты; К1/К2 — из индекса
 * pillStems v6, BodySearchCache.buildFileIndex).
 *
 * Дисциплина «стем один раз»: stemRuLight не идемпотентен
 * («мастоцитома»→«мастоцитом», повтор→«мастоцит») — применяется ровно
 * один раз к каждому слову.
 */
export function buildStemSet(text: string): ReadonlySet<string> {
    const set = new Set<string>();
    for (const w of splitPhraseWords(text)) set.add(stemRuLight(w));
    return set;
}

/**
 * Матчер каналов карты (К1 topics-pass / К2 map-rescue / К3 keywords) с
 * минимальными словоформами [П2]: множественное число и падежи — срезом
 * одного окончания (stemRuLight, основа ≥3), без полного Snowball.
 *
 * Ветвь 1 — легаси-семантика wbContainsStem (точные + стем ≥6 + фразовые
 * окна + EN -s/-es): строгое подмножество результата, работает всегда.
 * Ветвь 2 — минимальный стем: ТОЛЬКО однословная игла (≥4 симв., основа
 * ≥3 — «кожа»→«кож» входит, «зуд»/«нос» — нет) и ТОЛЬКО по ГОТОВОМУ
 * набору основ строки (параметр stems).
 *
 * [Р1-2] В ПОИСКОВОМ пути (К1/К2) стемы берутся из индекса pillStems (v6);
 * параметр не передан — ветвь 2 молчит, поведение = легаси. Пересчёт
 * основ на лету в поиске запрещён решением Р1-2 (миллионы вызовов на
 * корпусный скан). К3 (extractPageKeywords) передаёт buildStemSet(pageText):
 * построение карты — индексационный путь, одна страница ~400 слов.
 *
 * Фразовые иглы (≥2 слов) ветвью 2 не обрабатываются — только ветвью 1
 * (пословный стем фраз — wbContainsStemPhrase для слов ≥6).
 *
 * Слияния однокоренных (задокументированный риск, recall>precision):
 * «рана»≈«рано» — канал карты только кандидатогенерация со floor-штрафом,
 * финальный приговор — body-confirm в S5.
 */
export function mapStemContains(
    lineLower: string,
    needle: string,
    stems?: ReadonlySet<string> | readonly string[],
): boolean {
    // 1. Легаси-семантика — всегда (строгое подмножество результата).
    if (wbContainsStem(lineLower, needle)) return true;
    // 2. Минимальный стем: однословная игла + готовый набор основ.
    if (!stems) return false;
    if (splitPhraseWords(needle).length !== 1) return false;
    if (needle.length < MAP_STEM_MIN_NEEDLE) return false;
    const nStem = stemRuLight(needle);
    if (nStem.length < RU_LIGHT_MIN_STEM) return false;
    if (stems instanceof Set) return stems.has(nStem);
    // readonly string[] (pillStems-запись v6); не-массив/не-Set — безопасный false.
    return Array.isArray(stems) && stems.includes(nStem);
}

/**
 * [W3/B2] Антишум-лимит корпус-фреквенсии по ФАЙЛАМ для однословных ключей
 * (2/3): словарный терм, живущий как строка карты в >N файлах («прогноз»,
 * «лечение»), слишком общ для создания кандидата. Многословные фразы (0/1)
 * exempt — полная фраза самодостаточно специфична.
 *
 * Единый источник константы (прежде — локальная в LibraryExtendedPass):
 * гейт-скрипты импортируют её отсюда вместе с topicsPassKeyAllowed.
 */
export const TOPICS_PASS_MAX_FILES = 12;

/**
 * [FIX v3.2 / RARE-SUBJECT] Антишум-лимит ХИТОВ для ключа 3 (словарный терм
 * не-main концепта). Дыра v3.1: лимит по файлам пропускал КОНЦЕНТРИРОВАННЫЙ
 * шум — формуляр = ОДИН файл с сотнями «Дозировка»-строк (fileCount=1 ≤ 12 →
 * проходил насквозь), «терапия» в 10 файлах по 5 строк — тоже. Семантика
 * key-3-win была инвертирована: порога достигали ТОЛЬКО частые subsubject
 * (=шум), редкие (катаген, 1-3 хита) — сливались. Лимит по ХИТАМ чинит
 * инверсию: >16 map-строк на терм = структурный подзаголовок («Дозировка»/
 * «Терапия»/«Побочные эффекты» у каждого препарата/главы), а не тема запроса.
 * Ключ 2 (main-терм) НЕ трогается: main самодостаточно специфичен, его
 * фреквенсию ограничивает файловый лимит.
 */
export const TOPICS_PASS_MAX_HITS_PER_KEY = 16;

/** [Ф2a / Р2-1] dfCorpus-префильтр однословных ключей topics-pass (2/3):
 *  доля СТРАНИЦ корпуса с точным/стем-ключом выше порога → ключ слишком
 *  част («собака» ≈ 0.59 — не main-ключ вообще; «дозировка» — структурный
 *  подзаголовок формулярей). Лукап dfCorpus вместо скана строк карты —
 *  самый дорогой скрытый проход корпуса убирается в частом случае (после
 *  префильтра ключей нет → ранний выход ДО скана; остались фразы/конъюнкции
 *  — скан идёт, но по суженному набору ключей). Порог намеренно мягче
 *  файлового TOPICS_PASS_MAX_FILES (12 файлов ≈ 3-5% страниц): dfCorpus
 *  меряет ВСЕ страницы (не только map-строки) — жёсткий порог резал бы
 *  легитимные main-ключи частых предметов. Fail-open: нет dfCorpus /
 *  ключ вне индекса → ключ остаётся (гейт только сужает, не расширяет). */
export const TOPICS_PASS_DF_MAX_RATIO = 0.25;

/**
 * [Ф2a / Р2-1] Эффективный корпусный df терма: точный ключ + стем-ключ
 * (формы живут в v6 под основой: df['собака'] — только точные вхождения,
 * df['собак'] — словоформы). stem === term (без-срезный словарный терм
 * «кролик») — одно слагаемое, двойного счёта нет; страница с точной И
 * косвенной формой может учитываться дважды — для антишум-порога запас
 * в сторону среза частых, что и требуется. Pure-хелпер над снимком dfCorpus.
 */
export function dfCorpusEffective(
    df: ReadonlyMap<string, number> | null | undefined,
    term: string,
): number {
    if (!df || !term) return 0;
    let sum = df.get(term) ?? 0;
    if (term.length >= 5) {
        const stem = cutRuInflection(term);
        if (stem !== term && stem.length >= 4) {
            sum += df.get(stem) ?? 0;
        }
    }
    return sum;
}

/**
 * [Ф2a / Р2-1] Доля страниц корпуса для ключа topics-pass по dfCorpus.
 * 0 при отсутствии данных (fail-open — см. TOPICS_PASS_DF_MAX_RATIO).
 * Лукап эффективный (точный + стем-ключ) — см. dfCorpusEffective.
 */
export function topicsPassDfRatio(
    key: string,
    dfCorpus: ReadonlyMap<string, number> | null | undefined,
    corpusPages: number,
): number {
    if (!dfCorpus || corpusPages <= 0 || !key) return 0;
    return dfCorpusEffective(dfCorpus, key) / corpusPages;
}

/** Корпус-фреквенсия одного ключа topics-pass (собирается на скане). */
export interface TopicsPassKeyFrequency {
    /** Файлы (translation), где ключ встретился как строка карты. */
    files: Set<string>;
    /** Всего map-строк, сматчивших ключ (до всех капов). */
    hits: number;
}

/**
 * [W3/B2 + FIX v3.2 / RARE-SUBJECT] Антишум-решение для одного хита
 * topics-pass: пропускать ли хит ключа `keyType` с накопленной частотой
 * `freq` (undefined = ключ не отслеживался — трактуется как нулевая
 * частота, безопасно пропустить).
 *
 *   ключ 0/1 — exempt (фраза/конъюнкция самодостаточно специфичны);
 *   ключ 2   — файловый лимит TOPICS_PASS_MAX_FILES (без изменений);
 *   ключ 3   — файловый И хитовый лимиты (концентрированный шум
 *              «Дозировка»-класса режется даже в одном файле).
 */
export function topicsPassKeyAllowed(
    keyType: TopicsPassKeyType,
    freq: TopicsPassKeyFrequency | undefined,
): boolean {
    if (keyType === 0 || keyType === 1) return true;
    if (keyType === 2) return (freq?.files.size ?? 0) <= TOPICS_PASS_MAX_FILES;
    if (keyType === 3) {
        return (freq?.files.size ?? 0) <= TOPICS_PASS_MAX_FILES
            && (freq?.hits ?? 0) <= TOPICS_PASS_MAX_HITS_PER_KEY;
    }
    return false;
}

/**
 * Минимальный структурный тип кандидата topics-pass для main-гейта.
 * filePath/heading — реальные поля кандидата полки (совместимость
 * weak-type проверки с Candidate из LibraryRetrieverTypes), поле
 * topicsPassKeyType ставит executeTopicsPass.
 */
export interface TopicsPassCandidateLike {
    filePath?: unknown;
    heading?: unknown;
    topicsPassKeyType?: number;
}

/**
 * [FIX v3.2 / RARE-SUBJECT] Main-coverage гейт победы topics-pass.
 *
 * Тема жалобы владельца: «ронколейкин дозировка» — надёжный main-субъект
 * («ронколейкин», tier4-morpho DRUG) + частый subsubject («дозировка»);
 * topics-pass набирал порог ТОЛЬКО key-3-хитами («Дозировка»-секции
 * формуляра у чужих препаратов) и «выигрывал» цепочку — explosion/domain/
 * body не запускались, полка = главы по подзаголовку вместо глубокого
 * поиска по субъекту. Правило победы: subsubject-главы могут закрыть
 * запрос ТОЛЬКО когда main-субъекта нет (все концепты не-main — «катаген»-
 * класс) ИЛИ среди кандидатов есть хоть один с keyType ≤ 2 (глава реально
 * покрывает main: фраза/конъюнкция/main-терм). Иначе — кандидаты уходят в
 * мердж, цепочка продолжается на глубокие уровни (explosion → domain →
 * body по надёжному main).
 *
 * `candidates` — кандидаты executeTopicsPass (несут topicsPassKeyType =
 * лучший тип ключа главы); для чужих списков без поля — консервативно
 * «не покрывает» (при наличии main).
 */
export function topicsPassCoversMain(
    concepts: TopicsPassConceptLike[],
    candidates: TopicsPassCandidateLike[] | null | undefined,
): boolean {
    const hasMain = Array.isArray(concepts) && concepts.some(c => c.isMain === true);
    if (!hasMain) return true; // main-субъекта нет — key-3 легитимен («катаген»)
    if (!Array.isArray(candidates) || candidates.length === 0) return false;
    return candidates.some(c => {
        const t = (c as TopicsPassCandidateLike).topicsPassKeyType;
        return typeof t === 'number' && t >= 0 && t <= 2;
    });
}

// ==================================================================================
// DEEP SEARCH: AND-фильтр по главным концептам + дедуп body-полки по главам.
// Оба правила — pure functions, канонический источник для кеш-движка
// (BodySearchCache), линейного движка (BodySearch), bodyBuildShelf
// (LibraryRetriever) и smoke-тестов.
// ==================================================================================

/** Минимальный структурный тип концепта для фильтра (TextUtils без импортов). */
interface ConceptFilterLike {
    isMain?: boolean;
}

/** Минимальный структурный тип body-shelf записи для дедупа. */
export interface BodyShelfEntryLike {
    outlinePath: string;
    page?: number;
    pageFrom?: number;
    score: number;
    visited?: boolean;
    currentPage?: number;
    isTopMatch?: boolean;
    /** Число совпавших страниц внутри главы (1 + свёрнутые). */
    pageHits?: number;
}

/**
 * AND-фильтр страниц по ГЛАВНЫМ концептам.
 *
 * Если главные есть — фильтр считает ТОЛЬКО их: matchedMain ≥
 * min(minConcepts, mainCount) (кэп защищает от недостижимого порога; путь
 * tryBodyFallback передаёт minConcepts = mainCount → «все главные на
 * странице»). Дополнительные концепты бустят скор, но НЕ пускают страницу:
 * иначе «алопеция + зуд + собака» проходит при mains {алопеция, зуд,
 * эозинофилы} — собака замещает отсутствующего третьего. Главных нет
 * (видовой запрос «собака кошка») — считается общее число найденных ≥
 * minConcepts.
 *
 * @param coverage    Результат checkConceptsCoverage (perConcept выровнен по concepts).
 * @param concepts    Концепты запроса (тот же порядок, что coverage.perConcept).
 * @param minConcepts Порог из SearchOptions (mainCount от tryBodyFallback).
 * @returns           true — страница проходит фильтр.
 */
export function passesBodyConceptFilter(
    coverage: { matchedConcepts: number; perConcept: boolean[] },
    concepts: ReadonlyArray<ConceptFilterLike>,
    minConcepts: number,
): boolean {
    let mainCount = 0;
    let matchedMain = 0;
    for (let i = 0; i < concepts.length; i++) {
        if (concepts[i]?.isMain === true) {
            mainCount++;
            // Defensive: короткий/отсутствующий perConcept = «не совпал».
            if (coverage.perConcept?.[i] === true) matchedMain++;
        }
    }
    if (mainCount === 0) {
        return coverage.matchedConcepts >= minConcepts;
    }
    return matchedMain >= Math.min(minConcepts, mainCount);
}

/**
 * [Спринт 1 §8 шаг 5 / §10.3 стадия 4 / P0-b] Full-AND фильтр v2: арбитр
 * допуска — ОБЯЗАТЕЛЬНОЕ МНОЖЕСТВО R_hard (все жёсткие концепты плана,
 * включая species/additional — R1: «main задаёт только точку входа»), а не
 * селектор ролей mainCount. Ветка mainCount === 0 (E5: additional-only
 * страницы «терапия+кошки» без «поджелудочной железы») закрыта: индексы
 * hardIdx обязаны присутствовать ВСЕ.
 *
 * @param coverage  Результат checkConceptsCoverage (perConcept выровнен по
 *                  concepts — ПОЛНОМУ набору R).
 * @param concepts  Полный набор концептов запроса (порядок coverage).
 * @param hardIdx   Индексы R_hard в concepts (план S0.5); пусто → soft-запрос,
 *                  фильтр пропускает (soft проверяется в скоринге, §10.5).
 * @returns         true — страница проходит full-AND v2.
 */
export function passesBodyConceptFilterV2(
    coverage: { matchedConcepts: number; perConcept: boolean[] },
    concepts: ReadonlyArray<ConceptFilterLike>,
    hardIdx: ReadonlyArray<number>,
): boolean {
    if (hardIdx.length === 0) return true;
    for (const i of hardIdx) {
        if (i < 0 || i >= concepts.length) continue; // защитная симметрия
        if (coverage.perConcept?.[i] !== true) return false;
    }
    return true;
}

/**
 * Дедуп body-полки по главам: без него полка строится 1:1 из СТРАНИЦ, и одна
 * глава занимает много слотов, вытесняя остальные из бюджета maxResults.
 *
 * Ключ главы = (outlinePath, pageFrom ?? page): записи с резолвнутым outline
 * схлопываются в одну («полка = главы»); без outline каждая страница — своя
 * «глава». Вход отсортирован по raw score desc (сортируют оба движка) →
 * первая запись главы = её ЛУЧШАЯ страница; pageHits — сколько страниц
 * свёрнуто (наблюдаемость для трейса). Позиционные флаги пересчитываются
 * после дедупа: visited/currentPage — только индекс 0; isTopMatch — первые 3.
 *
 * Мутирует входные объекты (свежие записи bodyBuildShelf), возвращает массив
 * тех же ссылок. Нормализацию 0–100 caller делает ПОСЛЕ дедупа: max raw score
 * выживает, относительные значения не меняются.
 *
 * @param shelf  Полка body-записей, отсортированная по raw score desc.
 * @returns      Дедуплицированный массив (главы в порядке лучшей страницы).
 */
export function dedupeBodyShelfByChapter<T extends BodyShelfEntryLike>(shelf: T[]): T[] {
    if (shelf.length <= 1) {
        if (shelf.length === 1 && shelf[0].pageHits === undefined) shelf[0].pageHits = 1;
        return shelf;
    }
    const byChapter = new Map<string, T>();
    const order: T[] = [];
    for (const entry of shelf) {
        const key = `${entry.outlinePath}::${entry.pageFrom ?? entry.page ?? 0}`;
        const existing = byChapter.get(key);
        if (existing === undefined) {
            entry.pageHits = 1;
            byChapter.set(key, entry);
            order.push(entry);
        } else {
            // Свёрнутая страница той же главы: лучшая (первая) остаётся.
            existing.pageHits = (existing.pageHits ?? 1) + 1;
        }
    }
    // Позиционные флаги пересчитываются по НОВЫМ индексам.
    for (let i = 0; i < order.length; i++) {
        order[i].visited = i === 0;
        order[i].currentPage = i === 0 ? order[i].page : undefined;
        order[i].isTopMatch = i < 3;
    }
    return order;
}

/**
 * Лучшая выдержка из текста: скользящее окно windowChars с максимумом разных
 * концептов; границы расширяются до переводов строк (читаемость), обрезка
 * помечается «…». Нет концептов/вхождений — просто начало текста.
 */
export function extractBestSnippet(
    text: string,
    concepts: Concept[],
    windowChars: number = 800,
): string {
    if (!text) return '';
    if (!concepts || concepts.length === 0) {
        return text.slice(0, windowChars).trim() + (text.length > windowChars ? '…' : '');
    }

    const low = foldYo(text.toLowerCase());

    // 1. Позиции вхождений терминов.
    // [FIX P3-32 / OVERHAUL] foldYo-паритет сниппетов: до сих пор сырой
    // indexOf — «поражение лёгких» при терме «легкие» не находило НИ ОДНОЙ
    // позиции → сниппет от начала текста. foldYo сохраняет длину строки →
    // индексы в свёрнутой строке совпадают с индексами оригинала.
    const positions: { pos: number; conceptIdx: number }[] = [];
    for (let ci = 0; ci < concepts.length; ci++) {
        for (const term of concepts[ci].terms) {
            const tl = foldYo(term.toLowerCase());
            if (tl.length < 3) continue;
            let idx = low.indexOf(tl);
            let count = 0;
            while (idx !== -1 && count < 25) {
                positions.push({ pos: idx, conceptIdx: ci });
                idx = low.indexOf(tl, idx + tl.length);
                count++;
            }
        }
    }

    // 2. Ничего не найдено — начало текста.
    if (positions.length === 0) {
        return text.slice(0, windowChars).trim() + (text.length > windowChars ? '…' : '');
    }

    positions.sort((a, b) => a.pos - b.pos);

    // 3. Окно с максимумом уникальных концептов.
    let best = { start: 0, end: Math.min(text.length, windowChars), conceptCount: 0 };
    for (let i = 0; i < positions.length; i++) {
        const conceptsInWindow = new Set<number>();
        for (let j = i; j < positions.length; j++) {
            if (positions[j].pos - positions[i].pos > windowChars) break;
            conceptsInWindow.add(positions[j].conceptIdx);
            if (conceptsInWindow.size > best.conceptCount) {
                best = {
                    start: positions[i].pos,
                    end: Math.min(text.length, positions[j].pos + 200),
                    conceptCount: conceptsInWindow.size,
                };
            }
        }
    }

    // 4. Границы — до переводов строк.
    let start = best.start;
    let end = best.end;
    while (start > 0 && text[start - 1] !== '\n' && start > best.start - 300) start--;
    while (end < text.length && text[end] !== '\n' && end < best.end + 300) end++;

    const snippet = text.slice(start, end).trim();
    const prefix = start > 0 ? '…' : '';
    const suffix = end < text.length ? '…' : '';
    return prefix + snippet + suffix;
}

// ============================================================================
//  [Волна 8 / SHELF-CONTEXT] Tooltip-выдержка вокруг найденного слова
// ============================================================================

/**
 * [Волна 8 / SHELF-CONTEXT] Сворачивает сырой сниппет поискового движка
 * (окно ~800 симв. вокруг лучшего кластера концептов, RU+EN, многострочный)
 * в tooltip-готовый блок: ~10 слов до + совпавшее слово + ~10 слов после
 * (запрос владельца: «10-20 слов, окружающих найденное»).
 *
 * Контракт:
 *  - вход : snippet — выдержка текста, где движок нашёл совпадение
 *           (BodyMatch.snippet / ConfirmedHit.bodySnippet / obsidian excerpt);
 *           terms   — термины запроса (scoreTokens / matchedTerms заметки);
 *           opts    — слова до/после (10/10), ≤3 помечаемых term, перенос
 *                     строк 78 симв., ≤3 строк.
 *  - выход: строки, склеенные '\n' (нативный title-tooltip многострочен);
 *           совпавшие слова помечены [скобками] — title не поддерживает
 *           разметку; обрезка помечена '…'. Пусто → '' (caller не пишет поле).
 *
 * Матчинг слова — wbContainsStem (word-boundary exact + RU-стем с защитой
 * от прилагательного дрейфа): «асфиксия» помечает «асфиксии», но не
 * «асфиксический»; латиница — только exact (политика движка).
 *
 * Pure-функция без I/O — smoke-тестируема изолированно (§A волны 8).
 */
export function buildMatchContextExcerpt(
    snippet: string,
    terms: string[],
    opts?: {
        wordsBefore?: number;
        wordsAfter?: number;
        maxMarkedTerms?: number;
        lineChars?: number;
        maxLines?: number;
    },
): string {
    const wordsBefore = Math.max(0, opts?.wordsBefore ?? 10);
    const wordsAfter = Math.max(0, opts?.wordsAfter ?? 10);
    const maxMarkedTerms = Math.max(0, opts?.maxMarkedTerms ?? 3);
    const lineChars = Math.max(24, opts?.lineChars ?? 78);
    const maxLines = Math.max(1, opts?.maxLines ?? 3);

    if (!snippet) return '';

    // 1) Markdown-чистка: tooltip — plain text.
    const cleaned = snippet
        .replace(/\[([^\]]*)\]\(([^)]*)\)/g, '$1')  // [text](url) → text
        .replace(/\[\[[^\]|]*\|([^\]]*)\]\]/g, '$1') // [[target|alias]] → alias
        .replace(/\[\[([^\]]*)\]\]/g, '$1')          // [[target]] → target
        .replace(/\*\*|__|`+/g, '')                  // bold / backticks
        .replace(/(^|\s)#+\s/g, '$1')                // маркеры заголовков
        .replace(/\s+/g, ' ')
        .trim();
    if (!cleaned) return '';

    // 2) Термины к lowercase (матчинг — по нижнему регистру, как в движке).
    const termsLow = (terms ?? [])
        .map(t => (typeof t === 'string' ? t.toLowerCase().trim() : ''))
        .filter(t => t.length >= 3);

    // 3) Слова; первое совпавшее — центр окна. Края слов (кавычки/скобки/
    //    пунктуация) в матчинге не участвуют, но сохраняются в выдаче.
    const words = cleaned.split(' ');
    const stripEdges = (w: string): string => {
        let a = 0, b = w.length;
        while (a < b && !isLetterChar(w[a])) a++;
        while (b > a && !isLetterChar(w[b - 1])) b--;
        return w.slice(a, b);
    };

    let center = -1;
    if (termsLow.length > 0) {
        for (let i = 0; i < words.length; i++) {
            const coreLow = stripEdges(words[i]).toLowerCase();
            if (coreLow && termsLow.some(t => wbContainsStem(coreLow, t))) {
                center = i;
                break;
            }
        }
    }

    // Нет совпадения — окно от начала текста (fail-open, без пометок).
    if (center < 0) center = 0;

    // Окно ДО совпадения — слова И символы: до wordsBefore слов, но не более
    // lineChars символов. Гарантия: помеченное слово попадает в 1-ю строку
    // tooltip и НЕ срезается лимитом maxLines при длинных словах (смока A7).
    let from = center;
    if (center > 0) {
        let charsBefore = 0;
        for (let i = center - 1; i >= 0 && (center - 1 - i) < wordsBefore; i--) {
            const add = words[i].length + 1;
            if (charsBefore + add > lineChars) break;
            charsBefore += add;
            from = i;
        }
    }
    const to = Math.min(words.length, center + 1 + wordsAfter);
    const clippedLeft = from > 0;
    const clippedRight = to < words.length;

    // 4) Пометка первых вхождений ≤ maxMarkedTerms различных term: скобки
    //    вокруг ЯДРА слова — пунктуация остаётся снаружи («[асфиксии],»).
    if (termsLow.length > 0) {
        const marked = new Set<string>();
        for (let i = from; i < to && marked.size < maxMarkedTerms; i++) {
            const core = stripEdges(words[i]);
            if (!core) continue;
            const coreLow = core.toLowerCase();
            const hit = termsLow.find(t => !marked.has(t) && wbContainsStem(coreLow, t));
            if (hit === undefined) continue;
            marked.add(hit);
            const coreIdx = words[i].indexOf(core);
            if (coreIdx >= 0) {
                words[i] = words[i].slice(0, coreIdx) + '[' + core + ']' +
                    words[i].slice(coreIdx + core.length);
            } else {
                words[i] = '[' + words[i] + ']';
            }
        }
    }

    const windowWords = words.slice(from, to);
    if (windowWords.length === 0) return '';
    const body = (clippedLeft ? '… ' : '') + windowWords.join(' ') +
        (clippedRight ? ' …' : '');

    // 5) Перенос строк: жадная сборка ≤ lineChars; ≤ maxLines с '…'.
    const allLines: string[] = [];
    let cur = '';
    for (const w of body.split(' ')) {
        if (!cur) { cur = w; continue; }
        if (cur.length + 1 + w.length <= lineChars) cur += ' ' + w;
        else { allLines.push(cur); cur = w; }
    }
    if (cur) allLines.push(cur);

    if (allLines.length > maxLines) {
        const lines = allLines.slice(0, maxLines);
        lines[lines.length - 1] =
            lines[lines.length - 1].replace(/\s*…\s*$/, '') + '…';
        return lines.join('\n');
    }
    return allLines.join('\n');
}

// ============================================================================
//  NFC-НОРМАЛИЗАЦИЯ ПУТЕЙ
//  macOS хранит имена файлов в NFD, Obsidian/тексты — обычно в NFC; без
//  нормализации сравнение кириллических путей (includes/===/startsWith)
//  молча проваливается.
// ============================================================================

/**
 * Нормализация пути PDF для сравнения: NFC + срез [[ ]]/кавычек + пробелы
 * перед .pdf + lowercase.
 */
export function normalizePdfPath(p: string | undefined | null): string {
    if (!p) return '';
    return (p as string)
        .normalize('NFC')
        .replace(/^['"]?\[\[/, '')
        .replace(/\]\]['"]?$/, '')
        .replace(/['"]/g, '')
        .replace(/\s+\.pdf$/i, '.pdf')
        // [TASK 16 / F6 — AUDIT L-1] Коллапс повторных пробелов: outline
        // SKIN ссылается на «DOG  AND CAT» (двойной пробел) и «DOG AND CAT»
        // как на РАЗНЫЕ файлы — без коллапса одиночное написание даёт
        // index-miss → псевдо-глава целой книги (усиливает H-2).
        .replace(/\s+/g, ' ')
        .trim()
        .toLowerCase();
}

/**
 * Нормализация linktext для сравнения глав: basename + NFC + lowercase.
 */
export function normalizeLinktext(lt: string | undefined | null): string | null {
    if (!lt) return null;
    const normalized = lt.normalize('NFC').toLowerCase().trim();
    const base = normalized.split('/').pop() ?? normalized;
    return base;
}

/**
 * [ВОЛНА 9 / DEEP-YIELD] Macrotask-yield: отдаёт управление событийному
 * циклу ДО макрозадач рендера (rAF / paint / колбэки стриминга ответа).
 *
 * Зачем: `await` на кешированных данных (metadataCache / cachedRead /
 * structuredTextCache / memo-кэши) резолвится МИКРОзадачей — событийный
 * цикл не обрабатывает рендер, пока микроочередь не иссякнет. Фоновой
 * расширенный пасс (deferredExtendedPass) поверх кешей = одна длинная
 * цепочка микрозадач → стриминг ответа не отрисовывается → UI «замерзает»
 * ровно в момент перехода поиска к генерации ответа.
 *
 * setTimeout(0) — МАКРОзадача (клэмп ~4 мс): между вызовами рендер успевает
 * отработать кадр. Для фонового прохода задержка пренебрежима; для
 * результатов — нейтральна (меняет только тайминг, не данные).
 *
 * Использование: батчи executeChapterExplosion (каждые 5 файлов), шаги
 * раунда родителей, планировщик runDeferredPassWithRounds.
 */
export function yieldToEventLoop(): Promise<void> {
    return new Promise<void>(resolve => { setTimeout(resolve, 0); });
}

// ============================================================================
// [Ф2a / Р4-2] ГЛАВНЫЙ УРОВЕНЬ КНИГИ (chapterLevel, L)
//  Эвристика выбора уровня заголовка ℓ ∈ [3..6], секции которого ведут себя
//  как «главы» корпуса. [TASK 16 / F1 — AUDIT C-1] Прежний критерий (медиана
//  завершённых секций ∈ [3, 60]) игнорировал ПОКРЫТИЕ: уровень из 12 пилюль
//  с 10 мелкими секциями и 1 гигантом проходил по медиане, хотя гигант
//  накрывал 84% книги (Atlas: L4 при покрытии 11.9% — «главы» по 557 стр.).
//  Теперь выбор двухступенчатый:
//    1. ПРЕДФИЛЬТР (прежний критерий): медиана завершённых секций ∈ [3, 60];
//    2. ОСНОВНОЙ КРИТЕРИЙ: покрытие — доля страниц книги в секциях спэна
//       [3, 60] — не менее CHAPTER_LEVEL_COVERAGE_THRESHOLD (0.6);
//       выбирается МИНИМАЛЬНЫЙ прошедший уровень (паритет прежнего
//       ascending-first: глава = наименьшая структурная единица, ведущая
//       себя как глава);
//    3. Фолбэк (никто не прошёл покрытие): ближайшая к 30 медиана — сначала
//       среди прошедших предфильтр, затем среди всех; tie — меньший уровень.
//  Верифицировано на корпусе (scripts/verify_f1_rule.py): Atlas 4→5,
//  Jubb6 4→6, Jubb7 3→5, VETHEMA 4→5; SCHALM 3 / Pathologic 3 / ETTINGER 5
//  / BSAVA 4 / SKIN 4 / VetHist 4 — без изменений (уровни, которые аудит
//  признал корректными, не сдвинулись). Pure function; кеширование/свежесть
//  — на вызывающем (in-memory по mtime outline, см. BodySearchScoring).
// ============================================================================

/** Границы «главного» уровня: медиана секции в страницах. */
export const CHAPTER_LEVEL_MIN_SECTION_PAGES = 3;
export const CHAPTER_LEVEL_MAX_SECTION_PAGES = 60;
/** Целевая медиана для fallback (середина окна [3, 60]). */
const CHAPTER_LEVEL_TARGET_MEDIAN = 30;
/** [TASK 16 / F1] Порог покрытия: доля страниц книги в секциях спэна [3, 60]. */
export const CHAPTER_LEVEL_COVERAGE_THRESHOLD = 0.6;

/**
 * Вычислить главный уровень книги L (3..6) по заголовкам outline.
 *
 * Секция уровня ℓ = от заголовка уровня ℓ до следующего заголовка уровня
 * ≤ ℓ (более крупного или равного); последняя незавершённая секция (до конца
 * известного диапазона) не учитывается — её длина неизвестна. Медиана по
 * завершённым секциям уровня; уровень без ≥2 завершённых секций не
 * рассматривается. [TASK 16 / F1] Покрытие уровня = Σ спэнов секций ∈ [3, 60]
 * / максимальная страница outline; гиганты (>60 стр.) в покрытие не входят —
 * уровень «12 мелких секций + PART на полкниги» больше не проходит.
 *
 * @param headings  Заголовки outline ({level, page}); page == null —
 *                  пропускаются (без викилинка нет привязки к странице).
 * @returns         L ∈ [3..6] или null (outline без секционной структуры —
 *                  файл-статья; Ф2b обрабатывает как псевдо-главу).
 */
export function computeChapterLevel(
    headings: ReadonlyArray<{ level: number; page: number | null | undefined }>,
): number | null {
    if (!Array.isArray(headings) || headings.length === 0) return null;
    const withPages = headings
        .filter(h => h && typeof h.level === 'number' && Number.isFinite(h.page as number))
        .sort((a, b) => (a.page as number) - (b.page as number));
    if (withPages.length < 2) return null;

    const median = (arr: number[]): number => {
        const s = [...arr].sort((a, b) => a - b);
        const mid = s.length >> 1;
        return s.length % 2 === 1 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
    };

    // [TASK 16 / F1] Последняя известная страница книги — знаменатель покрытия.
    const lastKnownPage = withPages[withPages.length - 1].page as number;

    const candidates: Array<{ level: number; med: number; coverage: number; medianOk: boolean }> = [];
    for (let lvl = 3; lvl <= 6; lvl++) {
        const sections: Array<{ from: number; to: number }> = [];
        for (let i = 0; i < withPages.length; i++) {
            if (withPages[i].level !== lvl) continue;
            const start = withPages[i].page as number;
            let end: number | null = null;
            for (let j = i + 1; j < withPages.length; j++) {
                if (withPages[j].level <= lvl) { end = withPages[j].page as number; break; }
            }
            if (end == null || end <= start) continue; // незавершённая секция
            sections.push({ from: start, to: end });
        }
        if (sections.length < 2) continue;
        const med = median(sections.map(s => s.to - s.from));
        // Покрытие: страницы книги, живущие в секциях «главного» спэна [3, 60].
        const goodPages = sections
            .filter(s => {
                const span = s.to - s.from;
                return span >= CHAPTER_LEVEL_MIN_SECTION_PAGES && span <= CHAPTER_LEVEL_MAX_SECTION_PAGES;
            })
            .reduce((sum, s) => sum + (s.to - s.from), 0);
        const coverage = lastKnownPage > 0 ? goodPages / lastKnownPage : 0;
        candidates.push({
            level: lvl,
            med,
            coverage,
            medianOk: med >= CHAPTER_LEVEL_MIN_SECTION_PAGES && med <= CHAPTER_LEVEL_MAX_SECTION_PAGES,
        });
    }
    if (candidates.length === 0) return null;

    // [TASK 16 / F1] Основной критерий: минимальный уровень с покрытием ≥
    // порога, прошедший медианный предфильтр. Возвращает «главы» вместо
    // «PART'ов с мелкой медианой» (Atlas L4→L5: 11.9% → 80.1%).
    const passing = candidates.filter(c => c.coverage >= CHAPTER_LEVEL_COVERAGE_THRESHOLD && c.medianOk);
    if (passing.length > 0) return passing[0].level; // минимальный по возрастанию

    // Fallback: ближайшая к 30 медиана — сперва среди прошедших предфильтр
    // (медианный критерий как tie-break), затем среди всех; tie — меньший уровень.
    const pool = candidates.filter(c => c.medianOk);
    const searchSpace = pool.length > 0 ? pool : candidates;
    let best = searchSpace[0];
    for (const c of searchSpace.slice(1)) {
        const d = Math.abs(c.med - CHAPTER_LEVEL_TARGET_MEDIAN);
        const dBest = Math.abs(best.med - CHAPTER_LEVEL_TARGET_MEDIAN);
        if (d < dBest || (d === dBest && c.level < best.level)) best = c;
    }
    return best.level;
}
