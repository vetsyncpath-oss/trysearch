# ITER-3 / BOOK-SEARCH + TIME-BOX — возврат поиска внутри книги и тайминг-бюджет

Дата: 1 декабря 2026 г.
База: ITER-2 (codex-дерево + автоцепочка волн), 525 тестов, 525 pass.
Хотфиксы post-release: «msgObj is not defined» — раздел 4;
редизайн dropdown'а полки — раздел 5; dev-мост лога поиска (v2 —
автосокращение повторов) — раздел 6; troubleshoot-фиксы «90 секунд»
(LRU-бюджет store + нормализация ключа outline-мемо) — раздел 7.

## Задачи итерации

1. ВОЗВРАТ ПОИСКА ВНУТРИ КНИГИ. Механика существовала только в overlay-ветке
   (search-fixes); ITER-2 брал за основу codex-архив, где её никогда не было,
   поэтому при смене базы она исчезла из поставки. Это была недоработка
   портирования. Вся механика перенесена (7 слоёв проводки) с её тестами.

2. «ЗОЛОТАЯ СРЕДИНА» ДЛЯ РЕДКИХ ТЕРМИНОВ. Цепочка фоновых волн ITER-2 не
   имела общего бюджета времени: запрос по редкому термину (порог 8 почти
   недостижим) крутил все волны до тупика, а llmBusy-гейт между волнами
   наследовал стартовый cap 30 × 1000 мс. Худший случай ≈ 95 с. Теперь ≈ 20 с.

## 1. Поиск внутри книги — что вернулось

Форматы запроса: «тема в [[Путь/Книга]]», «тема в Имя Книги» (имя из
каталога библиотеки), чип «Поиск в книге» (кнопка «Искать в этой книге»
в заголовке группы полки — подставляет книгу в поле ввода).

Слои проводки (портированы все):
- BookSearch.ts — парсинг запроса, резолв перевода/PDF, кандидаты заголовков;
- QueryState/RetrieverTypes — bookSearch, bookTranslationPaths, bookPdfPath,
  cursor.bookSearch, причины book-* неполноты;
- RetrievalQuality — compareBookShelfEntries (концентрационный порядок),
  selectShelfEntries(bookSearch) — полная полка без капа 24;
- LibraryRetriever — ветка bookScopedSearch в gatherInner: книга = жёсткая
  граница, без глобального rescue/fallback/deferred; ранний return;
- Body-движки — fullScan без бюджетов, фильтр чужих кеш-мэтчей,
  нормализация PDF-идентичности, exactScopeFiles, CD-скоринг в линейном
  движке, chapter-агрегация с page identities (recordPageNumbers);
- ContextAssembler — bookScope: без pre-stages/mentions/RAG;
- ChatView/UI — скоуп-чип, guards (дубликаты имён, пустая тема, агент-режим),
  кнопка «Искать во всей библиотеке» на scoped-ответе, retry сохраняет
  bookSearchQuery, стили.

Поведение байт-в-байт как в overlay-ветке: 30 тестов (book-search 16,
book-concentration 14) — те же файлы, что в search-fixes, без правок
ожиданий (исправлены только 4 недопортированных куска проводки:
mapSearchLimited-резолв глав, выбор outline книги в
resolveConcentrationChapterForPdfPage, exactScopeFiles в no-cache ветке
линейного движка, scope-поля в hashConcepts).

## 2. Тайминг-бюджет цепочки волн (варианты 1+4+5)

Из пяти разобранных подходов принята комбинация:
- TIME-BOX (ядро): DEFERRED_CHAIN_BUDGET_MS_DEFAULT = 15000, настройка
  deferredChainBudgetMs (слайдер 0–60000, 0 = без бюджета — откат к ITER-2).
  Проверка ТОЛЬКО между волнами: начавшаяся волна доигрывает.
- УБЫВАЮЩАЯ ОТДАЧА: DEFERRED_WAVE_MIN_GAIN_RATIO = 0.3 — волна 3+ с приростом
  < 30% от лучшей предыдущей останавливает цепочку (тупик-детект «ровно 0»
  сохранён, он ловит полный ноль).
- ФОНОВЫЙ llmBusy-CAP: DEFERRED_WAVE_IDLE_RETRY_CAP = 8 (стартовый гейт
  остался 30 — у старта другая цена: ответ ещё не выдан).

Худший случай: ~15 с бюджета + доигрывающая волна (было ~95 с). Полка
сохраняет всё найденное к моменту остановки; статус settled честно
показывает, что автоподгрузка завершена без порога.

Отложено (к возврату после статистики на реальном корпусе):
- адаптивный порог по редкости (df терма → minHits 2–3 для редких);
- предиктивный тупик-детект по постингам индекса.

## Настройки (новые)

- «Автоподгрузка: бюджет цепочки, мс» (deferredChainBudgetMs, 0–60000,
  default 15000) — секция калибровки, рядом с «максимум фоновых волн».
  0 отключает time-box полностью.

## Тесты

cd tests && npm install && node --test --test-concurrency=4 *.test.cjs
525 тестов, 525 pass, 0 fail. Новые: book-search.test.cjs (16),
book-concentration.test.cjs (14), +8 в progressive-waves.test.cjs
(настройки бюджета, бюджет 0 = откат, стоп между волнами, доигрывание
волны, убывающая отдача, устойчивый прирост, фоновый cap 8 < 30),
+1 undefined-refs.test.cjs (регрессия на необъявленные идентификаторы,
хотфикс msgObj — раздел 4), +3 shelf-dd-redesign.test.cjs (пагинация
40 + «Показать ещё», group-header с ghost-кнопкой, сброс пагинации
фильтром — раздел 5), +8 dev-log-bridge.test.cjs (серии ×N с distinctArgs,
циклы, full/raw, дамп-лимиты, мост на реальном DebugLogger — раздел 6),
+1 в troubleshoot-outline.test.cjs (нормализация ключа outline-мемо —
раздел 7).

TypeScript-бейзлайн: node ../scripts/check-types-iter.cjs — сравнение
диагностик с HEAD коммитом: новых 0, закрыто «Cannot find name 'msgObj'».

## Изменённые файлы

Новые: library/BookSearch.ts, tests/book-search.test.cjs,
tests/book-concentration.test.cjs, tests/undefined-refs.test.cjs,
scripts/check-types-iter.cjs.
Изменённые (20): LibrarySearchScope, ChapterSearch, SearchIncomplete,
LibraryPdfResolution, LibraryQueryState, LibraryRetrieverTypes,
RetrievalQuality, LibraryRetriever, LibraryExtendedPass, LibraryBodyContour,
BodySearch, BodySearchCache, LibraryBodySearchScoring, LibraryChapterMapIndex,
LibraryOutlineIndex, ContextAssembler, ChatView, ChatViewTypes,
LibraryUIController, styles.css + progressive-waves.test.cjs,
types/searchEngine.ts, settings/SearchEngineSection.ts (тайминг).

## 4. Хотфикс post-release: «msgObj is not defined»

Симптом: ReferenceError при отображении сообщения в чате — рендер строки
падал целиком. Причина: артефакт портирования в renderMessageRow
(chat/ChatView.ts): вызов renderBookSearchAllAction((msgObj ?? msg).id)
ссылался на msgObj вне области видимости (в merge-эталоне — msg.id).
Баг попал в закоммиченный HEAD, а TS-компаратор показывал только НОВЫЕ
диагностики относительно HEAD — «старая» ошибка сокращалась сама с собой,
и три прогона его не заметили. Исправлено: renderBookSearchAllAction(msg.id).

Закрытие класса, а не одного бага: tests/undefined-refs.test.cjs сканирует
всё дерево каждый прогон на TS 2304 «Cannot find name» с точным allow-list
(4 легитимных Obsidian-глобала частичного репо: createSpan ×2 в
settings/LibrarianSection.ts, window.app ×2 в settings/components/DeepLink.ts —
идентичны merge-эталону). Любой новый необъявленный идентификатор валит
тест независимо от истории коммитов; негативная проверка выполнена
(подставной msgObj ловится, после отката — зелёный).

## 5. Хотфикс post-release: редизайн dropdown'а полки (SHELF-DD-REDESIGN)

Симптом: dropdown полки выглядел сырым — при портировании ITER-2 взял
старый codex-вариант разметки/стилей, а улучшения из более поздней
overlay-ветки не были перенесены. Что было не так в codex-варианте:
у кнопки «Искать в этой книге» не существовало НИ ОДНОГО CSS-правила
(сырая нативная кнопка в заголовке группы), заголовки книг — серые
чипы 0.8em мельче записей под ними, dropdown — плоский блок
max-height: 320px, где футер действий уезжал за скролл, эмодзи 📖/📄/★
в заголовках не следовали теме.

Перенесено из overlay-варианта (audit_src2, README-OVERLAY):
- dropdown — flex-колонка: шапка / единственный прокручиваемый список /
  фикс-футер действий (не уезжает, всегда виден), токены --nai-*;
- заголовок книги — group-header со sticky-позиционированием (виден при
  прокрутке длинной книги), акцентная полоса слева, шрифт 0.95em
  (не мельче записей), серый чип-фон убран;
- «Искать в этой книге» — ghost-иконка (crosshair): проявляется по
  hover/focus, на touch всегда видна и 32px;
- секционные заголовки «Книги»/«Статьи»/«Без перевода PDF»/«Топ-N» —
  lucide-иконки вместо эмодзи (library / file-text / file-x / star),
  цвет и размер следуют теме Obsidian;
- пагинация списка: 40 записей + «Показать ещё (осталось N)» —
  длинные полки больше не строят весь DOM разом;
- перерисовка (фильтр, «Показать ещё», фоновая подгрузка) сохраняет
  позицию прокрутки; фильтр сбрасывает пагинацию к первой странице;
- @media (pointer: coarse) — touch-размеры новых элементов;
  @media (max-height: 520px) — полка не зажимается в ландшафтной ориентации.

Намеренно НЕ перенесено (нет пайплайна в iter-базе, был бы мёртвый код):
секция «Дополнительные заметки» (additionalNotes — в iter-библиотеке нет
производителя этих данных) и кнопка «Найти ещё источники»
(resumeDeferredBodySearch — в iter другая волновая механика ITER-2).

Проверка: tests/shelf-dd-redesign.test.cjs (3 теста на моках DOM):
пагинация 40+5→45, group-header с ghost-кнопкой (prepareBookSearch
вызывается, dropdown закрывается), фильтр рендерит все 7 совпадений
без пагинации. Полный прогон 516/516, TS-бейзлайн 0 новых.

## 6. Хотфикс post-release: dev-мост лога поиска (DEV-LOG-BRIDGE)

Запрос: «какой код ввести в dev console, чтобы получить лог произошедшего
поиска в буфер обмена». Ответа не существовало: DebugLogger.emit() шлёт
события подписчикам безусловно (так их ловит GoldenBatchRunner), но
subscribe() доступен только из кода плагина, глобального моста в
window/globalThis не было, а буфера истории — тем более (при выключенном
debugMode лог существовал только в консоли, «уже произошедший» поиск
достать было неоткуда). Ещё одно упущение портирования, как book-search
и dropdown.

Что сделано:

1. Кольцевой буфер в DebugLogger (DebugLogger.ts): пишется ВСЕГДА, без
   гейта debugMode — лог пост-фактум доступен без включения отладки
   заранее. Лимиты как у golden-раннера (bounded memory): 5000 событий /
   4 МБ снапшотов; тяжёлые args (тексты книг, страницы PDF) усекаются
   до 2000 символов с маркером «[+N chars]». API: recentEvents() /
   clearRecentEvents().

2. Dev-мост __naiSearchLog — вынесен в DevLogBridge.ts (main.ts только
   подключает installDevLogBridge и убирает мост при выгрузке):
     __naiSearchLog()            → сжатый JSON в буфер обмена (Promise)
     __naiSearchLog('lib')       → только события поиска ([Lib]/[Cache]/[Pdf])
     __naiSearchLog('print')     → в консоль (строка), не clipboard
     __naiSearchLog('raw')       → серии с полными raw-массивами событий
     __naiSearchLog('full')      → БЕЗ сжатия (сырой вид, как v1)
     __naiSearchLog('clear')     → очистить буфер перед новым поиском
     Флаги комбинируются пробелом: 'lib print', 'lib raw'.

3. [v2 — АВТОСОКРАЩЕНИЕ] Жалоба: лог получался слишком длинным — тысячи
   пер-кандидатных событий (candidate: scoring, [Ф7] anchor boost,
   findTranslationFile memo hit…) делали JSON нечитаемым. Сжатие
   (compressLogEvents в DevLogBridge.ts), два уровня:

   а) СЕРИИ: подряд идущие события одной формы (namespace+level+message;
      args могут ДРЕЙФОВАТЬ — иначе главный паттерн «scoring с растущим
      score» вообще не сжимался бы) схлопываются в одну запись:
        { repeatOf, count: 37, durationMs,
          first: {…}, last: {…},            // границы серии целиком
          distinctArgs: { score: [12,14,17] },  // уник. значения, числа
                                              // отсортированы — дрейф виден
          argSamples: { heading: [3 шт.] } }    // длинные строки/объекты
      Серия ≥ 3 повторов; 2 повтора читаются как шум и не сжимаются.

   б) ЦИКЛЫ: повторяющиеся ПОСЛЕДОВАТЕЛЬНОСТИ (A B A B…, окно 2–6 rep-
      строк, ≥ 3 повторов, сравнение по форме события) → cycles[]:
        { pattern: 'memo hit (positive) → shelf source hit', count: 5,
          events: [id], anchor }
      Работает и с rep-строками внутри окна (серия + single).

   в) Дамп-лимиты: ≤ 200 entries в events[] (сверх — truncated.
      eventsDropped/seriesDropped), снимки args в дампе ограничены
      (глубина 5, массивы 10, строки 2200) и НЕ режут повторно то, что
      уже усечено буфером — маркеры [+N more] сохраняются.

   г) stats: total/output/repeats/cycleEvents + byNamespace/byMessage —
      сразу видно, кто раздувает лог. Пример реального прогона:
      «40 events, 40→8 entries, −24 repeats, −8 in cycles».

   Попутно исправлен баг v1-снапшота: усечение большого объекта резало
   JSON посередине, JSON.parse падал, и значение превращалось в
   '[object Object]'. Теперь boundedSnapshot (DebugLogger.ts, экспорт) —
   ограниченный структурный снимок с маркерами, без throw.

Типичный сеанс: `__naiSearchLog('clear')` → задать вопрос в чате →
`__naiSearchLog()` — сжатый лог поиска в буфере обмена. debugMode
включать не нужно; с ним лог дополнительно виден в консоли в читаемом
виде.

Проверка: tests/dev-log-bridge.test.cjs (8): серия ×37 с count/first/
last/distinctArgs, дрейф score → отсортированный distinctArgs (cap 8),
цикл A B ×5 → cycles + cycleEvents, цикл из rep-строк (серия ×3 +
single) ×4, дамп-лимит 200 + truncated, full без сжатия / raw с полными
массивами, мост целиком на реальном DebugLogger (clipboard/print/lib/
full/clear/unload, счётчики −repeats/−cycles в ответе), буферный
снапшот больших массивов с маркером [+N more]. Полный прогон 524/524;
TS-бейзлайн 0 новых ((this as any).register — по идиоме частичного
репо, где obsidian.d.ts отсутствует).

## 7. Хотфикс post-release: troubleshoot «90 секунд» (TROUBLESHOOT-2026-12-01)

Повод: разбор лога поиска «острая задержка мочи» (см. отчёт
download/troubleshoot-report-20261201.md). Симптом — хвост поиска
~90 с до выдачи ответа при видимой остановке детальных записей на +5 с.
Лог-аудит другого ИИ был перепроверен по исходникам; подтверждены
две причины, обе закрыты фиксами. Попутно разобраны и НЕ признаны
проблемами: кэш dict-w1/w2 (разовая миграция при смене версии схемы
индексации termPages, не цикл), два сохранения кэша подряд (дебаунс
markDirty 5000 мс, не двойная rebuild-волна).

### 7.1 Фикс: бюджет LRU store'а документов перевода (главная причина)

Рабочий набор полного body-обхода — 43 перевода (прошедших pre-AND)
плюс ~45 PDF из раунда родителей, а TranslationDocumentStore держал
24 МБ / 16 документов. Перевод медицинской книги (~500 стр.) вместе
с parsed-view (×4 к длине контента) и page-views занимает 10–25 МБ —
1–2 книги на весь бюджет. Итог: почти каждый шаг обхода эвектил
предыдущую книгу, возврат к ней = повторные cachedRead +
parseMarkdownOverlay + buildChromeIndex по всем страницам. След в
логе: 102 rebuild'а chrome-index на ~45 уникальных файлов (каждая
книга парсилась ~2.3 раза за один поиск).

Фикс (pdf/TranslationDocumentStore.ts): бюджет 24 МБ/16 → 96 МБ/64.
Защита от гигантских файлов не изменилась — oversized-документ
по-прежнему usable-but-not-retained (тест document-store.test.cjs:50):
вытеснение убирает документ из LRU-Map, но не инвалидирует его,
текущий проход продолжает работать с уже прочитанным и распарсенным
объектом; теряется только переиспользование между проходами. Порог самовытеснения —
перевод >48 млн символов (~25 тыс. страниц), за пределами реальных
книг.

### 7.2 Фикс: нормализация ключа outline-мемо (повторный searchLibrary)

Одна и та же книга искалась через findOutlineViaLibrarySearch по 2
раза (Ettinger 9th 2/3/4, BSAVA, Feline Idiopathic Cystitis в логе).
Причина: мемо findOutlineCandidatesForPdf ключуется сырым pdfPath,
а нормализация ([[…]], кавычки, |alias, #page) выполнялась только
внутри функции ПОСЛЕ lookup'а (LibraryOutlineIndex.ts:742). Заголовок
кандидата даёт написание «[[pdf-X.pdf#page=117|p.99]]», body-поиск —
голый «pdf-X.pdf»: один файл, два разных ключа, повторный внешний
поиск.

Фикс (library/LibraryOutlineIndex.ts): outlineMemoKey() нормализует
путь ДО lookup'а; по этому ключу работают оба мемо — кандидатов
(уровень A) и page-уровень (memoKey). Регрессионный тест
(troubleshoot-outline.test.cjs:80): три разных написания одного PDF
(голый путь, [[…#page=117|p.99]], «в кавычках») → searchLibrary
вызывается ровно 1 раз, page-мемо тоже схлопывает написания.

Проверка после фиксов: полный прогон 525/525; TS-бейзлайн
(check-types-iter.cjs) — 0 новых диагностик (622 → 622).

## Намеренно не перенесено из overlay

- ранний возврат непроверенных хитов (запрещён — источник нерелевантности);
- LRU-память кеша по байтам + кооперативный hash/parse (чистая оптимизация
  памяти, не связана с дефектами; отдельная тема).
