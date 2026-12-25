/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const FORM = fileURLToPath(new URL('./shipped-form.mjs', import.meta.url));

test('a module runs as the build writes it, and its places are the sources\'', ()=>{
    const src = join(mkdtempSync(join(tmpdir(), 'shipped-')), 'modules', 'core', 'src');
    mkdirSync(src, { recursive: true });
    const file = join(src, 'a.js');
    writeFileSync(file, '/** why */\nexport const table = { handler: ([a, , b])=>a + b };\n\n'
        + 'export function kept(){\n    if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)\n'
        + '    {\n        return \'measured\';\n    }\n    return \'shipped\';\n}\n');
    const { stdout, stderr } = spawnSync(process.execPath, ['--import', FORM,
        '--input-type=module', '-e', `const { table, kept } = await import(${
            JSON.stringify(pathToFileURL(file).href)});
        const { sourceLine } = await import(${JSON.stringify(pathToFileURL(FORM).href)});
        const lines = kept.toString().split('\\n').length;
        console.log(JSON.stringify([table.handler([1, 2, 3]), table.handler.toString(), kept(),
            kept.name, sourceLine(${JSON.stringify(pathToFileURL(file).href)}, 4, 0), lines]));`],
    { encoding: 'utf8' });
    assert.notEqual(stdout, '', stderr);
    const [sum, text, said, name, line] = JSON.parse(stdout);
    assert.equal(sum, 4);
    assert.match(text, /\$arguments\[0\]/);
    assert.deepEqual([said, name], ['shipped', 'kept']);
    assert.equal(line, 3, stdout);
});
