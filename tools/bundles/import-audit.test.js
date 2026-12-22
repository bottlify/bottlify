/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** What `import-audit.mjs` says of a program whose imports are known. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildExe } from '../fixtures/make-pe.mjs';

const TOOL = new URL('./import-audit.mjs', import.meta.url).pathname;

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a ${bits}-bit program's missing function and missing library are named`, async t=>{
        const root = await mkdtemp(join(tmpdir(), 'import-audit-'));
        t.after(()=>rm(root, { recursive: true, force: true }));
        const program = join(root, 'it.exe');
        await writeFile(program, buildExe({
            bits, codeSize: 0x10, code: ()=>new Array(16).fill(0xcc),
            imports: { 'KERNEL32.dll': ['ExitProcess', 'NoSuchFunction'],
                'nosuchlibrary.dll': ['Any'] },
            data: { named: [...'nosuchplugin.dll\0'].map(unit=>unit.charCodeAt(0)) },
        }));
        const ran = spawnSync(process.execPath, [TOOL, program, '--dynamic', '--used'],
            { encoding: 'utf8' });
        assert.equal(ran.status, 0, ran.stderr);
        assert.match(ran.stdout, /MISSING KERNEL32\.dll \(1\)\n {2}NoSuchFunction {2}<- it\.exe/);
        assert.match(ran.stdout, /NO LIBRARY nosuchlibrary\.dll/);
        assert.match(ran.stdout, /nosuchplugin\.dll/);
        assert.doesNotMatch(ran.stdout, /! ?ExitProcess|MISSING.*ExitProcess/);
    });
}

test('--windows asks the libraries of the Windows named', async t=>{
    const root = await mkdtemp(join(tmpdir(), 'import-audit-'));
    t.after(()=>rm(root, { recursive: true, force: true }));
    const program = join(root, 'it.exe');
    await writeFile(program, buildExe({
        bits: 32, codeSize: 0x10, code: ()=>new Array(16).fill(0xcc),
        imports: { 'UxTheme.dll': ['BufferedPaintInit'] }, data: {},
    }));
    const said = ['winxp', 'win7'].map(windows=>spawnSync(process.execPath,
        [TOOL, program, '--windows', windows], { encoding: 'utf8' }).stdout);
    assert.match(said[0], /MISSING UxTheme\.dll \(1\)\n {2}BufferedPaintInit/, 'later than XP');
    assert.doesNotMatch(said[1], /MISSING/);
});
