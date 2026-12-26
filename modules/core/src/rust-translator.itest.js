/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Programs as an application runs them, their code formed and emitted by the Rust on translators
 * (`emitRust`): with all that the process gives its translator, the C runtime's functions the
 * engine has routines of among it. The Rust forms every region, and says why where it does not.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { threadsProgram } from '../../../tools/fixtures/threads-program.mjs';

/** @param {Uint8Array} executable @param {true | 'alone'} emitRust */
const appOf = (executable, emitRust)=>createApp({ executable, windows: 'winxp',
    imagePath: 'C:\\program.exe', cpu: { cores: 1 },
    cork: { config: { emitRust, hotThreshold: 2, worker: true } } });

/** What the emitters of an app's translators have told, nothing where none has answered yet.
 * @param {any} app */
const toldBy = async app=>(await app.diagnostics()).find((/** @type {{ name: string }} */ layer)=>
    layer.name === 'cpu').metrics.cork.emitters;

/** What the translators' answers were refused for, a module no engine takes among them: its code is
 * interpreted, and the program ends the same. @param {any} app */
const refusedBy = async app=>(await app.diagnostics()).find((/** @type {any} */ layer)=>
    layer.name === 'cpu').metrics.cork.refused ?? {};

/** @param {any} emitters */
const leftForming = emitters=>Object.keys(emitters?.why ?? {})
    .filter(why=>why.startsWith('forming'));

for (const emitRust of /** @type {const} */ ([true, 'alone']))
{
    test(`the Rust forms what a program's translators are asked for (${emitRust})`,
        { timeout: 120_000 }, async t=>{
            // It runs till it is stopped, however long its translators take to load.
            const app = await appOf(threadsProgram({ rounds: 0x7fffffff, threads: 3,
                turns: 16 * 4096 }), emitRust);
            t.after(()=>app.dispose());
            app.run({ maxTurns: Infinity }).catch(()=>{});
            let emitters;
            while (!(emitters?.formed.regions > 0))
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
                emitters = await toldBy(app);
                assert.deepEqual(leftForming(emitters), [], 'left to the JavaScript');
            }
            t.diagnostic(JSON.stringify(emitters));
        });
    for (const [name, checks] of /** @type {const} */ ([['cxxeh', 1], ['textforms', 1],
        ['vcthreads', 23], ['cxxeh64', 1], ['textforms64', 1], ['vcthreads64', 23]]))
    {
        test(`${name}: does what it does with what the Rust forms (${emitRust})`,
            { timeout: 120_000 }, async t=>{
                const app = await appOf(new Uint8Array(await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url))), emitRust);
                t.after(()=>app.dispose());
                /** @type {string[]} */
                const output = [];
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                    output.push(text));
                assert.equal(await app.run({ timeoutMs: 100_000 }), 0, output.join(''));
                assert.ok(output.join('').split('\r\n').filter(Boolean).length >= checks);
                assert.deepEqual(leftForming(await toldBy(app)), [], 'left to the JavaScript');
                assert.deepEqual(await refusedBy(app), {});
            });
    }
}

for (const name of ['vcthreads', 'vcthreads64'])
{
    test(`by the Rust alone three executors run ${name} with no store between them`,
        { timeout: 120_000 }, async t=>{
            const app = await createApp({ executable: new Uint8Array(await readFile(
                new URL(`../test/fixtures/${name}.exe`, import.meta.url))), windows: 'winxp',
            cpu: { cores: 3 },
            cork: { config: { emitRust: 'alone', hotThreshold: 2, worker: true } } });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const output = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>
                output.push(text));
            assert.equal(await app.run({ timeoutMs: 100_000 }), 0, output.join(''));
            const { metrics } = (await app.diagnostics()).find(
                (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu');
            assert.ok(metrics.cork.emitters.taken.regions > 0, 'none was emitted by the Rust');
            assert.deepEqual([metrics.cork.cacheHits, metrics.cork.cacheMisses], [0, 0],
                'a store was asked');
            assert.deepEqual(metrics.cork.refused ?? {}, {});
        });
}

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** A program that runs `count` functions by turns, each a loop near as long as a region is.
 * @param {number} count */
function largeFunctions(count){
    const loops = Array.from({ length: count }, (_, k)=>{
        const code = [0xb9, ...u32(30)];
        const from = code.length;
        for (let j = 0; j < 700; j++)
        {
            // add eax, ecx; xor eax, imm; rol eax, n; lea edx, [eax + ecx + n]; xor eax, edx
            code.push(0x01, 0xc8, 0x83, 0xf0, j + k & 0x7f, 0xc1, 0xc0, 1 + j % 30,
                0x31, 0xd0);
        }
        return [...code, 0x49, 0x0f, 0x85, ...u32(from - code.length - 7), 0xc3];
    });
    return buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, data: {},
        codeSize: loops.flat().length + 5 * count + 64, code: ({ iat })=>{
            const head = [0xbe, ...u32(400)];
            const tail = [0x4e, 0x0f, 0x85, ...u32(-7 - 5 * count),
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))];
            let to = head.length + 5 * count + tail.length;
            const calls = loops.flatMap((loop, k)=>{
                const at = to;
                to += loop.length;
                return [0xe8, ...u32(at - head.length - 5 * k - 5)];
            });
            return [...head, ...calls, ...tail, ...loops.flat()];
        } });
}

test('a batch that lacks room for its tables has more in its middle, and none is made twice',
    { timeout: 120_000 }, async t=>{
        const app = await createApp({ executable: largeFunctions(12), windows: 'winxp',
            cpu: { cores: 1 }, cork: { config: { emitRust: 'alone', hotThreshold: 2,
                worker: true } } });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 100_000 }), 0);
        const { metrics } = (await app.diagnostics()).find(
            (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu');
        const { emitters, refused } = metrics.cork;
        t.diagnostic(JSON.stringify(emitters));
        assert.ok(emitters.grown > 0, 'no region was as large as its own room');
        assert.equal(emitters.again, 0, 'asked for once more');
        assert.equal(emitters.why.room, undefined);
        assert.deepEqual(refused, {});
    });

for (const name of ['vcthreads', 'vcthreads64'])
{
    for (const worker of /** @type {const} */ ([true, 'here']))
    {
        test(`${name} in a bottle of 6 GiB, whose memory is a memory64, is the Rust's (${worker})`,
            { timeout: 120_000 }, async()=>{
                const executable = await readFile(
                    new URL(`../test/fixtures/${name}.exe`, import.meta.url));
                // Run anew where it ended before a worker had answered: it runs for a second, where
                // one of a fifth of it, faster each time, never met an answer again.
                for (let taken = 0; taken === 0;)
                {
                    const app = await createApp({ executable: new Uint8Array(executable),
                        windows: 'win7', imagePath: 'C:\\program.exe', memorySize: 6 * 2 ** 30,
                        cpu: { cores: 1 },
                        cork: { config: { emitRust: 'alone', hotThreshold: 2, worker } } });
                    try
                    {
                        assert.equal(await app.run({ timeoutMs: 100_000 }), 0);
                        const { cork } = (await app.diagnostics()).find(
                            (/** @type {{ name: string }} */ layer)=>layer.name === 'cpu').metrics;
                        assert.deepEqual([cork.refused, cork.emitters.why], [{}, {}]);
                        taken = Math.min(cork.emitters.taken.regions, cork.regions);
                    }
                    finally
                    {
                        await app.dispose();
                    }
                    assert.ok(taken > 0 || worker === true, 'nothing by its own thread');
                }
            });
    }
}
