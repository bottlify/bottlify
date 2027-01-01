/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A copy of a file whose bytes are in a bundle not here yet: made at once, with none of them asked
 * for, and read and written after as the file itself is, its thread waiting for what comes. By a
 * program on the engine's thread and by one its launcher starts, in a worker of its own.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout } from 'node:timers/promises';
import { createApp } from './app.js';
import { countedBundle, patterned } from '../../../tools/fixtures/file-programs.mjs';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const SIZE = 6 << 20;
const [READ_WRITE, OPEN_EXISTING, INFINITE] = [0xc0000000, 3, 0xffffffff];
/** Written over the copy before anything is read of it, and read of it far from there. */
const [WRITTEN, READ, WORD] = [(5 << 20) / 2, 4 << 20, 0x5a5aa5a5];

const copying = widthProgram(32, {
    imports: { 'KERNEL32.dll': ['CopyFileA', 'CreateFileA', 'SetFilePointer', 'ReadFile',
        'WriteFile', 'CloseHandle', 'GetFileSize', 'ExitProcess'] },
    data: { file: 8, word: 8, count: 8, buffer: 16 },
    text: { from: 'C:\\big.bin', to: 'C:\\copy.bin', untouched: 'C:\\untouched.bin' },
}, w=>{
    w.call('CopyFileA', [at('from'), at('to'), 0]);
    w.fold();
    w.call('CopyFileA', [at('from'), at('untouched'), 0]);
    w.fold();
    w.call('CreateFileA', [at('to'), READ_WRITE, 3, 0, OPEN_EXISTING, 0, 0]);
    w.keep('file');
    w.call('GetFileSize', [held('file'), 0]);
    w.fold();
    w.store('word', 0, WORD);
    w.call('SetFilePointer', [held('file'), WRITTEN, 0, 0]);
    w.call('WriteFile', [held('file'), at('word'), 4, at('count'), 0]);
    w.fold();
    for (const place of [READ, WRITTEN - 4])
    {
        w.call('SetFilePointer', [held('file'), place, 0, 0]);
        w.call('ReadFile', [held('file'), at('buffer'), 12, at('count'), 0]);
        w.fold();
        [0, 4, 8].forEach(offset=>w.foldWord('buffer', offset));
    }
    w.call('CloseHandle', [held('file')]);
    w.exit();
});

const launcher = widthProgram(32, {
    imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'GetExitCodeProcess',
        'ExitProcess'] },
    data: { startup: 68, started: 16, code: 8 }, text: { path: 'C:\\App\\copying.exe' },
}, w=>{
    w.store('startup', 0, 68);
    w.call('CreateProcessA', [at('path'), 0, 0, 0, 0, 0, 0, 0, at('startup'), at('started')]);
    w.call('WaitForSingleObject', [held('started'), INFINITE]);
    w.call('GetExitCodeProcess', [held('started'), at('code')]);
    w.foldWord('code');
    w.exit();
});

/** What the program's folds come to over the bytes as they should be. @param {Buffer} copy */
const expected = copy=>[1, 1, SIZE, 1, ...[READ, WRITTEN - 4].flatMap(place=>
    [1, ...[0, 4, 8].map(offset=>copy.readUInt32LE(place + offset))])]
    .reduce((code, word)=>(Math.imul(code, 31) + word) >>> 0, 0);

for (const [who, executable] of /** @type {const} */ ([['on the engine\'s thread', copying],
    ['in a worker of its own', launcher]]))
{
    test(`a copy of a file not here yet is made at once and waits as it is read, ${who}`,
        { timeout: 60_000 }, async()=>{
            const whole = Buffer.from(patterned(SIZE));
            const { bundle, read, cleanup } = await countedBundle({ 'big.bin': whole },
                { local: false, store: false });
            const app = await createApp({ executable, exitNotice: false, concurrency: 2,
                imagePath: 'C:\\App\\main.exe',
                files: [{ path: 'C:\\App\\copying.exe', bytes: copying }],
                bundle: { ...bundle, fetch: async(/** @type {any[]} */ ...range)=>{
                    await setTimeout(30);
                    await /** @type {any} */ (bundle.fetch)(...range);
                } } });
            try
            {
                const copy = Buffer.from(whole);
                copy.writeUInt32LE(WORD, WRITTEN);
                const code = (await app.run({ timeoutMs: 50_000 })) >>> 0;
                assert.equal(code, expected(copy));
                assert.ok(read.bytes < SIZE, `${read.bytes} bytes were asked for of ${SIZE}`);
                assert.ok(Buffer.compare(Buffer.from(await app.files.read('C:\\copy.bin')),
                    copy) === 0, 'the copy, whole');
                for (const path of ['C:\\big.bin', 'C:\\untouched.bin'])
                {
                    assert.ok(Buffer.compare(Buffer.from(await app.files.read(path)), whole) === 0,
                        path);
                }
            }
            finally
            {
                await app.dispose();
                await cleanup();
            }
        });
}
