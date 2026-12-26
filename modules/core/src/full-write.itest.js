/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that fills its bottle writes a file and writes over it, pieces of which went to the
 * disk meanwhile (`test/fixtures/src/full-write.c`, and by the C library's calls
 * `full-fwrite.c`). The bytes it writes are lent out of its own
 * memory, so no room is made of that under them: the write lets go of them, has it made and goes
 * on. Nothing is refused and nothing is lost, and the file is what was written last.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

const MiB = 1 << 20;
const RAM = 128 * MiB;
const QUOTA = 4096 * MiB;

/** The lines the programs print. */
const CHECKS = {
    WriteFile: ['the bottle is filled', 'the file is written', 'and written over',
        'each byte is the one written last', 'the rest is as it was written'],
    fwrite: ['bytes are written', 'and text', 'the bytes are those written',
        'the text is that written'],
};
for (const name of ['full-write', 'full-write64', 'full-fwrite', 'full-fwrite64'])
{
    const library = name.startsWith('full-fwrite');
    for (const { cores, flatSpace, fill } of [{ cores: 1, flatSpace: false, fill: 118 },
        { cores: 1, flatSpace: true, fill: 140 }, { cores: 3, flatSpace: false, fill: 140 },
        { cores: 3, flatSpace: true, fill: 118 }])
    {
        test(`${name}: ${fill} MiB written in a bottle of 128, ${cores} executor(s), its memory`
            + ` ${flatSpace ? 'flat' : 'by the frame table'}: a file is written whole`,
        { timeout: 120_000 }, async t=>{
            const disk = fakeOpfs({ quota: QUOTA });
            Object.defineProperty(navigator, 'storage', { configurable: true,
                value: { estimate: async()=>({ quota: QUOTA, usage: disk.used() }) } });
            t.after(()=>Reflect.deleteProperty(navigator, 'storage'));
            const app = await createApp({
                executable: new Uint8Array(await readFile(new URL(`../test/fixtures/${name}.exe`,
                    import.meta.url))),
                imagePath: `C:\\App\\${name}.exe`, commandLine: `${name}.exe ${fill}`,
                memorySize: RAM, cpu: { cores }, exitNotice: false,
                cork: { config: { flatSpace } },
                pageFile: { root: disk.root } });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const lost = [];
            app.on('loss', (/** @type {any} */ { api, detail })=>{
                if (api !== 'cork' && api !== 'cpu')
                {
                    lost.push(`${api}: ${detail}`);
                }
            });
            let said = '';
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                said += text;
            });
            const code = await app.run({ timeoutMs: 100_000 });
            assert.deepEqual(lost, []);
            assert.deepEqual(said.trim().split(/\r?\n/), CHECKS[library ? 'fwrite' : 'WriteFile']
                .map(line=>`ok   ${line}`));
            assert.equal(code, 0);
            // Held memory cannot go to the disk: the limit of it and what is under way.
            const { workingPeak, workingLimit } = app.diagnostics().find(
                (/** @type {any} */ layer)=>layer.name === 'filesystem').metrics.pageFile;
            assert.ok(workingPeak <= workingLimit + 4 * MiB, `${workingPeak} held`);
        });
    }
}
