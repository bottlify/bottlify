/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { eflagsOf } from '../emit/flags.js';
import { machine, random, translateUntil, untilTranslatorsLoaded }
    from '../testing/seeded-pieces.js';
import { features } from '../wasm/features.js';
import { memoryTranslationStore, packRegion, unpackRegion } from './cache.js';
import { createEntries, slotOf } from './entries.js';
import { PAGE, Tables, executorBytes, executorLayout, ownLayout, pagesFor, sharedLayout,
    tablesSize, usedAt, usedSlot } from './layout.js';
import { createCorkRuntime } from './runtime.js';
import { sharedCodeBytes } from './shared-code.js';

const CALLER = 0x1000;
const TARGET = 0x2100;
const SLOT = 0x3000;
const STACK = 0x80000;
const JUMP = [0xff, 0xe1]; // jmp ecx
const placed = { dispatch: true, relinkQuiet: 0, relinkRegions: 1 };
const requiresTable = { skip: !features().tailCalls && 'no wasm function table' };

/** @param {number} n */
const le = n=>[0, 8, 16, 24].map(shift=>n >>> shift & 255);

/** @param {32 | 64} bits @param {object} config @param {number} [count] */
function machines(bits, config, count = 1){
    const own = ownLayout({ bits, ramSize: 4 << 20, hashSlots: 1 << 16, processors: count });
    const base = pagesFor(own, tablesSize(own)) * PAGE;
    const at = base + (count - 1) * executorBytes(own);
    const shared = count > 1;
    const initial = Math.ceil((at + (shared ? sharedCodeBytes(2) : 0)) / PAGE);
    const memory = new WebAssembly.Memory({ initial, maximum: initial, shared });
    const bytes = new Uint8Array(memory.buffer, own.ramBase);
    const view = new DataView(memory.buffer);
    return Array.from({ length: count }, (_, index)=>{
        const layout = index === 0 ? own : executorLayout(own, base, index);
        view.setUint8(layout.x87Empty, 0xff);
        view.setUint16(layout.x87Control, 0x37f, true);
        const runtime = createCorkRuntime({
            memory, layout, sharedLayout: shared ? sharedLayout(own) : undefined,
            config: { checkTransfers: true, leafCalls: false, ...config, ...shared
                ? { sharedCode: { at, index } } : {} },
            read: address=>bytes[address],
            imports: { trap: ()=>0, rdtsc: ()=>0 },
        });
        /** @param {number} reg @param {number} value */
        const set = (reg, value)=>view.setUint32(layout.regs + reg * bits / 8, value, true);
        /** @param {number} address @param {number[]} code @param {number} [top] */
        const translate = async(address, code, top = 0)=>{
            bytes.set(code, address);
            runtime.noteHot(address, top);
            await runtime.translatePending();
            if ('store' in config)
            {
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
            assert.ok(runtime.entryOf(address, top) >= 0);
        };
        return { runtime, bytes, view, layout, set, translate };
    });
}

/** @param {import('../../../core/src/layers/cpu/engine.js').Runtime} runtime
 * @param {string} [path] */
function clean(runtime, path){
    if (!features().tailCalls)
    {
        return;
    }
    const checks = runtime.diagnostics().transferChecks;
    assert.ok(checks);
    assert.deepEqual(checks.first, []);
    assert.equal(checks.mismatches, 0);
    if (path)
    {
        assert.ok(checks.checked[path] > 0, path);
    }
}

test('neither hash sentinel can own a slot', ()=>{
    const memory = new WebAssembly.Memory({ initial: 1 });
    const entries = createEntries({ memory, hashBase: 0, shift: 22 });
    for (const address of [0, 0xffffffff])
    {
        const index = entries.add(address, ()=>0, 0, 8, 1);
        assert.equal(entries.entryOf(address), index);
        assert.equal(entries.at(index).slot, -1);
    }
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a region entered is marked for the executor that entered it alone, ${bits}-bit`,
        async()=>{
            const both = machines(bits, {}, 2);
            for (const m of both)
            {
                await m.translate(CALLER, [0x90, 0xf4]);
            }
            const marked = ()=>both.map(({ layout, view })=>
                view.getUint8(usedAt(layout) + usedSlot(CALLER)));
            assert.deepEqual(marked(), [0, 0]);
            for (const [i, m] of [...both.entries()].reverse())
            {
                assert.equal(m.runtime.run(m.runtime.entryOf(CALLER), 100).kind, 'halt');
                assert.deepEqual(marked(), i === 1 ? [0, 1] : [1, 1]);
            }
        });
}

test('a predicted call in a loop checks its own copy of a shared callee', requiresTable,
    async()=>{
        const store = memoryTranslationStore();
        let key = '';
        const put = store.put;
        store.put = async(name, bytes)=>{
            if (unpackRegion(bytes)?.privateLabels)
            {
                key = name;
            }
            await put(name, bytes);
        };
        // The direct call keeps the public entry. Each site in the loop gets a private copy.
        const call = [0xff, 0x15, ...le(SLOT)];
        const code = [0xe8, ...le(TARGET - CALLER - 5), 0xb9, ...le(25),
            ...call, ...call, 0x49, 0x75, 0xf1, 0xf4];
        for (const phase of ['worker', 'stored', 'damaged'])
        {
            const worker = phase === 'worker';
            const m = machine({ checkTransfers: true, store, bundleId: 'copies',
                worker, translators: worker ? 1 : 0, ...placed, relinkAfter: 1 });
            const { runtime } = m;
            try
            {
                if (worker)
                {
                    await untilTranslatorsLoaded(m, 1);
                }
                m.write(TARGET, [0x83, 0xc0, 1, 0xc3]); // add eax, 1; ret
                m.write(SLOT, le(TARGET));
                m.write(CALLER, code);
                runtime.noteHot(CALLER);
                await translateUntil(m, ()=>runtime.entryOf(CALLER) >= 0);
                if (worker)
                {
                    await translateUntil(m, ()=>runtime.diagnostics().relinked === 1);
                }
                else
                {
                    assert.equal(runtime.diagnostics().cacheHits, 1);
                }
                m.setReg(4, STACK);
                assert.equal(runtime.run(runtime.entryOf(CALLER), 1000).kind, 'halt');
                assert.equal(m.reg(0), 51);
                const checks = runtime.diagnostics().transferChecks;
                assert.ok(checks);
                assert.equal(checks.checked.predicted, 50);
                assert.equal(checks.mismatches, phase === 'damaged' ? 25 : 0,
                    checks.first[0]?.reasons.join(', '));
                if (phase === 'damaged')
                {
                    assert.deepEqual(checks.first[0].reasons, ['wrong prediction']);
                }
            }
            finally
            {
                await runtime.flush();
            }
            if (phase === 'stored')
            {
                const bytes = await store.get(key);
                assert.ok(bytes);
                const saved = unpackRegion(bytes);
                assert.ok(saved?.privateLabels);
                assert.equal(saved.privateLabels.length, 4);
                assert.equal(Array.from(saved.labels).filter((at, i)=>i % 2 === 0
                    && at === TARGET).length, 1);
                const { module, labels, cut, closed, entryTop, instructions, exportName, moduleKey,
                    linked, shape, privateLabels: [label, , ...second] } =
                    /** @type {{ privateLabels: Uint32Array } & typeof saved} */ (saved);
                await store.put(key, packRegion({ module, labels, cut, closed, entryTop,
                    instructions, exportName, moduleKey, linked, shape,
                    privateLabels: [label, CALLER, ...second] }));
            }
        }
    });

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a prediction probes top zero only on the path through MMX, ${bits}-bit`,
        requiresTable, async()=>{
            const { runtime, translate, bytes, set, view, layout } = machines(bits,
                { leafCalls: true })[0];
            // fnop; jmp TARGET makes the plain ret a top-specific entry.
            await translate(TARGET - 4, [0xd9, 0xd0, 0xeb, 0, 0xc3]);
            bytes.set(le(TARGET), SLOT);
            // test eax, eax; jz call; pxor mm0, mm0; call [slot]; hlt
            await translate(CALLER, [0x85, 0xc0, 0x74, 3, 0x0f, 0xef, 0xc0,
                0xff, 0x15, ...le(bits === 64 ? SLOT - CALLER - 13 : SLOT), 0xf4], 3);
            const at = layout.tables + Tables.HASH + slotOf(TARGET) * Tables.HASH_SLOT;
            assert.equal(view.getUint32(at, true), TARGET);
            assert.equal(view.getUint8(at + 10), 0);
            view.setUint16(at + 8, 0xffff, true);
            set(4, STACK);
            for (const mmx of [0, 1])
            {
                view.setUint8(layout.x87Top, 3);
                set(0, mmx);
                assert.equal(runtime.run(runtime.entryOf(CALLER, 3), 100).kind, 'halt');
                assert.equal(view.getUint8(layout.x87Top), mmx ? 0 : 3);
                const checks = runtime.diagnostics().transferChecks;
                assert.ok(checks);
                assert.equal(checks.checked.predicted, mmx + 1);
                assert.equal(checks.mismatches, mmx, 'only MMX reaches the damaged top-0 slot');
            }
            const [one] = runtime.diagnostics().transferChecks?.first ?? [];
            assert.equal(one.path, 'predicted');
            assert.equal(one.top, 0);
            assert.equal(one.full.label, 0xffff);
            assert.ok(one.reasons.includes('hash differs from live entry'));
        });

    test(`relinking address zero leaves a colliding jump target intact, ${bits}-bit`,
        requiresTable, async()=>{
            const { runtime, translate, set, view, layout } = machines(bits,
                { ...placed, relinkAfter: 3 })[0];
            const target = 112044;
            assert.equal(slotOf(target), slotOf(0));
            await translate(0, [0xb8, ...le(1), 0xf4]);
            await translate(target, [0xb8, ...le(2), 0xf4]);
            await translate(CALLER, JUMP);
            await runtime.translatePending();
            assert.equal(runtime.diagnostics().relinked, 1);
            set(1, target);
            assert.equal(runtime.run(runtime.entryOf(CALLER), 100).kind, 'halt');
            assert.equal(view.getUint32(layout.regs, true), 2);
            clean(runtime, 'tail');
        });

    test(`a region entered on the stack keeps its other page watched, ${bits}-bit`, async()=>{
        const { runtime, translate, set, bytes, layout, view } = machines(bits, {})[0];
        runtime.noteStack(STACK, 4096);
        bytes.set([0xb8, ...le(1), 0xf4], TARGET);
        await translate(0x2000, [0xf4]);
        // Code on the stack, running on at TARGET, drops the loose neighbour at 0x2000.
        await translate(STACK, [0xe9, ...le(TARGET - STACK - 5)]);
        assert.equal(runtime.entryOf(0x2000), -1);
        await translate(CALLER, [0xbf, ...le(TARGET + 1), 0xc6, 7, 2, ...JUMP]);
        set(1, TARGET);
        const exit = runtime.run(runtime.entryOf(CALLER), 100);
        assert.equal(exit.kind, 'untranslated', 'leave before mov byte [edi], 2');
        assert.equal(view.getUint32(layout.eip, true), CALLER + 5);
        // Complete the store as the interpreter would, then enter the rewritten code.
        bytes[TARGET + 1] = 2;
        runtime.codeWritten(TARGET + 1, 1);
        assert.equal(runtime.entryOf(TARGET), -1);
        runtime.noteHot(TARGET);
        await runtime.translatePending();
        assert.equal(runtime.run(runtime.entryOf(TARGET), 100).kind, 'halt');
        assert.equal(view.getUint32(layout.regs, true), 2);
        clean(runtime);
    });

    test(`a write drops the caller that formed in its sampled target, ${bits}-bit`,
        requiresTable, async()=>{
            const { runtime, translate, set, view, layout, bytes } = machines(bits,
                { leafCalls: true, predictAfter: 1, callTargets: true })[0];
            const caller = [0xb9, ...le(TARGET), 0xff, 0xd1, 0xf4];
            await translate(TARGET, [0xc3]);
            await translate(CALLER, caller);
            await runtime.translatePending();
            set(4, STACK);
            const call = ()=>runtime.run(runtime.entryOf(CALLER), 100).kind;
            assert.equal(call(), 'halt');
            await runtime.translatePending();
            assert.equal(runtime.diagnostics().reforms, 1);
            assert.equal(call(), 'halt');
            const change = [0x83, 0xc0, 7, 0xc3];
            bytes.set(change, TARGET);
            runtime.stored(TARGET, change.length);
            assert.equal(runtime.entryOf(CALLER), -1);
            await translate(TARGET, change);
            await translate(CALLER, caller);
            assert.equal(call(), 'halt');
            assert.equal(view.getUint32(layout.regs, true), 7);
            clean(runtime, 'predicted');
        });

    test(`moving one top leaves the same stored export callable at another, ${bits}-bit`,
        requiresTable, async()=>{
            const { runtime, translate, set, view, layout } = machines(bits,
                { ...placed, relinkAfter: 2, store: memoryTranslationStore(),
                    bundleId: 'test' })[0];
            // The out block has no entry. The runtime keys this integer code by top.
            const code = [0x85, 0xc0, 0x74, 1, 0xf4, 0xe6, 0x10, 0xc3];
            await translate(TARGET, code);
            await translate(TARGET, code, 3);
            assert.equal(runtime.diagnostics().cacheHits, 1);
            await translate(CALLER, JUMP);
            await runtime.translatePending();
            assert.equal(runtime.diagnostics().relinked, 1);
            view.setUint8(layout.x87Top, 3);
            set(0, 1);
            set(1, TARGET);
            assert.equal(runtime.run(runtime.entryOf(CALLER, 3), 100).kind, 'halt');
            clean(runtime, 'tail');
            await runtime.flush();
        });
}

/**
 * Reuse the same addresses for empty and nonempty callees. Between versions
 * either move the entries one by one or force their module out of the cache.
 * @param {32 | 64} bits @param {number} count @param {boolean} evict
 * @param {object} config @param {number} seed
 */
async function rewritten(bits, count, evict, config, seed){
    const next = random(seed);
    const group = machines(bits, { volatileAfter: 100, cacheBytes: evict ? 1 : 0,
        relinkAfter: evict ? 0 : 1, relinkQuiet: 0, relinkRegions: 1, ...config }, count);
    const answers = [];
    const { bytes } = group[0];
    const caller = [0xff, 0xd1, 0x89, 7, 0xf4]; // call ecx; mov [edi], eax; hlt
    bytes.set(caller, CALLER);
    for (let round = 0; round < 12; round++)
    {
        if (evict && round > 0)
        {
            for (const m of group)
            {
                await m.translate(0x6000, [0xf4]);
                assert.equal(m.runtime.entryOf(CALLER), -1);
            }
        }
        const add = round % 3 === 0 ? 0 : 1 + Math.floor(next() * 127);
        bytes.set(add ? [0x83, 0xc0, add, 0xc3] : [0xc3], TARGET);
        const writer = group[round % count];
        writer.runtime.codeWritten(TARGET, 4);
        const value = Math.floor(next() * 65536);
        for (const { runtime, set, view, layout } of group)
        {
            runtime.takeCodeWrites();
            assert.equal(runtime.entryOf(TARGET), -1);
            runtime.noteHot(TARGET);
            runtime.noteHot(CALLER);
            await runtime.translatePending();
            if (!evict)
            {
                await runtime.translatePending();
            }
            assert.ok(runtime.entryOf(TARGET) >= 0);
            set(0, value);
            set(1, TARGET);
            set(4, STACK);
            set(7, 0x4000);
            let ip = CALLER;
            for (let step = 0; ; step++)
            {
                assert.ok(step < 5);
                const exit = runtime.run(runtime.entryOf(ip), 100);
                ip = view.getUint32(layout.eip, true);
                if (exit.kind === 'halt')
                {
                    break;
                }
                assert.equal(exit.kind, 'untranslated');
            }
            assert.equal(view.getUint32(layout.regs, true), value + add);
            answers.push([ip, eflagsOf(view, layout), view.getUint32(layout.counter, true),
                ...new Uint8Array(view.buffer, layout.regs, bits === 64 ? 128 : 32),
                ...bytes.subarray(0x4000, 0x4004), ...bytes.subarray(STACK - 8, STACK)]);
        }
    }
    for (const { runtime } of group)
    {
        const d = runtime.diagnostics();
        if ('checkTransfers' in config && !config.checkTransfers)
        {
            assert.equal(d.transferChecks, undefined);
        }
        else
        {
            clean(runtime);
        }
        assert.ok(((evict ? d.evictions : d.relinked) ?? 0) > 0);
    }
    return answers;
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const count of [1, 2])
    {
        for (const evict of [false, true])
        {
            const seed = bits * 100 + count * 10 + Number(evict);
            test(`rewritten callees after ${evict ? 'eviction' : 'relink'}, ${bits}-bit, `
                + `${count} executor(s), seed ${seed}`, requiresTable, async()=>{
                const reference = await rewritten(bits, count, evict, { linkedCalls: false,
                    crossTailCalls: false, callTargets: false, emptyCalls: false }, seed);
                for (const dispatch of [false, true])
                {
                    for (const checkTransfers of [false, true])
                    {
                        const options = { dispatch, checkTransfers };
                        assert.deepEqual(await rewritten(bits, count, evict, options, seed),
                            reference);
                    }
                }
            });
        }
    }
}

test('a linked call reports a hash slot pointing at the wrong live function', requiresTable,
    async()=>{
        const { runtime, translate, set, view, layout } = machines(32,
            { checkTransfers: true }, 2)[1];
        const other = 0x3000;
        await translate(TARGET, [0xb8, ...le(1), 0xc3]);
        await translate(other, [0xb8, ...le(2), 0xc3]);
        await translate(CALLER, [0xff, 0xd1, 0xf4]);
        const slot = (/** @type {number} */ address)=>layout.tables + Tables.HASH
            + slotOf(address) * Tables.HASH_SLOT;
        const expected = view.getUint32(slot(TARGET) + 4, true);
        const wrong = view.getUint32(slot(other) + 4, true);
        assert.notEqual(expected, wrong);
        view.setUint32(slot(TARGET) + 4, wrong, true);
        set(1, TARGET);
        set(4, STACK);
        assert.equal(runtime.run(runtime.entryOf(CALLER), 100).kind, 'halt');
        assert.equal(view.getUint32(layout.regs, true), 2, 'observation leaves the call alone');
        const checks = runtime.diagnostics().transferChecks;
        assert.ok(checks);
        assert.equal(checks.mismatches, 1);
        const [one] = checks.first;
        assert.equal(one.path, 'linked');
        assert.equal(one.executor, 1);
        assert.equal(one.caller, CALLER);
        assert.equal(one.eip, TARGET);
        assert.equal(one.top, 0);
        assert.equal(one.slot.table, wrong);
        assert.equal(one.cell.region, other);
        assert.equal(one.expected.table, expected);
        assert.equal(one.expected.region, TARGET);
        assert.equal(one.pages.written, false);
    });

test('the executor carries a null cell report out with its trap', requiresTable, async()=>{
    const { runtime, translate, set, view, layout } = machines(32, {})[0];
    await translate(TARGET, [0xf4]);
    await translate(CALLER, JUMP);
    const at = layout.tables + Tables.HASH + slotOf(TARGET) * Tables.HASH_SLOT;
    view.setUint32(at + 4, 200, true);
    set(1, TARGET);
    assert.throws(()=>runtime.run(runtime.entryOf(CALLER), 100),
        { name: 'RuntimeError', message: /transfer checks: .*"cell":null/ });
    const [one] = runtime.diagnostics().transferChecks?.first ?? [];
    assert.equal(one.path, 'tail');
    assert.equal(one.chosen, 200);
    assert.equal(one.expected.region, TARGET);
});

test('a forged empty mark and unannounced patch are visible before the return', requiresTable,
    async()=>{
        const { runtime, translate, set, bytes, view, layout } = machines(32, {})[0];
        await translate(TARGET, [0xb8, ...le(1), 0xc3]);
        await translate(CALLER, [0xff, 0xd1, 0xf4]);
        const at = layout.tables + Tables.HASH + slotOf(TARGET) * Tables.HASH_SLOT;
        view.setUint8(at + 11, 1);
        bytes[TARGET + 1] = 2;
        set(1, TARGET);
        set(4, STACK);
        assert.equal(runtime.run(runtime.entryOf(CALLER), 100).kind, 'halt');
        const [one] = runtime.diagnostics().transferChecks?.first ?? [];
        assert.equal(one.path, 'empty');
        assert.equal(one.slot.empty, 1);
        assert.equal(one.expected.empty, 0);
        assert.equal(one.pages.changed, true);
        assert.equal(one.pages.written, true);
    });

test('a top-specific call checks the slow helper and keeps the unchecked path clean',
    requiresTable, async()=>{
        for (const checkTransfers of [false, true])
        {
            const { runtime, translate, set } = machines(32, { checkTransfers })[0];
            await translate(TARGET, [0x85, 0xc0, 0x74, 1, 0xc3, 0xe6, 0x10, 0xc3]);
            await translate(CALLER, [0xff, 0xd1, 0xf4]);
            set(0, 1);
            set(1, TARGET);
            set(4, STACK);
            assert.equal(runtime.run(runtime.entryOf(CALLER), 100).kind, 'halt');
            if (checkTransfers)
            {
                clean(runtime, 'slow');
            }
            else
            {
                assert.equal(runtime.diagnostics().transferChecks, undefined);
            }
        }
    });

test('the translator worker emits checked calls', requiresTable, async()=>{
    const m = machine({ worker: true, translators: 1, checkTransfers: true, leafCalls: false });
    try
    {
        await untilTranslatorsLoaded(m, 1);
        m.write(TARGET, [0xb8, ...le(7), 0xc3]);
        m.write(CALLER, [0xff, 0xd1, 0xf4]);
        for (const at of [TARGET, CALLER])
        {
            m.runtime.noteHot(at);
        }
        await translateUntil(m, ()=>[TARGET, CALLER].every(at=>m.runtime.entryOf(at) >= 0));
        m.setReg(1, TARGET);
        m.setReg(4, STACK);
        assert.equal(m.runtime.run(m.runtime.entryOf(CALLER), 100).kind, 'halt');
        assert.equal(m.reg(0), 7);
        clean(m.runtime, 'linked');
    }
    finally
    {
        await m.runtime.flush();
    }
});
