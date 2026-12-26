/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The functions of what the Rust alone emits, compiled ahead of their first call as those of the
 * JavaScript's modules are (`compiled-ahead.js`): the large ones of new code, and of a relink those
 * the program entered lately. That the two tell one batch's functions alike is held by
 * `emit-rust-module.itest.js`.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { FIRST_CALL_BYTES } from '../../cork/src/runtime/compiled-ahead.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

/** A program that calls `count` functions by turns, `turns` times: each a loop of so many steps,
 * whose translation grows with them.
 * @param {number} count @param {number} steps @param {number} turns */
function loops(count, steps, turns){
    const bodies = Array.from({ length: count }, (_, k)=>{
        const code = [0xb9, ...u32(30)];
        const from = code.length;
        for (let j = 0; j < steps; j++)
        {
            // add eax, ecx; xor eax, imm; rol eax, n; xor eax, edx
            code.push(0x01, 0xc8, 0x83, 0xf0, j + k & 0x7f, 0xc1, 0xc0, 1 + j % 30, 0x31, 0xd0);
        }
        return [...code, 0x49, 0x0f, 0x85, ...u32(from - code.length - 7), 0xc3];
    });
    return buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, data: {},
        codeSize: bodies.flat().length + 5 * count + 64, code: ({ iat })=>{
            const head = [0xbe, ...u32(turns)];
            const tail = [0x4e, 0x0f, 0x85, ...u32(-7 - 5 * count),
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))];
            let to = head.length + 5 * count + tail.length;
            const calls = bodies.flatMap((body, k)=>{
                const at = to;
                to += body.length;
                return [0xe8, ...u32(at - head.length - 5 * k - 5)];
            });
            return [...head, ...calls, ...tail, ...bodies.flat()];
        } });
}

/** What came of a program's functions by an emitter, once some are compiled ahead or it ended.
 * @param {Uint8Array} executable @param {false | 'alone'} emitRust @param {object} [config] */
async function ran(executable, emitRust, config = {}){
    const app = await createApp({ executable, windows: 'winxp', cpu: { cores: 1 },
        cork: { config: { emitRust, hotThreshold: 2, worker: true, ...config } } });
    try
    {
        assert.equal(await app.run({ timeoutMs: 100_000 }), 0);
        const { cork } = (await app.diagnostics()).find((/** @type {{ name: string }} */ layer)=>
            layer.name === 'cpu').metrics;
        const { compiledAhead, firstCalls, relinked, emitters, refused } = cork;
        return { compiledAhead, firstCalls, relinked, taken: emitters?.taken?.regions ?? 0,
            refused };
    }
    finally
    {
        await app.dispose();
    }
}

for (const [what, executable, config] of /** @type {[string, Uint8Array, object | undefined][]} */ ([
    ['new code\'s large functions', loops(12, 700, 2000), undefined],
    ['a relink\'s functions, none of them large', loops(12, 40, 60_000),
        { relinkAfter: 1, relinkQuiet: 0 }]]))
{
    test(`${what} are compiled ahead by the Rust alone as by the JavaScript`,
        { timeout: 120_000 }, async t=>{
            const theirs = await ran(executable, false, config);
            const own = await ran(executable, 'alone', config);
            t.diagnostic(JSON.stringify({ theirs, own }));
            assert.ok(own.taken > 0, 'the Rust emitted it');
            assert.deepEqual(own.refused, {});
            assert.equal(own.relinked > 0, config !== undefined);
            for (const { compiledAhead, firstCalls } of [theirs, own])
            {
                assert.ok(compiledAhead > 0, 'some were compiled ahead');
                assert.ok(firstCalls.largest < FIRST_CALL_BYTES, 'a large one was left to a call');
            }
        });
}
