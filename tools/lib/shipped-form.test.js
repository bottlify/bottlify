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
        + '    {\n        return \'measured\';\n    }\n    return \'shipped\';\n}\n'
        + 'export const where = ()=>new Error(\'here\').stack;\n');
    const { stdout, stderr } = spawnSync(process.execPath, ['--import', FORM,
        '--input-type=module', '-e', `const { table, kept, where } = await import(${
            JSON.stringify(pathToFileURL(file).href)});
        console.log(JSON.stringify([table.handler([1, 2, 3]), table.handler.toString(), kept(),
            kept.name, where()]));`],
    { encoding: 'utf8' });
    assert.notEqual(stdout, '', stderr);
    const [sum, text, said, name, at] = JSON.parse(stdout);
    assert.equal(sum, 4);
    assert.match(text, /a = \$list1\[0\], b = \$list1\[2\]/, 'a list taken apart by number');
    assert.deepEqual([said, name], ['shipped', 'kept']);
    assert.match(at, /a\.js:11:/);
});
