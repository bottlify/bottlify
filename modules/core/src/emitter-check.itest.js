/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * `checkEmitter`: every region a run's translators make by the Rust is made by the JavaScript too,
 * and the two are held to one another; and one told otherwise is a difference.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { emitterCheck, functionsIn } from '../../cork/src/runtime/emitter-check.js';
import { emitBatch } from '../../cork/src/runtime/emit-built.js';
import { formRegion } from '../../cork/src/region.js';
import { ownLayout } from '../../cork/src/runtime/layout.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];

test('a run\'s regions are the same by both emitters', async()=>{
    const bodies = Array.from({ length: 24 }, (_, k)=>{
        const body = [0xb9, ...u32(30)]; //               mov ecx, 30
        for (let j = 0; j < 9; j++)
        {
            // add eax, ecx; xor eax, imm; rol eax, n
            body.push(0x01, 0xc8, 0x83, 0xf0, j + k & 0x7f, 0xc1, 0xc0, 1 + j);
        }
        return [...body, 0x49, 0x75, 0xb5, 0xc3]; //      dec ecx; jnz; ret
    });
    const executable = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] }, codeSize: 0x1000,
        code: ({ iat })=>{
            const head = [0xbe, ...u32(20_000)];
            const tail = [0x4e, 0x0f, 0x85, ...u32(-7 - 5 * bodies.length), 0x6a, 0, 0xff, 0x15,
                ...u32(iat('ExitProcess'))];
            let to = head.length + 5 * bodies.length + tail.length;
            const calls = bodies.flatMap((body, k)=>{
                const at = to;
                to += body.length;
                return [0xe8, ...u32(at - head.length - 5 * k - 5)];
            });
            return [...head, ...calls, ...tail, ...bodies.flat()];
        } });
    const app = await createApp({ executable, cpu: { cores: 1 }, cork: { config: {
        emitRust: 'alone', checkEmitter: true, hotThreshold: 2, worker: true } } });
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
        const { cork } = (await app.diagnostics()).find((/** @type {any} */ layer)=>
            layer.name === 'cpu').metrics;
        const { regions, wrong, differ } = cork.emitterChecked;
        assert.ok(regions > 0, 'none held to one another');
        assert.deepEqual([wrong, differ], [0, []]);
    }
    finally
    {
        await app.dispose();
    }
});

test('a byte of a function or a word told of it that is another is a difference', ()=>{
    const code = Uint8Array.of(0x01, 0xc8, 0xff, 0xc9, 0x75, 0xfa, 0xf4);
    const region = formRegion((/** @type {number} */ at)=>code[at - 0x1000] ?? 0xf4, 0x1000, {});
    const layout = ownLayout({ ramSize: 1 << 20 });
    const features = { simd: true, tailCalls: true };
    const job = { region, entryTop: 0, entry: 0x1000, hash: region.hash };
    const come = (/** @type {(batch: any) => void} */ spoil)=>{
        const check = emitterCheck();
        const batch = emitBatch([job], layout, features, {});
        check.made(/** @type {any} */ ({ jobs: [job], form: {} }), layout, features, {});
        spoil(batch);
        check.held(/** @type {any} */ ({ jobs: [job] }), batch, {});
        return check.take();
    };
    assert.deepEqual(come(()=>{}).counts, { batches: 1, regions: 1, changed: 0, wrong: 0 });
    const byte = come(({ module })=>{
        const [{ body, name }] = functionsIn(module);
        assert.equal(name, 'r00001000');
        const at = Buffer.from(module).indexOf(Buffer.from(body));
        module[at + (body.length >> 1)] ^= 1;
    });
    assert.equal(byte.counts.wrong, 1);
    assert.match(byte.differ[0], /^the code of r00001000, 0 of 1/);
    const word = come(({ rows })=>{
        rows.words[rows.words[0] + 1]++;
    });
    assert.match(word.differ[0], /^what is told of 0x1000/);
});
