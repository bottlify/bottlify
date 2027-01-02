/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls that held a program's thread, as a report names them (`bridge/internal/long-calls.js`):
 * a file whose bytes come late is told once with its wait, on the process's executor and on
 * another, and a sleep the program asked for is not.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, patterned } from '../../../tools/fixtures/file-programs.mjs';
import { heldCalls } from '../../../tools/lib/long-calls.mjs';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [GENERIC_READ, OPEN_EXISTING] = [0x80000000, 3];
const LATE_MS = 60;
const READ = 'KERNEL32.dll!ReadFile';

/** @param {32 | 64} bits @param {boolean} apart  the reads are a second thread's, the first busy */
const program = (bits, apart)=>{
    const body = (/** @type {any} */ w)=>{
        w.call('CreateFileA', [at('name'), GENERIC_READ, 1, 0, OPEN_EXISTING, 0, 0]);
        w.keep('file');
        w.call('SetFilePointer', [held('file'), 3_000_000, 0, 0]);
        w.call('ReadFile', [held('file'), at('into'), 64, at('got'), 0]);
        w.call('Sleep', [50]);
        w.store('over', 0, 1);
    };
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateFileA', 'SetFilePointer', 'ReadFile', 'Sleep',
            'CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
        data: { file: 8, into: 64, got: 8, over: 8, spun: 8, thread: 8 },
        text: { name: 'C:\\a.bin' },
        routines: { other: { args: 1, body } },
    }, w=>{
        if (apart)
        {
            w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
            w.keep('thread');
            w.label('spin');
            w.add('spun', 1);
            w.compare('over', 0, 0);
            w.jump('jz', 'spin');
            w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        }
        else
        {
            body(w);
        }
        w.exit();
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const apart of [false, true])
    {
        test(`a read that waits for its bytes is told once with its wait, and a sleep is not, ${
            apart ? 'from another executor' : 'on the process\'s own'}, ${bits} bits`,
        { timeout: 60_000 }, async t=>{
            const { bundle, cleanup } = await countedBundle({ 'a.bin': patterned(8_000_000) },
                { local: false });
            t.after(cleanup);
            const { fetch } = bundle;
            let isLate = false;
            bundle.fetch = async(/** @type {any[]} */ ...args)=>{
                isLate && await new Promise(done=>setTimeout(done, LATE_MS));
                return /** @type {Function} */ (fetch)(...args);
            };
            const began = performance.now();
            const app = await createApp({ executable: program(bits, apart), bundle,
                exitNotice: false, cpu: { cores: 2, eager: true } });
            t.after(()=>app.dispose());
            isLate = true;
            await app.run({ timeoutMs: 30_000 });
            const { metrics } = /** @type {any} */ (app.debug.tables().find(
                (/** @type {any} */ layer)=>layer.name === 'bridge'));
            const calls = heldCalls(metrics.longCalls);
            const said = JSON.stringify(calls);
            const reads = calls.filter(({ name })=>name === READ);
            assert.equal(reads.filter(({ laterMs })=>laterMs >= LATE_MS - 10).length, 1, said);
            assert.ok(reads.every(one=>one.at > began && one.at + one.ms < performance.now() + 2));
            assert.ok(!calls.some(({ name })=>/Sleep|WaitFor/.test(name)), said);
        });
    }
}
