/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';
import { createRemoteExecutor } from './executor.js';

const CODE = 0x20000;
const DATA = 0x30ffe;
const SOURCE = 0x50000;
const WATCH = [{ address: DATA, length: 4 }];
const BASE = { memorySize: 4 << 20, trapPort: 0xb077, entryVector: 0x7000, initialStack: 0x300000 };
const ENGINE = new URL('../../../../../cork/src/index.js', import.meta.url).href;

/** @param {number} n */
const word = n=>[n & 255, n >>> 8 & 255, n >>> 16 & 255, n >>> 24];

/** @param {any} host @param {number[]} bytes @param {number} [at] */
function load(host, bytes, at = CODE){
    host.writePhysical(at, new Uint8Array(bytes));
    host.writePhysical(BASE.entryVector, new Uint8Array([...word(at), ...word(at / 2 ** 32)]));
}

/** @param {any} host @param {number} [at] */
async function translate(host, at = CODE){
    host.cork().noteHot(at, 0);
    await host.cork().translatePending();
    assert.ok(host.cork().entryOf(at, 0) >= 0, 'the store runs from a translated entry');
}

/** @param {any} host */
function finish(host){
    for (let turn = 0; turn < 100 && !host.haltedFlag(); turn++)
    {
        host.runSlice(100);
    }
    assert.equal(host.fault(), null);
    assert.ok(host.haltedFlag(), 'program halted');
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const writer of ['interpreter', 'wasm', 'translated'])
    {
        for (const size of [0, 1, 4])
        {
            const op = size === 0 ? 'mov' : size === 1 ? 'rep movsb' : 'rep movsd';
            test(`${bits}-bit ${writer} ${op} into a watched word across pages`, async()=>{
                const host = createCorkHost({ ...BASE, engine, bits, memoryBudget: testAccount(),
                    cork: { watchWrites: WATCH, sliceMs: Infinity,
                        wasmInterpreter: writer === 'wasm', wasmInterpreterAfter: 0,
                        hashSlots: 1 << 16 } });
                // A store at either edge can dirty a watched page without writing the word.
                const code = [
                    0xbf, ...word(DATA), 0xc6, 0x47, 0xff, 1, 0xc6, 0x47, 4, 2,
                    ...size ? [0xbe, ...word(SOURCE), 0xbf, ...word(DATA - 1),
                        0xb9, ...word(size === 1 ? 8 : 2)] : [],
                ];
                // The interpreter checks for a translated entry at a branch target.
                code.push(0xeb, 1, 0xcc);
                const eip = CODE + code.length;
                code.push(...size ? [0xf3, size === 1 ? 0xa4 : 0xa5]
                    : [0xc7, 7, 2, 3, 4, 5], 0xf4);
                load(host, code);
                host.writeData(SOURCE, Uint8Array.of(1, 2, 3, 4, 5, 6, 7, 8));
                if (writer === 'translated')
                {
                    await translate(host, eip);
                }
                finish(host);
                assert.deepEqual([...host.readPhysical(DATA, 4)], [2, 3, 4, 5]);
                const watch = host.corkDiagnostics().writeWatch;
                assert.ok(watch, 'the watch answered');
                const [range] = watch.ranges;
                const count = size === 1 ? 4 : size === 4 ? 2 : 1;
                assert.equal(range.count, count);
                assert.equal(range.first.length, count);
                let before = '00000000';
                for (const [i, record] of range.first.entries())
                {
                    assert.equal(record.writer, writer);
                    assert.equal(record.eip, eip);
                    assert.equal(record.executor, 0);
                    assert.equal(record.sequence, i + 1);
                    assert.equal(record.address, DATA + i * size - Number(size === 4));
                    assert.equal(record.length, size || 4);
                    assert.equal(record.before, before);
                    before = record.after;
                }
                assert.equal(before, '02030405');
            });
        }
    }
}

test('the first executor sees the other worker\'s store before a host overwrite', async()=>{
    const config = { ...BASE, memoryBudget: testAccount(), executors: 2,
        cork: { watchWrites: WATCH, wasmInterpreter: false, atomic: true, hashSlots: 1 << 16 } };
    const host = createCorkHost({ ...config, engine, run: testRun });
    load(host, [0xbf, ...word(DATA), 0xc7, 7, 5, 6, 7, 8, 0xf4]);
    host.writeU32Data(DATA, 0x04030201);
    const remote = await createRemoteExecutor({ host, config, run: testRun, index: 1,
        engineUrl: ENGINE, account: testAccountCalls, storeFailed: assert.fail });
    try
    {
        host.writeReg32('eip', CODE);
        remote.block().set(host.block());
        assert.ok(remote.runSlice(100).halted);
    }
    finally
    {
        await remote.close();
    }
    host.writePhysical(DATA + 2, Uint8Array.of(9, 10));
    assert.deepEqual([...host.readPhysical(DATA, 4)], [5, 6, 9, 10]);
    const [range] = host.corkDiagnostics().writeWatch.ranges;
    assert.deepEqual(range.first.map((/** @type {any} */ r)=>
        [r.sequence, r.executor, r.writer, r.eip, r.before, r.after]), [
        [1, 0, 'host', null, '00000000', '01020304'],
        [2, 1, 'interpreter', CODE + 5, '01020304', '05060708'],
        [3, 0, 'host', null, '05060708', '0506090a'],
    ]);
    assert.equal(range.first[2].path, 'writePhysical');
});

test('one store can reach two ranges, and the same bytes count again after the ring wraps', ()=>{
    const host = createCorkHost({ ...BASE, engine, memoryBudget: testAccount(), cork: {
        watchWrites: [...WATCH, { address: DATA + 3, length: 2 }] } });
    host.fillData(DATA - 1, 0x80, 6);
    for (let i = 0; i < 160; i++)
    {
        host.writePhysical(DATA, Uint8Array.of(i >> 1));
    }
    const [a, b] = host.cork().diagnostics().writeWatch.ranges;
    assert.equal(a.count, 161);
    assert.equal(b.count, 1);
    assert.equal(a.first[0].sequence, b.first[0].sequence);
    assert.equal(a.first[0].address, DATA - 1);
    assert.equal(a.first[0].length, 6);
    assert.equal(b.first[0].after, '8080');
    assert.equal(a.first.length, 64);
    assert.equal(a.last.length, 64);
    assert.equal(a.first.at(-1).sequence, 64);
    assert.equal(a.last[0].sequence, 98);
    assert.equal(a.last.at(-1).after, '4f808080');
    assert.equal(a.last.at(-1).before, a.last.at(-1).after);
});

test('a high block writes a whole quadword past 4 GiB without watching its low alias', async t=>{
    const base = 2 ** 32;
    const run = await createMemory({ memory: { hot: 64 << 20 } });
    t.after(()=>run.close());
    const host = createCorkHost({ ...BASE, engine, run, bits: 64, codeBase: base,
        space: base * 2, memorySize: 64 << 20, memoryBudget: testAccount(),
        cork: { watchWrites: [{ address: base + DATA, length: 8 }], hashSlots: 1 << 16 } });
    for (const at of [0, CODE, base + CODE])
    {
        assert.ok(host.back(at, at + 0x20000));
    }
    host.writeU32Data(DATA, 1);
    load(host, [0x48, 0x89, 7, 0xf4], base + CODE);
    host.writeReg64('rdi', BigInt(base + DATA));
    host.writeReg64('rax', 0x0807060504030201n);
    await translate(host, base + CODE);
    finish(host);
    const [range] = host.corkDiagnostics().writeWatch.ranges;
    assert.equal(range.count, 1);
    assert.equal(range.first[0].writer, 'translated');
    assert.equal(range.first[0].eip, base + CODE);
    assert.equal(range.first[0].address, base + DATA);
    assert.equal(range.first[0].length, 8);
    assert.equal(range.first[0].after, '0102030405060708');
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits}-bit watching seeded stores preserves registers, flags and memory`, async()=>{
        let seed = 0xc20f84;
        const next = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        const code = [0xbf, ...word(DATA)];
        const stores = [];
        for (let i = 0; i < 48; i++)
        {
            // mov eax, imm; mov/add/xor/xchg [edi + disp8], eax
            code.push(0xb8, ...word(next()));
            const offset = i === 0 ? 0 : (next() >>> 16) % 17 - 8;
            if (offset > -4 && offset < 4)
            {
                stores.push([CODE + code.length, DATA + offset]);
            }
            code.push([0x89, 0x01, 0x31, 0x87][next() >>> 30], 0x47, offset & 255);
        }
        code.push(0xf4);
        /** @param {boolean} watching */
        const run = async watching=>{
            const host = createCorkHost({ ...BASE, engine, bits, memoryBudget: testAccount(),
                cork: { atomic: true, hashSlots: 1 << 16, wasmInterpreterAfter: 0,
                    ...(watching ? { watchWrites: WATCH } : {}) } });
            load(host, code);
            const context = host.captureContext();
            host.restoreContext({ ...context, eip: CODE, fsBase: 0x70000, gsBase: 0x80000 });
            await translate(host);
            finish(host);
            const { block, layout, reg32, eip } = host.captureContext();
            const flags = new DataView(block.buffer, block.byteOffset)
                .getUint32(layout.eflags, true);
            return { watch: host.corkDiagnostics().writeWatch,
                state: { eip, reg32, flags, bytes: [...host.readPhysical(DATA - 8, 24)] } };
        };
        const off = await run(false);
        const on = await run(true);
        assert.equal(off.watch, undefined);
        assert.deepEqual(on.state, off.state);
        const [range] = on.watch.ranges;
        assert.equal(range.count, stores.length);
        assert.equal(range.first[0].writer, 'translated');
        for (const [i, record] of range.first.entries())
        {
            assert.equal(record.thread, bits === 64 ? 0x80000 : 0x70000);
            assert.deepEqual([record.eip, record.address], stores[i]);
            assert.equal(record.before, i ? range.first[i - 1].after : '00000000');
        }
    });
}

test('a fault before a store is not a write and a dirty-page reader cannot disarm the watch',
    async()=>{
        const host = createCorkHost({ ...BASE, engine, memoryBudget: testAccount(),
            cork: { watchWrites: WATCH, checkReads: true, hashSlots: 1 << 16 } });
        load(host, [0xbf, ...word(DATA), 0xc7, 7, 1, 2, 3, 4, 0xf4]);
        assert.ok(host.pageAccess(0x31000, 4096, false));
        await translate(host);
        host.runSlice(100);
        assert.ok(host.fault());
        assert.equal(host.corkDiagnostics().writeWatch.ranges[0].count, 0);
        host.pageAccess(0x31000, 4096, true);
        host.takeWrites(0x30000, 8192, []);
        host.writeU32Data(DATA, 0x1234);
        host.takeWrites(0x30000, 8192, []);
        host.writeU32Data(DATA, 0x5678);
        host.clearFault();
        host.setHaltedFlag(0);
        host.writeReg32('eip', CODE);
        finish(host);
        const [range] = host.corkDiagnostics().writeWatch.ranges;
        assert.equal(range.count, 3);
        assert.equal(range.first[2].writer, 'translated');
        assert.equal(range.first[2].before, '78560000');
        assert.equal(range.first[2].after, '01020304');
    });

test('a producer that throws after writing a prefix still leaves evidence', ()=>{
    const host = createCorkHost({ ...BASE, engine, memoryBudget: testAccount(),
        cork: { watchWrites: WATCH } });
    assert.throws(()=>host.writePhysicalInto(DATA, 4, (/** @type {Uint8Array} */ bytes)=>{
        bytes[0] = 0xff;
        throw new Error('partial result');
    }, true), /partial result/);
    host.wrote(DATA, 4);
    const [range] = host.corkDiagnostics().writeWatch.ranges;
    assert.equal(range.count, 2);
    const [partial, adopted] = range.first;
    assert.equal(partial.path, 'writePhysicalInto');
    assert.equal(partial.before, '00000000');
    assert.equal(partial.after, 'ff000000');
    assert.equal(partial.partial, true);
    assert.equal(adopted.before, null);
    assert.equal(adopted.after, partial.after);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits}-bit a struct copy by movups is one 16-byte store`, async()=>{
        const host = createCorkHost({ ...BASE, engine, bits, memoryBudget: testAccount(),
            cork: { watchWrites: WATCH, hashSlots: 1 << 16 } });
        host.writePhysical(SOURCE, Uint8Array.from({ length: 16 }, (_, i)=>i + 1));
        // mov edi, dst; mov esi, src; movups xmm0, [esi]; movups [edi], xmm0
        load(host, [0xbf, ...word(DATA - 8), 0xbe, ...word(SOURCE),
            0x0f, 0x10, 0x06, 0x0f, 0x11, 0x07, 0xf4]);
        await translate(host);
        finish(host);
        const [range] = host.corkDiagnostics().writeWatch.ranges;
        assert.equal(range.count, 1);
        const [record] = range.first;
        assert.equal(record.eip, CODE + 13);
        assert.equal(record.writer, 'translated');
        assert.equal(record.address, DATA - 8);
        assert.equal(record.length, 16);
        assert.equal(record.before, '00000000');
        assert.equal(record.after, '090a0b0c');
    });
}

test('a producer can write another watched field before its own buffer is ready', ()=>{
    const host = createCorkHost({ ...BASE, engine, memoryBudget: testAccount(),
        cork: { watchWrites: [...WATCH, { address: SOURCE, length: 4 }] } });
    host.writePhysicalInto(DATA, 4, (/** @type {Uint8Array} */ bytes)=>{
        host.writeU32Data(SOURCE, 7);
        bytes.fill(1);
    });
    const [buffer, field] = host.corkDiagnostics().writeWatch.ranges;
    assert.equal(field.count, 1);
    assert.equal(buffer.count, 1);
    assert.equal(field.first[0].sequence, 1);
    assert.equal(field.first[0].after, '07000000');
    assert.equal(buffer.first[0].sequence, 2);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits}-bit a translated push steps once with the original stack pointer`, async()=>{
        const width = bits / 8;
        const host = createCorkHost({ ...BASE, engine, bits, memoryBudget: testAccount(),
            cork: { watchWrites: WATCH, hashSlots: 1 << 16 } });
        load(host, [0xbc, ...word(DATA + width), 0x68, 0x12, 0x34, 0x56, 0x78, 0x5b, 0xf4]);
        await translate(host);
        finish(host);
        const [range] = host.corkDiagnostics().writeWatch.ranges;
        assert.equal(range.count, 1);
        assert.equal(range.first[0].writer, 'translated');
        assert.equal(range.first[0].eip, CODE + 5);
        assert.equal(range.first[0].address, DATA);
        assert.equal(range.first[0].length, width);
        assert.equal(host.captureContext().reg32[3], 0x78563412);
    });
}
