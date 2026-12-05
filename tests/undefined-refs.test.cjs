// [ITER-3 / HOTFIX-msgObj] Регрессионный тест на необъявленные идентификаторы.
// Контекст: renderMessageRow ссылался на msgObj вне области видимости
// (артефакт портирования), но TS-бейзлайн не заметил — ошибка была
// закоммичена в HEAD и «сократилась сама с собой» при сравнении с базлайном.
// Этот тест сканирует ВСЁ дерево каждый прогон: любой новый
// «Cannot find name» (TS 2304) валит тест, независимо от истории коммитов.
//
// Allow-list — глобалы Obsidian, отсутствующие в локальном shim-модуле
// частичного репо (obsidian без .d.ts): createSpan и window.app. Они
// присутствуют и в merge-эталоне с идентичными импортами — не дефект.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const ts = require('typescript');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');

// (файл, имя, число вхождений) — легитимные отсутствия.
const ALLOW = new Map([
    ['settings/LibrarianSection.ts|createSpan', 2],
    ['settings/components/DeepLink.ts|app', 2],
]);

function scan() {
    const files = [];
    (function walk(cur) {
        for (const e of fs.readdirSync(cur, { withFileTypes: true })) {
            if (e.name.startsWith('.') || e.name === 'tests' || e.name === 'node_modules') continue;
            const f = path.join(cur, e.name);
            if (e.isDirectory()) walk(f);
            else if (f.endsWith('.ts')) files.push(f);
        }
    })(ROOT);
    const program = ts.createProgram(files, {
        target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS,
        moduleResolution: ts.ModuleResolutionKind.Node10, noEmit: true, skipLibCheck: true,
    });
    const found = [];
    for (const d of ts.getPreEmitDiagnostics(program)) {
        if (d.code !== 2304) continue; // Cannot find name
        const msg = ts.flattenDiagnosticMessageText(d.messageText, ' ');
        const m = msg.match(/^Cannot find name '(\w+)'/);
        if (!m) continue;
        const rel = path.relative(ROOT, d.file?.fileName ?? '');
        found.push(`${rel}|${m[1]}`);
    }
    return found;
}

test('дерево не содержит необъявленных идентификаторов (кроме allow-list глобалов Obsidian)', () => {
    const found = scan();
    // Свёртка в счётчики по (файл|имя)
    const counts = new Map();
    for (const k of found) counts.set(k, (counts.get(k) ?? 0) + 1);
    // 1) Allow-list должен быть ПОЛНЫМ описанием остатка: лишние записи неактуальны
    for (const [k, n] of ALLOW) {
        if (!counts.has(k)) {
            assert.fail(`allow-list устарел: ${k} больше не встречается (удалите запись и пересчитайте)`);
        }
        assert.equal(counts.get(k), n, `allow-list: число вхождений ${k} изменилось (${counts.get(k)} ≠ ${n}) — проверьте код`);
    }
    // 2) Всё, что сверх allow-list — баг (класс msgObj: ReferenceError в рантайме)
    const extra = [...counts.entries()].filter(([k]) => !ALLOW.has(k));
    assert.deepEqual(extra.map(([k, n]) => `${k} ×${n}`), [],
        'Найдены необъявленные идентификаторы — это рантайм-ошибка класса "msgObj is not defined"');
    // 3) Известные глобалы точно на месте (guard от «починили» shim и забыли allow-list)
    assert.equal(found.length, [...ALLOW.values()].reduce((a, b) => a + b, 0),
        'суммарное число Cannot find name не совпало с allow-list');
});
