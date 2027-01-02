/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The cork host: its own memory and layout, the state
 * block captured and restored whole, the eager flags word, and the cpu api's
 * context over it. A small program runs here too, for the interpreter tier's
 * instruction count; the wider interpreter tier is `cork-host.itest.js`.
 */

import { bufferNow } from '../../../system/buffer-now.js';
import { FRAME_CHECK, FRAME_OUT, FRAME_SEAM, createMemory, frameBits, openMemory }
    from '@bottlify/cellar';
import { bytesPerCall } from '../../../../../../tools/fixtures/allocation.mjs';
import { createHook } from 'node:async_hooks';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { roomy } from '../../cache/testing.fixture.js';
import { CORK_TSC_MHZ } from '../machine.js';
import { cacheShare, createCorkHost, halveCounts } from './cork-host.js';
import { CLOCK_CREDIT_CAP_MS } from '../../../system/guest-time.js';
import { freshThreadFpu } from './context.js';
import * as engine from '../../../../../cork/src/index.js';
import { testLog } from '../../log/testing.fixture.js';
import { spaceEnded } from '../module.js';
import { backDisjoint } from '../disjoint-frames.fixture.js';
import { testAccount, testPageFile, testRun } from '../testing.fixture.js';
import { seenAsNow } from '../../../system/memory-reach.fixture.js';
import { readPlaced, placeFrames, scrambleFrames }
    from '../../../../../cork/src/testing/frames.js';
import { random as picks } from '../../../../../cork/src/testing/frame-programs.js';

const MEMORY = 4 << 20;
const ENGINE_URL = new URL('../../../../../cork/src/index.js', import.meta.url).href;

/**
 * A host whose slices end by their instruction count alone, whatever cork
 * config a test adds: an interpreted slice otherwise ends once it has taken
 * its time (`sliceMs`), and how long that is a busy machine decides.
 *
 * @param {Record<string, any>} [config]
 */
function host(config = {}){
    const { cork = {}, ...rest } = config;
    return createCorkHost({ memoryBudget: testAccount(), run: testRun,
        engine,
        memorySize: MEMORY,
        trapPort: 0x1234,
        entryVector: 0x7000,
        initialStack: 0x300000,
        ...rest,
        cork: { sliceMs: Infinity, ...cork } });
}

/** A space's RAM in these tests: the guest's frames and its process's tables, a run of them. */
const SPACE_RAM = 64 << 20;

/**
 * A host whose 2 GiB space is backed by frames of a RAM of `SPACE_RAM`, its tables a run
 * of those frames, the entry hash small enough that they leave room for the guest.
 *
 * @param {Record<string, any>} [config]
 */
function spaceHost(config = {}){
    const { cork = {}, ...rest } = config;
    return host({ space: 2 ** 31, memorySize: SPACE_RAM, ...rest,
        cork: { hashSlots: 1 << 16, ...cork } });
}

/** A run's memory of `SPACE_RAM` for a space's frames (Cellar's `createMemory`). */
const spaceRun = ()=>createMemory({ memory: { hot: SPACE_RAM } });

test('the translator is given what its zone leaves under the iOS hack, elsewhere no ceiling', ()=>{
    const zone = 64 << 20;
    const hack = { crossTailCalls: false };
    const zoned = host({ translationZone: zone, cork: hack });
    const engineBytes = zoned.engineBytes();
    assert.equal(engineBytes, zoned.wasmMemory().buffer.byteLength - MEMORY,
        'the memory past the guest\'s RAM');
    assert.ok(engineBytes > 0);
    assert.equal(zoned.cacheBytes(), zone - engineBytes, 'one executor: all of it');
    assert.equal(host({ translationZone: zone }).cacheBytes(), 0,
        'without the hack, nothing is let go: a desktop\'s executors held a sixteenth each');
    assert.equal(host({ translationZone: zone, cork: { cacheBytes: 12345 } }).cacheBytes(), 12345,
        'a figure the config names is kept');
    assert.equal(host().cacheBytes(), null, 'no zone, no figure');
    assert.equal(host({ translationZone: 1, cork: hack }).cacheBytes(), 8 << 20,
        'never so little that 0, no ceiling at all, is what the runtime is given');
});

test('several executors split the zone: three quarters the process\'s own, the rest shared', ()=>{
    const bytes = 160 << 20;
    assert.equal(cacheShare(bytes, 1, 0), bytes, 'one executor, a phone\'s: all of it');
    assert.equal(cacheShare(bytes, 5, 0), 120 << 20);
    assert.equal(cacheShare(bytes, 5, 3), 10 << 20);
    const sum = cacheShare(bytes, 5, 0) + 4 * cacheShare(bytes, 5, 1);
    assert.equal(sum, bytes, 'together, the zone');
    assert.equal(cacheShare(0, 8, 2), 8 << 20, 'a floor where the tables took it all');
});

test('the eager flags word is what readReg32("eflags") answers', ()=>{
    const h = host();
    h.writeReg32('eflags', 0x246);
    assert.equal(h.readReg32('eflags'), 0x246);
    h.writeReg32('eflags', 0x2);
    assert.equal(h.readReg32('eflags'), 0x2);
});

test('the registers live in the block and read back', ()=>{
    const h = host();
    h.writeReg32('eax', 0xdeadbeef);
    h.writeReg32('esp', 0x80000);
    assert.equal(h.readReg32('eax') >>> 0, 0xdeadbeef);
    assert.equal(h.readReg32('esp') >>> 0, 0x80000);
    assert.throws(()=>h.readReg32('nope'), /Unknown register/);
});

test('the register file lent to the bridge is the registers themselves, in encoding order', ()=>{
    const h = host();
    const file = h.registerFile();
    h.writeReg32('esp', 0x80000);
    h.writeReg32('ecx', 0x1234);
    assert.equal(file[4], 0x80000, 'ESP as written by name');
    assert.equal(file[1], 0x1234, 'ECX');
    file[0] = -2;
    assert.equal(h.readReg32('eax') >>> 0, 0xfffffffe, 'and EAX written in place reads back');
    assert.equal(h.registerFile(), file, 'one view for the life of the machine');
});

test('a span of dwords reads signed into an array at an offset, as the words read one by one', ()=>{
    const h = host();
    h.writePhysical(0x12000, new Uint8Array([1, 0, 0, 0, 0xfe, 0xff, 0xff, 0xff, 0, 0, 0, 0x80]));
    /** @type {number[]} */
    const into = [9, 0, 0, 0];
    h.readU32sInto(0x12000, 3, into, 1);
    assert.deepEqual(into, [9, 1, -2, -0x80000000]);
    assert.deepEqual(into.slice(1), [0x12000, 0x12004, 0x12008].map(at=>h.readU32(at) | 0));
});

test('a result left in ST(0) is never a signalling NaN, as an x87 holds none', ()=>{
    const { fpu } = host();
    const kept = new Float64Array(new Uint32Array([0x23456780, 0xfff00001]).buffer);
    fpu().setResult(kept[0]);
    assert.deepEqual(fpu().getWords(0), [0x23456780, 0xfff80001], 'by its number');
    fpu().setWords(0x23456780, 0xfff00001);
    assert.deepEqual(fpu().getWords(0), [0x23456780, 0xfff80001], 'by its words');
    fpu().setWords(1, 0x7ff00000);
    assert.deepEqual(fpu().getWords(0), [1, 0x7ff80000], 'its payload in the low word alone');
    fpu().setWords(0, 0x7ff00000);
    assert.deepEqual(fpu().getWords(0), [0, 0x7ff00000], 'an infinity stays one');
    fpu().setResult(-1.5);
    assert.equal(fpu().get(0), -1.5);
});

test('a captured context round-trips every block field', ()=>{
    const h = host();
    const layout = h.blockLayout();
    const block = h.block();
    for (let at = 0; at < block.length; at++)
    {
        block[at] = (at * 31 + 7) & 0xff;
    }
    // No arithmetic record pending: one is folded into the flags word at the
    // capture (the next test), the same state said otherwise.
    new DataView(block.buffer, block.byteOffset).setUint32(layout.flagRecord ?? 0, 0, true);
    const pattern = block.slice();
    const context = h.captureContext();
    block.fill(0);
    h.restoreContext(context);
    const restored = h.block();
    for (let at = 0; at < restored.length; at++)
    {
        // The retired-instruction counter is the machine's, not the thread's:
        // a restore leaves the live word where it is.
        if (at >= layout.counter && at < layout.counter + 4)
        {
            continue;
        }
        assert.equal(restored[at], pattern[at], `byte ${at}`);
    }
});

test('a captured context carries the flags word whole: a region\'s pending record folded in',
    ()=>{
        // A .NET collector reads a stopped thread's EFLAGS and puts them back with
        // its context: the word alone, the record beside it dropped, has to be
        // the flags the thread's last instruction left.
        const h = host();
        const layout = h.blockLayout();
        const block = h.block();
        const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
        const record = /** @type {number} */ (layout.flagRecord);
        view.setUint32(layout.eflags, 0x202, true);
        // A record left by `add eax, 1` with eax -1: result 0, carry out and zero.
        const kindOfAdd = (()=>{
            for (let kind = 1; kind < 64; kind++)
            {
                view.setUint32(layout.eflags, 0x202, true);
                view.setUint32(record, kind, true);
                view.setUint32(record + 4, 0, true);
                view.setUint32(record + 8, 0xffffffff, true);
                view.setUint32(record + 12, 1, true);
                view.setUint32(record + 16, 0, true);
                const context = h.captureContext();
                const word = new DataView(context.block.buffer, context.block.byteOffset)
                    .getUint32(layout.eflags, true);
                if ((word & 0x41) === 0x41)
                {
                    return { kind, context };
                }
            }
            return null;
        })();
        assert.ok(kindOfAdd, 'some record kind folds to CF and ZF');
        const saved = new DataView(kindOfAdd.context.block.buffer,
            kindOfAdd.context.block.byteOffset);
        assert.equal(saved.getUint32(record, true), 0, 'the record cleared once folded');
    });

test('a restore leaves the live instruction counter where it is', ()=>{
    const h = host();
    const layout = h.blockLayout();
    const block = h.block();
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    view.setUint32(layout.counter, 1234, true);
    const context = h.captureContext();
    view.setUint32(layout.counter, 5678, true);
    h.restoreContext(context);
    assert.equal(view.getUint32(layout.counter, true), 5678);
});

test('a context positions eip and esp', ()=>{
    const h = host();
    h.writeReg32('eip', 0x401000);
    h.writeReg32('esp', 0x80000);
    const context = h.captureContext();
    h.writeReg32('eip', 0);
    h.writeReg32('esp', 0);
    h.restoreContext(context);
    assert.equal(h.readReg32('eip'), 0x401000);
    assert.equal(h.readReg32('esp'), 0x80000);
});

/**
 * Writes a program and points the entry vector at it.
 *
 * @param {ReturnType<typeof host>} h @param {number} at @param {number[]} bytes
 */
function load(h, at, bytes){
    h.writePhysical(at, Uint8Array.from(bytes));
    const vector = new Uint8Array(4);
    new DataView(vector.buffer).setUint32(0, at, true);
    h.writePhysical(0x7000, vector);
}

test('the interpreter\'s retired instructions read back through instructionCount', ()=>{
    const h = host();
    // mov eax, 0; inc eax; inc eax; inc eax; hlt -- five instructions.
    load(h, 0x11000, [0xb8, 0, 0, 0, 0, 0x40, 0x40, 0x40, 0xf4]);
    assert.equal(h.runSlice(100), 5);
    assert.equal(h.instructionCount(), 5);

    // A count that only ever grew: the same host runs a loop and the total is
    // everything retired, not the last slice's worth.
    const loop = host();
    // mov ecx, 2000; dec ecx; jnz -3; hlt -- 1 + 2000*2 + 1 = 4002.
    load(loop, 0x12000, [0xb9, 0xd0, 0x07, 0, 0, 0x49, 0x75, 0xfd, 0xf4]);
    // To its halt, however many slices: an interpreted slice also ends on time.
    for (let slices = 0; !loop.halted() && slices < 1000; slices++)
    {
        loop.runSlice(1 << 16);
    }
    assert.equal(loop.instructionCount(), 4002);
});

for (const bits of [32, 64])
{
    test(`mapped interpreter slices keep their hooks and fault by whole address, ${bits}-bit`,
        async t=>{
            const run = await spaceRun();
            t.after(()=>run.close());
            /** @type {any} */
            let last = null;
            /** @type {any} */
            let previous = null;
            let changes = 0;
            let slices = 0;
            const interpret = bits === 64 ? engine.interpret64 : engine.interpret;
            const h = spaceHost({ run, bits, space: bits === 64 ? SPACE_64 : 2 ** 31,
                cork: { translate: false, wasmInterpreter: false }, engine: {
                    ...engine,
                    /** @param {any} state @param {number} budget @param {any} hooks */
                    [bits === 64 ? 'interpret64' : 'interpret'](state, budget, hooks){
                        if (state.frameAway !== last || hooks !== previous)
                        {
                            changes++;
                            last = state.frameAway;
                            previous = hooks;
                        }
                        slices++;
                        return interpret(state, budget, hooks);
                    } } });
            assert.ok(h.back(0x20000, 0x30000));
            if (bits === 64)
            {
                h.writePhysical(0x20000, Uint8Array.of(0xeb, 0xfe));
                h.writeReg64('rip', 0x20000n);
            }
            else
            {
                assert.ok(h.back(0, 0x10000));
                load(h, 0x20000, [0xeb, 0xfe]);
            }
            for (let turn = 0; turn < 16; turn++)
            {
                assert.equal(h.runSlice(1), 1);
            }
            assert.ok(slices >= 16);
            assert.equal(h.fault(), null);
            assert.equal(typeof last === 'function', bits === 32);
            assert.equal(changes, 1);
        });
}

test('a slice that interprets ends once it has taken its time, and the next goes on from there',
    ()=>{
        // Nothing translated: mov ecx, 1500000; dec ecx; jnz -3; hlt -- three million
        // instructions, interpreted, under one slice's budget of all of them, on
        // the host's own time slice.
        const h = host({ cork: { translate: false, sliceMs: undefined } });
        load(h, 0x12000, [0xb9, 0x60, 0xe3, 0x16, 0, 0x49, 0x75, 0xfd, 0xf4]);
        const total = 1 + 1_500_000 * 2 + 1;
        const first = h.runSlice(total);
        assert.ok(first < total, `the first slice ended early (${first})`);
        let slices = 1;
        while (!h.halted() && slices < 100_000)
        {
            h.runSlice(total);
            slices++;
        }
        assert.equal(h.halted(), true);
        assert.equal(h.instructionCount(), total, 'every instruction once, across the slices');
    });

test('an instruction no tier carries is an invalid-opcode fault, and the slice counts what ran',
    ()=>{
        // A fault the program's own handlers can take, as a processor raises
        // for an instruction it does not know, rather than the engine stopping.
        const h = host();
        // Four nops, then lar eax, [eax]: the model has no case for it.
        load(h, 0x11000, [0x90, 0x90, 0x90, 0x90, 0x0f, 0x02, 0x00, 0xf4]);
        h.runSlice(100);
        assert.equal(h.instructionCount(), 4, 'the four nops it ran, not the one it stopped on');
        const fault = h.fault();
        assert.equal(fault?.vector, 6, '#UD');
        assert.equal(fault?.eip, 0x11004, 'at the instruction');
        assert.deepEqual(h.corkDiagnostics().untiered?.length, 1, 'and named in the diagnostics');
    });

for (const wasmInterpreter of [false, true])
{
    test(`a call through a null pointer faults where nothing runs, and the range still reads, `
        + `on the ${wasmInterpreter ? 'wasm' : 'JavaScript'} tier`, ()=>{
        // noExecuteBelow alone leaves the range open to reads, but a call into
        // it slid through zeroes into the entry vector and ran it -- on the wasm
        // tier, through zeroes into whatever lay above.
        const h = host({ noExecuteBelow: 0x10000,
            cork: { wasmInterpreter } });
        // mov eax, [0x100]; xor ecx, ecx; call ecx -- at 0x20000.
        load(h, 0x20000, [0xa1, 0x00, 0x01, 0x00, 0x00, 0x31, 0xc9, 0xff, 0xd1, 0xf4]);
        h.writePhysical(0x100, Uint8Array.of(0x78, 0x56, 0x34, 0x12));
        for (let slices = 0; !h.halted() && slices < 1000; slices++)
        {
            h.runSlice(100);
        }
        assert.equal(h.readReg32('eax'), 0x12345678, 'the read below went through');
        const fault = h.fault();
        assert.equal(fault?.vector, 14, 'a page fault');
        assert.equal(fault?.eip, 0, 'at the address the call went to');
    });
}

test('a fold borrows disjoint frames in order and leaves the section on failure', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    backDisjoint(h, 0x40010000);
    const at = 0x4000fffe;
    h.writePhysical(at, Uint8Array.of(1, 2, 3, 4));
    const first = h.readPhysical(at, 2);
    const second = h.readPhysical(at + 2, 2);
    assert.notEqual(first.byteOffset + 2, second.byteOffset);
    assert.equal(h.contiguousPhysical(at, 4), null, 'no joined view of disjoint frames');
    const one = h.contiguousPhysical(at, 2);
    assert.equal(one.buffer, first.buffer);
    assert.equal(one.byteOffset, first.byteOffset);
    /** @type {import('../../../system/port.js').FoldBytes} */
    const fold = h.foldPhysical;
    assert.equal(fold(at, 4, (sum, offset, part)=>{
        const source = offset === 0 ? first : second;
        assert.equal(part.buffer, source.buffer);
        assert.equal(part.byteOffset, source.byteOffset);
        assert.equal(part.length, 2);
        return sum * 100 + part[0] * 10 + part[1];
    }, 0), 1234);
    assert.equal(fold(at, 0, ()=>assert.fail('empty read'), 7), 7);
    assert.throws(()=>fold(at, 4, ()=>{ throw new Error('interrupted'); }, 0), /interrupted/);
    assert.equal(fold(at, 4, (n, offset, bytes)=>n + bytes.length, 0), 4);
    /** @type {import('../../../system/port.js').FoldRuns} */
    const runs = h.foldRuns;
    const met = runs(at, 4, (/** @type {Uint8Array[]} */ list, offset, bytes, from = -1, length = 0)=>{
        const source = offset === 0 ? first : second;
        assert.equal(bytes.buffer, source.buffer);
        assert.deepEqual([bytes.byteOffset + from, length], [source.byteOffset, 2]);
        return [...list, bytes];
    }, []);
    assert.equal(met[0], met[1], 'one view of the whole memory, none made a piece');
    assert.equal(runs(at, 0, ()=>assert.fail('empty read'), 7), 7);
});

test('a range from the run writes across disjoint frames without a slice', async t=>{
    const run = await spaceRun();
    const h = spaceHost({ run });
    backDisjoint(h, 0x40010000);
    const at = 0x4000f800;
    const source = new Uint8Array(run.memory.buffer, run.place(8192), 8192);
    for (let i = 0; i < source.length; i++)
    {
        source[i] = i * 7 + 3;
    }
    h.writePhysical(at - 1, new Uint8Array(4098).fill(71));
    const slice = t.mock.method(source, 'subarray');
    bufferNow(run.memory);
    h.writePhysical(at, source, 9, 4096);
    assert.equal(slice.mock.callCount(), 0);
    assert.deepEqual(h.readPhysical(at, 4096, true), source.slice(9, 4105));
    assert.equal(h.readPhysical(at - 1, 1)[0], 71);
    assert.equal(h.readPhysical(at + 4096, 1)[0], 71);
    run.give(source.byteOffset);
});

test('bytes read into a buffer at an offset are the fold\'s, across disjoint frames, short'
    + ' pieces and long', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    backDisjoint(h, 0x40010000);
    const data = Uint8Array.from({ length: 0x900 }, (_, i)=>i * 7 + 3);
    for (const [at, length] of [[0x4000fffe, 4], [0x4000f800, 0x900], [0x40010010, 3]])
    {
        h.writePhysical(at, data.subarray(0, length));
        /** @type {Uint8Array} */
        const folded = h.foldPhysical(at, length, (/** @type {Uint8Array} */ out,
            /** @type {number} */ offset, /** @type {Uint8Array} */ part)=>
        {
            out.set(part, offset);
            return out;
        }, new Uint8Array(length));
        /** @type {import('../../../system/port.js').FoldRuns} */
        const runs = h.foldRuns;
        const placed = runs(at, length, (out, offset, bytes, from = -1, size = 0)=>{
            assert.equal(offset, out.length);
            return out.concat([...bytes.subarray(from, from + size)]);
        }, /** @type {number[]} */ ([]));
        assert.deepEqual(placed, [...folded]);
        const into = new Uint8Array(length + 10).fill(0xee);
        assert.equal(h.readInto(at, length, into, 5), length);
        assert.deepEqual([...into.subarray(5, 5 + length)], [...folded]);
        assert.deepEqual([...folded], [...data.subarray(0, length)]);
        assert.deepEqual([...into.subarray(0, 5), ...into.subarray(5 + length)],
            new Array(10).fill(0xee), 'nothing written beside them');
    }
});

test('readInto uses RAM directly even for a destination opened before growth', async t=>{
    const h = spaceHost({ run: await spaceRun() });
    const dest = 0x40000000;
    const source = dest + 0x10000;
    assert.ok(h.back(dest, source));
    const old = h.readPhysical(dest + 17, 8192);
    assert.ok(h.back(source + 0x10000, source + 0x20000));
    assert.ok(h.back(source, source + 0x10000));
    const current = h.readPhysical(dest + 17, old.length);
    assert.notEqual(old.buffer, current.buffer);
    let seed = 47;
    const random = ()=>seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    h.writePhysical(source, Uint8Array.from({ length: 0x20000 }, ()=>random() >>> 24));
    const outside = new Uint8Array(old.length);
    for (const into of [old, current])
    {
        const set = t.mock.method(into, 'set');
        for (let i = 0; i < 128; i++)
        {
            const at = random() % 32;
            const size = i < 3 ? [255, 256, 257][i] : random() % 8000;
            const from = source + 0x10000 - random() % 4096;
            outside.fill(0xee);
            into.fill(0xee);
            h.readInto(from, size, outside, at);
            h.readInto(from, size, into, at);
            assert.deepEqual(into, outside);
        }
        assert.equal(set.mock.callCount(), 0, 'no temporary source views');
    }
});

test('readInto copies into a place of the memory beside the RAM, as a graphics ring lies, with'
    + ' no view made', t=>{
    const h = host();
    const at = 0x11000;
    const bytes = Uint8Array.from({ length: 0x3000 }, (_, i)=>(i * 7 + 3) & 0xff);
    h.writePhysical(at, bytes);
    const memory = h.wasmMemory();
    // Past the RAM, at the memory's end: a place the RAM's view does not reach.
    const into = new Uint8Array(memory.buffer, memory.buffer.byteLength - 0x8000, 0x4000);
    assert.ok(into.byteOffset >= MEMORY, 'beside the RAM, not in it');
    const set = t.mock.method(into, 'set');
    h.readInto(at, 0x3000, into, 0x100);
    assert.deepEqual([...into.subarray(0x100, 0x3100)], [...bytes]);
    assert.equal(set.mock.callCount(), 0, 'no view of the RAM made for the copy');
});

test('readInto copies within the memory into a place of it seen through another of its buffers',
    async t=>{
        const run = await spaceRun();
        const h = spaceHost({ run });
        const source = 0x40000000;
        assert.ok(h.back(source, source + 0x10000));
        const bytes = Uint8Array.from({ length: 0x3000 }, (_, i)=>(i * 7 + 3) & 0xff);
        h.writePhysical(source, bytes);
        // The memory asked how long it is answers with another object, and again after.
        const at = run.place(0x4000);
        const into = new Uint8Array(bufferNow(run.memory), at, 0x4000);
        bufferNow(run.memory);
        assert.notEqual(into.buffer, run.memory.buffer);
        const set = t.mock.method(into, 'set');
        h.readInto(source, bytes.length, into, 0x100);
        assert.deepEqual([...into.subarray(0x100, 0x3100)], [...bytes]);
        assert.equal(set.mock.callCount(), 0, 'no view of the RAM made for the copy');
        run.give(at);
    });

test('readInto across frames into the run\'s memory is the program\'s bytes, wherever the source'
    + ' and the destination begin in a dword', async()=>{
    const run = await spaceRun();
    const h = spaceHost({ run });
    const line = 0x40010000;
    backDisjoint(h, line);
    const data = Uint8Array.from({ length: 0x200 }, (_, i)=>(i * 7 + 3) & 0xff);
    h.writePhysical(line - 0x100, data);
    const place = run.place(0x200);
    const into = new Uint8Array(run.memory.buffer, place, 0x200);
    for (let before = 0; before < 8; before++)
    {
        for (let to = 0; to < 4; to++)
        {
            for (const length of [21, 22, 23, 24, 0x80])
            {
                into.fill(0xee);
                const from = 0x100 - 16 + before;
                h.readInto(line - 0x100 + from, length, into, 8 + to);
                const wanted = new Uint8Array(0x200).fill(0xee);
                wanted.set(data.subarray(from, from + length), 8 + to);
                assert.deepEqual([...into], [...wanted],
                    `${16 - before} bytes before the line, ${length} to ${to} past a dword`);
            }
        }
    }
    run.give(place);
});

test('a short read into overlapping RAM preserves the source bytes', ()=>{
    const h = host();
    const at = 0x11000;
    h.writePhysical(at, Uint8Array.of(1, 2, 3, 4));
    const into = h.readPhysical(at, 4);
    h.readInto(at, 3, into, 1);
    assert.deepEqual([...into], [1, 1, 2, 3]);
});

// A reader holds a frame's delta while the space's layout epoch is unchanged (Cellar's
// docs/frames.md): a page the program closes or opens changes its frame's CHECK, and the
// epoch moves.
test('a page closed or opened in a backed frame of a space moves the layout epoch', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.equal(h.back(0x40000000, 0x40010000), true);
    const frames = /** @type {NonNullable<ReturnType<typeof h.frames>>} */ (h.frames());
    const before = frames.layoutEpoch();
    assert.equal(before % 2, 0, 'no edit under way');
    assert.equal(h.pageAccess(0x40001000, 0x1000, false), true);
    const table = new Int32Array(h.wasmMemory().buffer, h.framesAt(), 0x8000);
    assert.notEqual(frameBits(table, 0x4000) & FRAME_CHECK, 0, 'the frame says to check');
    const closed = frames.layoutEpoch();
    assert.notEqual(closed, before, 'a reader holding the delta reads it again');
    assert.equal(h.pageAccess(0x40001000, 0x1000, true), true);
    assert.equal(frameBits(table, 0x4000) & FRAME_CHECK, 0, 'open again');
    assert.notEqual(frames.layoutEpoch(), closed, 'and the epoch moves again');
});

test('physical snapshots stay independent within and across frames', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    backDisjoint(h, 0x40010000);
    const at = 0x4000fffe;
    h.writePhysical(at, Uint8Array.of(1, 2, 3, 4));
    const first = h.readPhysical(at, 2, true);
    const both = h.readPhysical(at, 4, true);
    h.writePhysical(at, new Uint8Array(4));
    assert.deepEqual([...first], [1, 2]);
    assert.deepEqual([...both], [1, 2, 3, 4]);
});

for (const [tier, cork] of /** @type {[string, any][]} */ ([
    ['JavaScript', { wasmInterpreter: false }],
    ['wasm', { wasmInterpreter: true }],
    ['translated', {}],
]))
{
    test(`a space larger than the RAM backs what the guest is given with frames of the RAM, on`
        + ` the ${tier} tier: a loop stores and reads there, past the RAM; a frame not backed`
        + ` faults; the RAM's frames run out`, async()=>{
        const h = spaceHost({ run: await spaceRun(), cork });
        // mov ebx, 0x40000000; mov ecx, 400000;
        // L: mov [ebx+0x100], ecx; mov eax, [ebx+0x100]; dec ecx; jnz L;
        // mov eax, 0x11223344; mov [ebx+0xfffe], eax; mov edx, [ebx+0xfffe];
        // mov [ebx+0x20000], eax; hlt - the store in the third frame must fault.
        backDisjoint(h, 0x40010000);
        // The code's frame and the entry vector's declared before the host writes
        // them, as every region is.
        assert.equal(h.back(0x20000, 0x30000), true);
        assert.equal(h.back(0, 0x10000), true);
        load(h, 0x20000, [0xbb, 0, 0, 0, 0x40, 0xb9, 0x80, 0x1a, 0x06, 0,
            0x89, 0x8b, 0, 1, 0, 0, 0x8b, 0x83, 0, 1, 0, 0, 0x49, 0x75, 0xf1,
            0xb8, 0x44, 0x33, 0x22, 0x11, 0x89, 0x83, 0xfe, 0xff, 0, 0, 0x8b, 0x93, 0xfe, 0xff,
            0, 0, 0x89, 0x83, 0, 0, 2, 0, 0xf4]);
        // Slices of the scheduler's quantum, as a loader's, until the store faults.
        for (let slice = 0; slice < 100 && h.fault() === null; slice++)
        {
            h.runSlice(100_000);
        }
        assert.deepEqual([...h.readPhysical(0x40000100, 4)], [1, 0, 0, 0],
            'what the loop stored last');
        assert.equal(h.readReg32('ecx'), 0);
        if (tier === 'translated')
        {
            assert.ok(h.cork().counters().translatedShare > 0.9,
                `translated share ${h.cork().counters().translatedShare}`);
        }
        assert.equal(h.readReg32('edx') >>> 0, 0x11223344, 'the dword across the seam read back');
        assert.deepEqual([...h.readPhysical(0x4000fffe, 4)], [0x44, 0x33, 0x22, 0x11]);
        const fault = h.fault();
        assert.equal(fault?.vector, 14, 'the store past the backed frames faulted');
        assert.equal(fault?.address, 0x40020000);
        assert.ok(h.wasmMemory().buffer.byteLength < SPACE_RAM,
            `the memory as long as the frames given: ${h.wasmMemory().buffer.byteLength}`);
        assert.equal(h.back(0x50000000, 0x50000000 + SPACE_RAM), false, 'no frame left for it');
    });
}

// The null range's frame carries CHECK (`checkFrames`), so a read the translator leaves
// untested faults there too, one that ran warm before it included.
for (const [tier, cork] of /** @type {[string, any][]} */ ([
    ['JavaScript', { wasmInterpreter: false }],
    ['wasm', { wasmInterpreter: true }],
    ['translated, reads tested', { checkReads: true, wasmInterpreter: true }],
]))
{
    test(`a read of the null range faults with its address, on the ${tier} tier`, ()=>{
        const h = host({ closedBelow: 0x10000, cork });
        // xor ebx, ebx; mov eax, [ebx+0x54]; hlt -- at 0x20000.
        load(h, 0x20000, [0x31, 0xdb, 0x8b, 0x43, 0x54, 0xf4]);
        h.runSlice(100);
        const fault = h.fault();
        assert.equal(fault?.vector, 14, 'the read faulted');
        assert.equal(fault?.address, 0x54);
        assert.equal(fault?.errorCode, 0, 'as a read');
        assert.equal(fault?.eip, 0x20002, 'at the read');
    });

    test(`a warm read of the null range faults with its address, on the ${tier} tier`,
        async()=>{
            const h = host({ closedBelow: 0x10000, cork });
            // mov ebx, 0x30000; mov ecx, 3000; L: mov eax, [ebx+0x54]; dec ecx; jnz L;
            // xor ebx, ebx; jmp L -- at 0x20000: the read runs warm off a pointer, then
            // the same instruction reads through NULL, as a JIT's field read with no null
            // test of its own does (the .NET runtime's NullReferenceException).
            load(h, 0x20000, [0xbb, 0, 0, 0x03, 0, 0xb9, 0xb8, 0x0b, 0, 0,
                0x8b, 0x43, 0x54, 0x49, 0x75, 0xfa, 0x31, 0xdb, 0xeb, 0xf6, 0xf4]);
            for (let slices = 0; !h.halted() && slices < 10_000; slices++)
            {
                h.runSlice(1000);
                await h.cork().translatePending();
            }
            assert.equal(h.readReg32('ecx'), 0, 'every warm round ran, and no more');
            const fault = h.fault();
            assert.equal(fault?.vector, 14, 'the read faulted');
            assert.equal(fault?.address, 0x54);
            assert.equal(fault?.errorCode, 0, 'as a read');
            assert.equal(fault?.eip, 0x2000a, 'at the read');
        });
}

// An entry without CHECK means every page of its frame is readable (`roadmap/mmu.md`): a page
// the program closed inside a frame that is mapped raises CHECK on the frame, so a read the
// translator leaves untested still faults there, warm or not.
for (const [tier, cork] of /** @type {[string, any][]} */ ([
    ['JavaScript', { wasmInterpreter: false }],
    ['wasm', { wasmInterpreter: true }],
    ['translated', {}],
]))
{
    test(`a warm read of a page the program closed in a mapped frame faults, on the ${tier} tier`,
        async()=>{
            const h = host({ cork });
            assert.equal(h.pageAccess(0x50000, 0x1000, false), true);
            // mov ebx, 0x30000; mov ecx, 3000; L: mov eax, [ebx+0x54]; dec ecx; jnz L;
            // mov ebx, 0x50000; jmp L; hlt -- warm on an open page, then the closed one.
            load(h, 0x20000, [0xbb, 0, 0, 0x03, 0, 0xb9, 0xb8, 0x0b, 0, 0,
                0x8b, 0x43, 0x54, 0x49, 0x75, 0xfa, 0xbb, 0, 0, 0x05, 0, 0xeb, 0xf3, 0xf4]);
            for (let slices = 0; !h.halted() && h.fault() === null && slices < 10_000; slices++)
            {
                h.runSlice(1000);
                await h.cork().translatePending();
            }
            const fault = h.fault();
            assert.equal(fault?.vector, 14, 'the read faulted');
            assert.equal(fault?.address, 0x50054);
            assert.equal(fault?.errorCode, 0, 'as a read');
            assert.equal(fault?.eip, 0x2000a, 'at the read');
            assert.equal(h.pageAccess(0x50000, 0x1000, true), true);
            assert.equal(h.readU32(0x50054), 0, 'open again, it reads');
        });
}

// Every region is declared, and backed, before the host writes into it: a write into
// a frame no region holds is a region nobody declared. Zeroes are the exception - a
// frame not backed is zero when it is given - and leave the frame unbacked.
// The engine keeps every page once touched, so one given back is taken before a new one.
test('a space takes the RAM\'s frames given back before any never touched', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.equal(h.back(0x30000000, 0x30080000), true);
    assert.equal(h.back(0x40000000, 0x40020000), true);
    h.unback(0x30000000, 0x30080000);
    h.frames().settle();
    const free = h.framesFigures().pages.touchedFree;
    assert.ok(free >= 8, `${free} given back`);
    assert.equal(h.back(0x60000000, 0x60080000), true);
    assert.equal(h.framesFigures().pages.touchedFree, free - 8);
});

// A range that grows (a heap's commit after commit, a stack, an image's sections) goes on in
// the RAM's frames after its own where they are free: a span over its frames is one run,
// read and written in place, not frames apart a reader joins into a copy.
test('a space grows a range into the frames of the RAM after its own where they are free,'
    + ' and into a run of its own where they are not', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.equal(h.back(0x40000000, 0x40020000), true);
    assert.equal(h.back(0x40020000, 0x40030000), true);
    assert.equal(h.placed(0x40020000), h.placed(0x40000000) + 0x20000, 'after its own');
    const run = h.contiguousPhysical(0x4000ffff, 0x10002);
    assert.equal(run.length, 0x10002);
    h.writeU32Data(0x40010000, 0x12345678);
    assert.equal(run[1], 0x78, 'a direct view across three frames');
    // Another range takes the frames after it: the next growth is a run of its own.
    assert.equal(h.back(0x50000000, 0x50010000), true);
    assert.equal(h.back(0x40030000, 0x40050000), true);
    assert.equal(h.placed(0x40040000), h.placed(0x40030000) + 0x10000, 'one run');
});

test('a space larger than the RAM refuses a host write into a frame not backed, and zeroes'
    + ' there hold nothing', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.throws(()=>h.writePhysical(0x40000000, Uint8Array.of(1)), /no region holds/);
    assert.throws(()=>h.writeData(0x40000000, Uint8Array.of(1)), /no region holds/);
    assert.throws(()=>h.writeU32Data(0x40000000, 1), /no region holds/);
    assert.throws(()=>h.fillData(0x40000000, 7, 16), /no region holds/);
    assert.equal(h.back(0x40010000, 0x40020000), true);
    h.writePhysical(0x4001fff0, new Uint8Array(16).fill(9));
    h.fillData(0x3fff0000, 0, 0x30000);
    assert.throws(()=>h.writePhysical(0x40000000, Uint8Array.of(1)), /no region holds/,
        'zeroes gave no frame');
    assert.deepEqual([...h.readPhysical(0x4001fff0, 4)], [0, 0, 0, 0], 'the backed one zeroed');
});

// What a program commits has its pages at their first access (`COMMITS`), and every reader has
// to ask for them: one that went by the frame's place alone would read another's bytes.
/** @type {Record<string, (h: any, at: number) => Promise<any> | any>} */
const UNTOUCHED = {
    'a snapshot': (h, at)=>[...h.readPhysical(at - 40, 80, true)],
    'a view': (h, at)=>[...h.readPhysical(at + 8, 80)],
    'a read into a buffer': (h, at)=>{
        const into = new Uint8Array(80).fill(0xee);
        return [h.readInto(at - 40, 80, into, 0), ...into];
    },
    'a fold': (h, at)=>{
        /** @type {number[]} */
        const taken = [];
        h.foldPhysical(at - 40, 80, (/** @type {any} */ _, /** @type {number} */ offset,
            /** @type {Uint8Array} */ bytes)=>
        {
            taken.push(offset, ...bytes);
        }, null);
        return taken;
    },
    'a run read in place': (h, at)=>[...h.contiguousPhysical(at + 8, 80)],
    'a write beside it': (h, at)=>{
        h.writePhysical(at - 2, Uint8Array.of(1, 2, 3, 4));
        return [...h.readPhysical(at - 40, 80, true)];
    },
    'a fill beside it': (h, at)=>{
        h.fillData(at - 2, 7, 4);
        return [...h.readPhysical(at - 40, 80, true)];
    },
    'a stack named over it': (h, at)=>[h.pinRange(at - FRAME, at + FRAME),
        ...h.readPhysical(at - 40, 80, true)],
    'a run held for a mixer': (h, at)=>{
        const held = h.pinRun(at, at + FRAME);
        const place = h.placed(at);
        return [held, ...h.ramView(place + 80, true).subarray(place, place + 80)];
    },
    // mov eax, [ebx - 2]; hlt
    'a load over the edge': (h, at)=>runOver(h, at, [0x8b, 0x43, 0xfe, 0xf4]),
    // fld qword [ebx - 4]; fstp qword [ebx + 64]; mov eax, [ebx + 68]; hlt
    'an x87 load over the edge': (h, at)=>runOver(h, at,
        [0xdd, 0x43, 0xfc, 0xdd, 0x5b, 0x40, 0x8b, 0x43, 0x44, 0xf4]),
    // lea esi, [ebx - 64]; lea edi, [ebx + 256]; mov ecx, 32; rep movsd; mov eax, [ebx + 380]; hlt
    'a string copied over the edge': (h, at)=>runOver(h, at, [0x8d, 0x73, 0xc0, 0x8d, 0xbb,
        0, 1, 0, 0, 0xb9, 32, 0, 0, 0, 0xf3, 0xa5, 0x8b, 0x83, 0x7c, 1, 0, 0, 0xf4]),
    // lea esp, [ebx + 4]; pop eax; push eax; push eax; push eax; pop eax; hlt
    'a stack popped over the edge': (h, at)=>runOver(h, at,
        [0x8d, 0x63, 0x04, 0x58, 0x50, 0x50, 0x50, 0x58, 0xf4]),
};
const FRAME = 0x10000;
/** Runs `code` with ebx at `at`, warm on frames of its own first. @param {any} h
 * @param {number} at @param {number[]} code */
async function runOver(h, at, code){
    const [codeAt, warm] = [0x400000, 0x480000];
    h.back(codeAt, codeAt + FRAME);
    h.back(warm - FRAME, warm + FRAME);
    h.writePhysical(codeAt, Uint8Array.from(code));
    const go = (/** @type {number} */ ebx)=>{
        h.writeReg32('eax', 0x5a5a5a5a);
        h.writeReg32('ebx', ebx);
        h.writeReg32('eip', codeAt);
        h.runSlice(1000);
        assert.equal(h.fault(), null);
    };
    for (let k = 0; k < 4; k++)
    {
        go(warm);
        await h.cork().translatePending?.();
    }
    go(at);
    return [h.readReg32('eax'), ...h.readPhysical(at - 128, 640, true)];
}

for (const [reader, read] of Object.entries(UNTOUCHED))
{
    test(`frames committed and never touched read as zeros by ${reader}`, async()=>{
        for (const cork of [{ wasmInterpreter: false, translate: false },
            { wasmInterpreter: true, wasmInterpreterAfter: 0, hotThreshold: 1e9 },
            { hotThreshold: 1 }])
        {
            /** @type {any[]} */
            const answers = [];
            for (const caller of [undefined, 'virtual'])
            {
                const h = spaceHost({ run: await spaceRun(), pageFile: testPageFile(),
                    cork: { ...cork, pagesAtTouch: true } });
                // Another's bytes in the pages given next.
                assert.equal(h.back(0x20000000, 0x20100000), true);
                h.writePhysical(0x20000000, new Uint8Array(0x100000).fill(0xcc));
                h.unback(0x20000000, 0x20100000);
                h.frames().settle();
                const at = 0x40010000;
                assert.equal(h.back(at - FRAME, at + FRAME, caller), true);
                const table = new Int32Array(h.wasmMemory().buffer, h.framesAt(), 0x8000);
                assert.equal((frameBits(table, at / FRAME) & FRAME_OUT) !== 0,
                    caller !== undefined, 'whether its page is still to come');
                const answer = [await read(h, at)].flat();
                assert.ok(!answer.some(one=>(one & 0xff) === 0xcc), `another's: ${answer}`);
                answers.push(answer);
            }
            assert.deepEqual(answers[1], answers[0], JSON.stringify(cork));
        }
    });
}

// The process's state page and tables are a run of the RAM's frames, as anything else
// is (owner, 2026-12-04), so another process's RAM may be the same memory, and the
// memory is as long as the frames given. Nothing of the engine's is in the guest's space.
test('a space keeps the engine\'s state in a run of the RAM\'s frames, none of it in the'
    + ' guest\'s space, the memory as long as what was given', async()=>{
    const h = spaceHost({ executors: 2, run: await spaceRun() });
    const layout = h.stateLayout();
    const slot = h.slotAt();
    assert.ok(slot >= 0x10000 && slot % 0x10000 === 0 && layout.regs === slot,
        `state at ${layout.regs}`);
    const length = h.wasmMemory().buffer.byteLength;
    assert.ok(length < SPACE_RAM / 2, `the memory holds the tables, not the RAM: ${length}`);
    assert.throws(()=>h.writePhysical(0x1000, Uint8Array.of(1)), /no region holds/,
        'the guest\'s first frame is no one\'s until it is given');
    assert.equal(h.back(0, 0x10000), true);
    assert.ok(h.placed(0x1000) >= length + 0x1000, 'a page past the tables');
    assert.ok(h.wasmMemory().buffer.byteLength >= h.placed(0x1000) + 0xf000, 'grown to it');
    // mov eax, 7; hlt - on the state past the RAM.
    assert.equal(h.back(0x20000, 0x30000), true);
    load(h, 0x20000, [0xb8, 7, 0, 0, 0, 0xf4]);
    h.runSlice(100);
    assert.equal(h.readReg32('eax'), 7);
});

// A frame given over the closed low range (`closedBelow`, the null pointer's) opens
// none of it: a store through NULL faults whatever else the frame holds.
test('a space\'s frame given below closedBelow keeps that range closed', async()=>{
    const h = spaceHost({ closedBelow: 0x10000, run: await spaceRun() });
    assert.equal(h.back(0, 0x30000), true);
    // xor eax, eax; mov [eax+0x28], eax; hlt
    load(h, 0x20000, [0x31, 0xc0, 0x89, 0x40, 0x28, 0xf4]);
    h.runSlice(100);
    assert.equal(h.fault()?.vector, 14, 'the store through NULL faulted');
    assert.equal(h.fault()?.address, 0x28);
});

// A frame the guest holds no longer goes back to the run's pages: unmapped at once, its
// page given back once quiet, given again only zeroed, and counted off what the guest was
// given.
test('a space larger than the RAM gives a frame back, and backs it again zeroed', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.equal(h.back(0x40000000, 0x40010000), true);
    const frame = h.placed(0x40000000) >>> 16;
    h.writePhysical(0x40000100, Uint8Array.of(7));
    const given = h.ramGiven().given;
    const free = h.framesFree();
    // Only whole frames: a range short of one at either end gives nothing.
    h.unback(0x40000001, 0x40010000);
    h.unback(0x40000000, 0x4000ffff);
    assert.equal(h.placed(0x40000000) >>> 16, frame, 'kept');
    h.unback(0x40000000, 0x40010000);
    assert.equal(h.ramGiven().given, given - 0x10000);
    assert.throws(()=>h.writePhysical(0x40000100, Uint8Array.of(1)), /no region holds/);
    h.frames().settle();
    assert.equal(h.framesFree(), free + 1, 'its page given back');
    assert.equal(h.back(0x50000000, 0x50010000), true);
    assert.deepEqual([...h.readPhysical(0x50000100, 1)], [0], 'zeroed as it was given again');
});

// The space's frames are Cellar's: a frame put out to the page file comes back on its
// next access, the host's or the program's, on every tier, its bytes as they were.
for (const tier of ['JavaScript', 'wasm', 'translated'])
{
    test(`a frame paged out comes back on its next access, on the ${tier} tier`, async()=>{
        const pageFile = testPageFile();
        const h = spaceHost({ pageFile, run: await spaceRun(), cork: {
            wasmInterpreter: tier !== 'JavaScript',
            hotThreshold: tier === 'translated' ? 1 : 1e9 } });
        assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
        assert.equal(h.back(0x40000000, 0x40010000), true);
        h.writePhysical(0x40000008, Uint8Array.of(0x5a));
        const frames = h.frames();
        frames.evictNow(0x40000000, 0x10000);
        frames.settle();
        assert.equal(pageFile.out.size, 1, 'put out');
        // mov eax, [0x40000008]; L: dec ecx; jnz L; hlt - the read, then a loop to get hot.
        h.writePhysical(0x20000, Uint8Array.of(0xa1, 0x08, 0, 0, 0x40, 0xb9, 0x40, 0, 0, 0,
            0x49, 0x75, 0xfd, 0xf4));
        h.writeReg32('eip', 0x20000);
        for (let turns = 0; turns < 100 && !h.halted(); turns++)
        {
            h.runSlice(1000);
            await h.cork().translatePending();
        }
        assert.equal(h.fault(), null, 'no fault reached the program');
        assert.equal(h.readReg32('eax') & 0xff, 0x5a, 'the program read it back');
        frames.evictNow(0x40000000, 0x10000);
        frames.settle();
        assert.deepEqual([...h.readPhysical(0x40000008, 1)], [0x5a], 'and the host');
    });
}

/**
 * A source of frames for a test: frame `f`'s bytes all `f & 0xff`, its frames clean but
 * those `writable` names, each fill counted by frame. `later` frames answer 'later' until
 * their `wait` is called.
 *
 * @param {{ writable?: number[], later?: number[] }} [options]
 */
function testSource({ writable = [], later = [] } = {}){
    /** @type {Map<number, number>} */
    const fills = new Map();
    const waiting = new Set(later);
    return {
        fills,
        fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
            if (waiting.has(frame))
            {
                return /** @type {const} */ ('later');
            }
            fills.set(frame, (fills.get(frame) ?? 0) + 1);
            bytes.fill(frame & 0xff);
            return true;
        },
        writable: (/** @type {number} */ frame)=>writable.includes(frame),
        wait: (/** @type {number} */ frame)=>waiting.delete(frame),
    };
}

// A fault answers for the instant it finished. Let another opening evict the run
// before the reader takes its delta, even while the old pages wait for quiet.
for (const bits of [32, 64])
{
    for (const race of ['object', 'target', 'host'])
    {
        test(`eviction after a successful fault on the ${race} read, ${bits}-bit`, async()=>{
            const { Worker } = await import('node:worker_threads');
            const run = await spaceRun();
            const pageFile = testPageFile();
            const h = spaceHost({ run, pageFile, ...bits === 64 ? { bits, space: SPACE_64 } : {} });
            const object = bits === 64 ? DATA_64 : 0x40000000;
            const table = object + 0x10000;
            const first = object / 0x10000;
            const frames = h.frames();
            const target = 0x20080;
            let ready = false;
            const source = {
                writable: (/** @type {number} */ frame)=>frame === first,
                fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
                    bytes.fill(0);
                    if (frame !== first && !ready)
                    {
                        return /** @type {const} */ ('later');
                    }
                    new DataView(bytes.buffer, bytes.byteOffset).setBigUint64(
                        frame === first ? 0 : 0x1c, BigInt(frame === first ? table : target), true);
                    return true;
                },
                wait: ()=>{
                    ready = true;
                    return true;
                },
            };
            assert.equal(h.back(0x20000, 0x40000), true);
            // mov edx,[ecx]; call [edx+0x1c] (a qword pointer in long mode)
            h.writePhysical(0x20000, Uint8Array.of(...bits === 64 ? [0x48] : [],
                0x8b, 0x11, 0xff, 0x52, 0x1c));
            h.writePhysical(target, Uint8Array.of(0xb8, 42, 0, 0, 0, 0xf4));
            assert.equal(h.source(object, object + 0x20000, source), true);
            assert.equal(frames.pin(object, 0x20000), 'later');
            ready = true;
            assert.equal(frames.pin(object, 0x20000), 'ok');
            frames.release(object, 0x20000);
            assert.equal(frames.evictNow(object, 0x20000), 2);
            assert.equal(pageFile.out.size, 1);
            ready = false;
            const signal = new Int32Array(new SharedArrayBuffer(4));
            const worker = new Worker(`
                const { workerData: { memory, signal, object } } = require('node:worker_threads');
                const { openMemory, openFrames } = require('@bottlify/cellar');
                const { pages } = openMemory(memory);
                const peer = openFrames({ pages, space: 0, pageFile: { evict: ()=>false } });
                Atomics.wait(signal, 0, 0, 5000);
                const count = peer.evictNow(object, 0x20000);
                Atomics.store(signal, 0, 2 + count);
                Atomics.notify(signal, 0);
            `, { eval: true, workerData: { memory: run.memory, signal, object } });
            try
            {
                const fault = frames.fault;
                const peerMarks = ()=>Atomics.wait(signal, 0, 1, 5000);
                frames.fault = (/** @type {number} */ frame)=>{
                    const answer = fault(frame);
                    if (frame === first + (race === 'object' ? 0 : 1) && answer === 'ok')
                    {
                        frames.fault = fault;
                        Atomics.store(signal, 0, 1);
                        Atomics.notify(signal, 0);
                        peerMarks();
                    }
                    return answer;
                };
                if (race === 'host')
                {
                    assert.equal(h.readByte(table + 0x1c), target & 0xff);
                }
                else
                {
                    if (bits === 64)
                    {
                        h.writeReg64('rcx', BigInt(object));
                        h.writeReg64('rsp', 0x40000n);
                        h.writeReg64('rip', 0x20000n);
                    }
                    else
                    {
                        h.writeReg32('ecx', object);
                        h.writeReg32('esp', 0x40000);
                        h.writeReg32('eip', 0x20000);
                    }
                    h.runSlice(100);
                    const seen = bits === 64 ? Number(h.readReg64('rdx'))
                        : h.readReg32('edx') >>> 0;
                    assert.equal(seen, table);
                    assert.equal(h.readReg32('eax'), 42);
                    assert.equal(h.fault(), null);
                }
                assert.ok(Atomics.load(signal, 0) > 2, 'the peer evicted the frame');
                assert.ok(frames.figures().fillLater >= 2);
                assert.equal(h.readU32(table + 0x1c), target);
            }
            finally
            {
                await worker.terminate();
            }
        });
    }
}

// A range backed by a source - an image mapped from its file - is read a frame at a time as
// it is touched, never before; a clean frame let go of is filled again, one the host or the
// program made its own is kept through the page file.
test('a source\'s frame is filled when first touched, and an untouched one never', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    const source = testSource();
    assert.equal(h.source(0x40000000, 0x40040000, source), true);
    assert.equal(source.fills.size, 0, 'nothing read as it is mapped');
    assert.deepEqual([...h.readPhysical(0x40020010, 2)], [0x02, 0x02]);
    assert.deepEqual([...source.fills], [[0x4002, 1]], 'the frame touched alone');
    assert.equal(h.source(0x40030000, 0x40050000, testSource()), false,
        'a range with a frame backed already is refused');
});

test('a clean frame of a source let go of is filled again, one written is kept as its own',
    async()=>{
        const pageFile = testPageFile();
        const h = spaceHost({ pageFile, run: await spaceRun() });
        const source = testSource({ writable: [0x4001] });
        assert.equal(h.source(0x40000000, 0x40030000, source), true);
        h.readPhysical(0x40000000, 1);
        h.readPhysical(0x40010000, 1);
        h.writePhysical(0x40020008, Uint8Array.of(0x5a));
        const frames = h.frames();
        frames.evictNow(0x40000000, 0x30000);
        frames.settle();
        assert.deepEqual([...pageFile.out.keys()].length, 2,
            'the writable frame and the one the host wrote put out, the clean one dropped');
        assert.deepEqual([...h.readPhysical(0x40000000, 1), ...h.readPhysical(0x40020008, 1),
            ...h.readPhysical(0x40020009, 1)], [0x00, 0x5a, 0x02], 'each as it was left');
        assert.deepEqual([...source.fills], [[0x4000, 2], [0x4001, 1], [0x4002, 1]],
            'only the clean frame filled again');
    });

// A graphics worker reads a lent range where it lies: a frame on the disk was refused a hold, the
// range not lent, and the worker found it nowhere and drew zeros.
test('pages of a frame on the disk are held for their reader, brought back, though another thread'
    + ' is at one just then', async()=>{
    const pageFile = testPageFile();
    const h = spaceHost({ pageFile, run: await spaceRun() });
    assert.equal(h.back(0x40000000, 0x40020000), true);
    [0x50, 0x51].forEach((byte, k)=>h.writePhysical(0x40000000 + k * 0x10000,
        Uint8Array.of(byte)));
    const frames = h.frames();
    frames.evictNow(0x40000000, 0x20000);
    frames.settle();
    assert.equal(pageFile.out.size, 2);
    // What Cellar answers while another thread puts the frame out or no page is ready yet.
    const { pinFrames } = frames;
    let asked = 0;
    frames.pinFrames = (/** @type {[number, number]} */ ...range)=>(asked++ === 1 ? 'later'
        : pinFrames(...range));
    assert.equal(h.holdPages(0x40000000, 0x20000, true), true);
    frames.pinFrames = pinFrames;
    assert.ok(asked > 32, `${asked} asks: a pin a page, and one again`);
    const written = pageFile.out.size;
    assert.equal(frames.evictNow(0x40000000, 0x20000), 0, 'held, none goes');
    frames.settle();
    assert.equal(pageFile.out.size, written);
    assert.deepEqual([0, 1].map(k=>h.readPhysical(0x40000000 + k * 0x10000,
        1)[0]), [0x50, 0x51]);
    assert.equal(h.holdPages(0x40000000, 0x20000, false), true);
    assert.equal(frames.evictNow(0x40000000, 0x20000), 2, 'let go of, both may');
    frames.settle();
});

// A frame with no page (on the disk, or its contents let go of) looks as one at home; its home
// another's, it comes elsewhere: closed for the reader, it must be known for held there too, or
// nobody opens it and the program's next store there is an access violation.
for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: a page that comes away from its home for a reader is open to the program`
        + ' after', async()=>{
        const run = await createMemory({ memory: { hot: 2 ** 29, window: 2 ** 31 } });
        const h = spaceHost({ run, memorySize: 2 ** 29,
            ...bits === 64 ? { bits, space: 2 ** 33 } : {} });
        const [code, data] = [0x50000, 0x1000000];
        assert.equal(h.back(code, code + 0x10000), true);
        // mov edi, DATA; mov dword [edi], 0x1234; hlt
        h.writePhysical(code, Uint8Array.of(0xbf, 0, 0, 0, 1, 0xc7, 0x07, 0x34, 0x12, 0, 0, 0xf4));
        const { pages } = /** @type {any} */ (run);
        const home = pages.takeHome(pages.homesAt + data / 0x10000);
        assert.ok(home !== null, 'its home is another\'s');
        pages.placed(home.page);
        assert.equal(h.back(data, data + 0x20000), true);
        assert.ok(h.frames().discard(data, 0x20000) > 0);
        h.frames().settle();
        const held = h.holdPages(data, 0x20000, true);
        h.holdPages(data, 0x20000, false);
        assert.equal(held, true);
        h.writeReg32('eip', code);
        h.runSlice(1000);
        assert.equal(h.fault(), null);
        assert.deepEqual([...h.readPhysical(data, 2)], [0x34, 0x12]);
        // The frame beside it, at its home, was let go of with it: no page of either stays pinned.
        assert.equal(h.frames().release(data, 0x1000), false);
        assert.equal(h.frames().release(data + 0x10000, 0x1000), false);
        // Pinned, a frame given back stayed as it was, and the next block found its bytes.
        h.unback(data, data + 0x20000);
        h.frames().settle();
        assert.equal(h.back(data, data + 0x20000), true);
        assert.deepEqual([...h.readPhysical(data, 2)], [0, 0]);
    });
}

// A program's write to a clean page is its own only once it made the page writable
// (VirtualProtect, `own`): before, the page is the file's, filled again as it was.
test('a program\'s write to a source\'s frame survives its going out once the frame is owned',
    async()=>{
        const pageFile = testPageFile();
        const h = spaceHost({ pageFile, run: await spaceRun() });
        assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
        // mov byte [0x40000008], 0x77; hlt
        h.writePhysical(0x20000, Uint8Array.of(0xc6, 0x05, 0x08, 0, 0, 0x40, 0x77, 0xf4));
        const store = ()=>{
            h.writeReg32('eip', 0x20000);
            h.runSlice(1000);
            assert.equal(h.halted(), true);
            assert.equal(h.fault(), null);
            h.frames().evictNow(0x40000000, 0x10000);
            h.frames().settle();
            return h.readPhysical(0x40000008, 1)[0];
        };
        assert.equal(h.source(0x40000000, 0x40010000, testSource()), true);
        assert.equal(store(), 0x00, 'a clean frame goes back to its source\'s bytes');
        h.own(0x40000000, 0x40001000);
        assert.equal(store(), 0x77, 'its own: put out and read back');
    });

// A store into a source's frame not filled yet faults it in on the JavaScript tier, its
// page placed past where the interpreter's views ended: the views are read after the
// place, not before (a far image's BSS written first was a RangeError).
test('a store into a source\'s frame not filled yet lands where its page lies, on the'
    + ' JavaScript tier', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.equal(h.source(0x40000000, 0x40400000, testSource({
        writable: Array.from({ length: 64 }, (_, k)=>0x4000 + k) })), true);
    assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
    // mov [0x403f0898], eax; hlt
    h.writePhysical(0x20000, Uint8Array.of(0xa3, 0x98, 0x08, 0x3f, 0x40, 0xf4));
    h.writeReg32('eax', 0x1234);
    h.writeReg32('eip', 0x20000);
    h.runSlice(100);
    assert.equal(h.fault(), null);
    assert.deepEqual([...h.readPhysical(0x403f0898, 2)], [0x34, 0x12]);
});

// Where a range is filled as it is mapped, bytes that do not come hold the thread for one wait,
// never for one a frame: the mapping stands, and its first access waits, or says why.
// A dead store under a process in a worker is held by its parts alone: here, and the reader
// that blocks in laid-image.test.js.
for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    for (const comes of ['never', 'late'])
    {
        test(`a mapping whose bytes come ${comes} costs one wait and stands: ${bits}`, async()=>{
            const run = await createMemory({ memory: { hot: SPACE_RAM, limit: 2 * SPACE_RAM,
                window: bits === 64 ? 2 ** 34 : 2 ** 31 } });
            /** @type {string[]} */
            const losses = [];
            const h = spaceHost({ run, cork: { flatSpace: true },
                onLoss: (/** @type {string} */ why)=>losses.push(why),
                ...bits === 64 ? { bits: 64, space: SPACE_64 } : {} });
            // Within the run its RAM reaches, where a mapping is filled at once.
            const base = 0x1000000;
            let mapped = false;
            /** @type {number[]} */
            const waited = [];
            const late = base / 0x10000 + 3;
            assert.equal(h.source(base, base + 0x100000, {
                fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
                    if (frame >= late && !(mapped && comes === 'late'))
                    {
                        return /** @type {const} */ ('later');
                    }
                    bytes.fill(frame & 0xff);
                    return true;
                },
                writable: ()=>false,
                // Not come in the time a wait has; asked by an access, the store says why.
                wait: (/** @type {number} */ frame)=>{
                    waited.push(frame);
                    return mapped ? 'the store does not answer' : false;
                } }), true, 'the mapping stands');
            mapped = true;
            const [mappings, roomWaits] = [h.fileMappings(), h.roomWaits()];
            assert.deepEqual([mappings.count, mappings.missed, mappings.left, roomWaits.count],
                [1, 1, 1, 0], JSON.stringify(waited));
            assert.equal(waited.length, 1, 'one wait');
            assert.ok(waited[0] >= late, 'for a frame that is not here');
            assert.equal(h.readPhysical(base + 0x10004, 1)[0], base / 0x10000 + 1 & 0xff);
            assert.deepEqual(losses, []);
            const access = ()=>h.readPhysical(base + 0x50004, 1)[0];
            if (comes === 'late')
            {
                assert.equal(access(), base / 0x10000 + 5 & 0xff, 'its bytes, once they are here');
                assert.deepEqual(losses, []);
            }
            else
            {
                assert.throws(access, /no page at 0x1050004/);
                assert.match(losses.join(), /could not be filled: the store does not answer/);
            }
        });
    }
}

test('a frame out for which no page can be made, as the disk refuses those that would leave, is'
    + ' a fault said once, not asked for without end', async()=>{
    const pageFile = testPageFile();
    /** @type {string[]} */
    const losses = [];
    const h = spaceHost({ pageFile, run: await spaceRun(), onLoss: (/** @type {string} */ detail)=>{
        losses.push(detail);
    } });
    assert.equal(h.back(0x40000000, 0x40010000), true);
    h.writePhysical(0x40000008, Uint8Array.of(0x5a));
    const frames = h.frames();
    frames.evictNow(0x40000000, 0x10000);
    frames.settle();
    assert.equal(pageFile.out.size, 1);
    // As the frames answer there: the put-outs begun wait for this thread's section, and
    // outside it each is refused.
    const { fault } = frames;
    let asked = 0;
    frames.fault = ()=>{
        assert.ok(++asked < 20, 'asked again and again');
        return asked % 2 === 1 ? 'later' : 'failed';
    };
    assert.throws(()=>h.readPhysical(0x40000008, 1), { code: 'GUEST_ACCESS' });
    assert.equal(asked, 2);
    assert.equal(losses.length, 1);
    assert.match(losses[0], /could not be brought back/);
    // Its bytes are where they were: there once the disk takes the others again.
    frames.fault = fault;
    h.back(0x40010000, 0x40020000);
    frames.evictNow(0x40010000, 0x10000);
    frames.settle();
    h.readPhysical(0x40010000, 1);
    assert.deepEqual([...h.readPhysical(0x40000008, 1)], [0x5a]);
});

// A fill whose bytes are on their way answers 'later': the thread waits for them where its
// source waits, outside its section, and its access then reads them.
test('a source\'s frame whose bytes are not there yet is waited for and then read', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    const source = testSource({ later: [0x4001] });
    assert.equal(h.source(0x40000000, 0x40020000, source), true);
    // The figures look at every page of the run: a short machine faults thousands a second.
    const frames = h.frames();
    const { figures } = frames;
    let asked = 0;
    frames.figures = ()=>{
        asked++;
        return figures.call(frames);
    };
    assert.deepEqual([...h.readPhysical(0x40010004, 1)], [0x01]);
    assert.equal(asked, 0, 'a fault asks the frames for no figures');
    assert.deepEqual([...source.fills], [[0x4001, 1]]);
    assert.equal(h.frames().figures().fillLater, 1, 'once on its way, not lost');
    assert.equal(h.frames().figures().fillFailed, 0);
});

// Bringing a frame back leaves the section that kept the frame placed before it: the wait
// here puts that one out and gives its page to another, as a memory short of pages does.
for (const bits of [32, 64])
{
    /** A frame at `keptAt`, put out while the source's one at `awayAt` comes. */
    const crossing = async(/** @type {number} */ keptAt, /** @type {number} */ awayAt)=>{
        const run = await spaceRun();
        const h = spaceHost({ pageFile: testPageFile(), run,
            ...bits === 64 ? { bits: 64, space: SPACE_64 } : {} });
        const base = bits === 64 ? 0x300000000 : 0x40000000;
        const kept = base + keptAt;
        const taker = base + 0x100000;
        /** Every page free but a few the frames coming back take. */
        let taken = 0;
        assert.equal(h.back(kept, kept + 0x10000), true);
        h.writePhysical(kept, new Uint8Array(0x10000).fill(0x5a));
        const source = testSource({ later: [(base + awayAt) / 0x10000] });
        assert.equal(h.source(base + awayAt, base + awayAt + 0x10000, { ...source,
            wait: (/** @type {number} */ frame)=>{
                // None where the move holds it.
                h.frames().evictNow(kept, 0x10000);
                h.frames().settle();
                taken = (run.pages.free() - 4) * 0x10000;
                assert.equal(h.back(taker, taker + taken), true);
                h.fillData(taker, 0xee, taken);
                return source.wait(frame);
            } }), true);
        const others = ()=>h.foldPhysical(taker, taken, (/** @type {number} */ sum,
            /** @type {number} */ _, /** @type {Uint8Array} */ bytes)=>
            sum + bytes.reduce((n, byte)=>n + Number(byte !== 0xee), 0), 0);
        return { h, base, kept, others };
    };

    /** Two frames of a source: the wait for one puts the other out, `most` times in all. */
    const seesaw = async(/** @type {number} */ window, /** @type {number} */ most)=>{
        // The limit counts the page file, as a run's does: frames of it go there.
        const run = await createMemory({ memory: { hot: SPACE_RAM, limit: 2 * SPACE_RAM,
            ...window ? { window } : {} } });
        const h = spaceHost({ pageFile: testPageFile(), run,
            ...bits === 64 ? { bits: 64, space: SPACE_64 } : {} });
        const base = bits === 64 ? 0x300000000 : 0x40000000;
        let taker = base + 0x100000;
        /** @type {Set<number>} */
        const here = new Set();
        let waits = 0;
        assert.equal(h.source(base + 0x10000, base + 0x30000, {
            fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
                if (!here.has(frame))
                {
                    return 'later';
                }
                bytes.fill(frame & 0xff);
                return true;
            },
            writable: ()=>false,
            wait: (/** @type {number} */ frame)=>{
                here.add(frame);
                const other = frame ^ 3;
                if (waits++ < most && h.frames().evictNow(other * 0x10000, 0x10000) > 0)
                {
                    here.delete(other);
                    h.frames().settle();
                    // The page it lay on is another frame's now.
                    const taken = (run.pages.free() - 1) * 0x10000;
                    assert.equal(h.back(taker, taker + taken), true);
                    h.fillData(taker, 0xee, taken);
                    taker += taken;
                }
                return true;
            } }), true);
        return { h, base };
    };

    test(`a move whose source comes back late writes its target's own frame: ${bits}-bit`,
        async()=>{
            const { h, base, kept, others } = await crossing(0, 0x50000);
            h.moveData(kept + 0x10, base + 0x50010, 0x20);
            assert.equal(others(), 0, 'nothing written into the frame its page went to');
            assert.deepEqual([...h.readPhysical(kept + 0xf, 0x22)],
                [0x5a, ...new Array(0x20).fill(0x05), 0x5a]);
        });

    test(`and where the target could not be held meanwhile: ${bits}-bit`, async t=>{
        const { h, base, kept, others } = await crossing(0, 0x50000);
        t.mock.method(h.frames(), 'pinFrames', ()=>'later');
        h.moveData(kept + 0x10, base + 0x50010, 0x20);
        assert.equal(others(), 0, 'nothing written into the frame its page went to');
        assert.deepEqual([...h.readPhysical(kept + 0xf, 0x22)],
            [0x5a, ...new Array(0x20).fill(0x05), 0x5a]);
    });

    for (const window of [0, bits === 64 ? 2 ** 34 : 2 ** 31])
    {
        test('a value across two frames is read whole where each comes back late and puts the'
            + ` other out: ${bits}-bit${window ? ', frames at their homes' : ''}`, async()=>{
            const reads = {
                readU32: (/** @type {any} */ h, /** @type {number} */ at)=>h.readU32(at),
                readF32: (/** @type {any} */ h, /** @type {number} */ at)=>
                    new Uint32Array(Float32Array.of(h.readF32(at)).buffer)[0],
                readU32sInto: (/** @type {any} */ h, /** @type {number} */ at)=>{
                    /** @type {number[]} */
                    const into = [];
                    h.readU32sInto(at, 1, into, 0);
                    return into[0] >>> 0;
                },
                readPhysical: (/** @type {any} */ h, /** @type {number} */ at)=>
                    new DataView(h.readPhysical(at, 4, true).buffer).getUint32(0, true),
            };
            for (const [name, read] of Object.entries(reads))
            {
                // From an even count of waits and an odd one: either frame is the last to go.
                for (const most of [2, 3, 4, 5])
                {
                    const { h, base } = await seesaw(window, most);
                    assert.equal(read(h, base + 0x1fffe).toString(16), '2020101',
                        `${name}, ${most} waits`);
                }
            }
        });
    }
}

// The bytes of a source's frame may come only through the faulting thread's own event loop
// (a bundle's block fetched again on the process's thread, where the run's keeper is): an
// access that waited for them once ends its slice and is made again at the next, the thread
// never held in a wait nothing on it can end. On every tier, at both widths.
for (const bits of [32, 64])
{
    for (const tier of ['JavaScript', 'wasm', 'translated'])
    {
        test(`a source's frame whose bytes come through its thread's event loop is read at a`
            + ` later slice, the thread not held: ${bits}-bit, ${tier} tier`, async()=>{
            const h = spaceHost({ run: await spaceRun(), ...bits === 64
                ? { bits: 64, space: SPACE_64 } : {}, cork: {
                wasmInterpreter: tier !== 'JavaScript',
                hotThreshold: tier === 'translated' ? 1 : 1e9 } });
            assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
            // Its bytes `frame & 0xff`: 0x05 for both.
            const data = bits === 64 ? 0x300050000 : 0x40050000;
            let here = false;
            let asked = false;
            // Waits asked with no turn of the event loop between: past a bound the bytes
            // are handed over at once, so a thread held in the wait ends, and says it was.
            let waitsInTurn = 0;
            let held = false;
            const source = {
                fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
                    if (!here)
                    {
                        return /** @type {const} */ ('later');
                    }
                    bytes.fill(frame & 0xff);
                    return true;
                },
                writable: ()=>false,
                wait: ()=>{
                    if (++waitsInTurn > 20)
                    {
                        held = true;
                        here = true;
                        return true;
                    }
                    if (!asked)
                    {
                        asked = true;
                        setImmediate(()=>{
                            here = true;
                        });
                    }
                    return false;
                },
            };
            assert.equal(h.source(data, data + 0x10000, source), true);
            // The read, then a loop to get hot: mov eax, [0x40050008] (32-bit);
            // movabs rax, data + 8; mov eax, [rax] (64-bit); then L: dec ecx; jnz L; hlt.
            const read = bits === 64 ? [0x48, 0xb8, ...new Uint8Array(new BigUint64Array(
                [BigInt(data + 8)]).buffer), 0x8b, 0x00] : [0xa1, 0x08, 0, 0x05, 0x40];
            h.writePhysical(0x20000, Uint8Array.of(...read, 0xb9, 0x40, 0, 0, 0, 0xff, 0xc9,
                0x75, 0xfc, 0xf4));
            if (bits === 64)
            {
                h.writeReg64('rip', 0x20000n);
            }
            else
            {
                h.writeReg32('eip', 0x20000);
            }
            for (let turns = 0; turns < 100 && !h.halted(); turns++)
            {
                h.runSlice(1000);
                await h.cork().translatePending();
                await new Promise(resolve=>setImmediate(resolve));
                waitsInTurn = 0;
            }
            assert.equal(held, false, 'the thread was never held waiting for its event loop');
            assert.equal(h.fault(), null, 'no fault reached the program');
            assert.equal(h.readReg32('eax') & 0xff, 0x05, 'the program read the frame\'s bytes');
            assert.equal(h.halted(), true, 'and went on to its end');
        });
    }
}

// An access made again at a later slice (`frameLater`) is the instruction made again from
// its start: one that writes its stack and then finds its frame not back moves no register,
// however many slices the frame takes. Each runs with its stack in a source's frame that
// answers `later` for a few turns, on every tier, at both widths.
{
    const ebx = [0x44, 0x33, 0x22, 0x11];
    /**
     * Name, bytes, how far the stack pointer moves, and the bytes left at the old stack
     * pointer plus an offset, where any are known.
     *
     * @type {Array<[string, number[], number, number, number[]]>}
     */
    const stacking32 = [
        ['push ebx', [0x53], -4, -4, ebx],
        ['push bx', [0x66, 0x53], -2, -2, ebx.slice(0, 2)],
        ['push imm32', [0x68, 0x78, 0x56, 0x34, 0x12], -4, -4, [0x78, 0x56, 0x34, 0x12]],
        ['call', [0xe8, 0, 0, 0, 0], -4, -4, []],
        ['pushfd', [0x9c], -4, -4, []],
        ['pushad', [0x60], -32, -16, ebx],
        ['enter 8, 0', [0xc8, 0x08, 0x00, 0x00], -12, -4, []],
        ['enter 8, 2', [0xc8, 0x08, 0x00, 0x02], -20, -4, []],
        ['xadd [esp], ebx', [0x0f, 0xc1, 0x1c, 0x24], 0, 0, ebx],
    ];
    /** @type {Array<[string, number[], number, number, number[]]>} */
    const stacking64 = [
        ['push rbx', [0x53], -8, -8, [...ebx, 0, 0, 0, 0]],
        ['push bx', [0x66, 0x53], -2, -2, ebx.slice(0, 2)],
        ['push imm32', [0x68, 0x78, 0x56, 0x34, 0x12], -8, -8,
            [0x78, 0x56, 0x34, 0x12, 0, 0, 0, 0]],
        ['call', [0xe8, 0, 0, 0, 0], -8, -8, []],
        ['pushfq', [0x9c], -8, -8, []],
        ['enter 8, 0', [0xc8, 0x08, 0x00, 0x00], -16, -8, []],
        ['xadd [rsp], ebx', [0x0f, 0xc1, 0x1c, 0x24], 0, 0, ebx],
    ];
    for (const bits of [32, 64])
    {
        for (const [name, bytes, moved, at, left] of bits === 64 ? stacking64 : stacking32)
        {
            for (const tier of ['JavaScript', 'wasm', 'translated'])
            {
                test(`${name} into a frame that comes at a later slice is made once:`
                    + ` ${bits}-bit, ${tier} tier`, async()=>{
                    const h = spaceHost({ run: await spaceRun(), ...bits === 64
                        ? { bits: 64, space: SPACE_64 } : {}, cork: {
                        wasmInterpreter: tier !== 'JavaScript',
                        hotThreshold: tier === 'translated' ? 1 : 1e9 } });
                    assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
                    const data = bits === 64 ? 0x300050000 : 0x40050000;
                    const top = data + 0x100;
                    let turns = 0;
                    let laters = 0;
                    const source = {
                        fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ into)=>{
                            if (turns < 4)
                            {
                                laters++;
                                return /** @type {const} */ ('later');
                            }
                            into.fill(0);
                            return true;
                        },
                        writable: ()=>true,
                        wait: ()=>true,
                    };
                    assert.equal(h.source(data, data + 0x10000, source), true);
                    const wide = [...new Uint8Array(new BigUint64Array([BigInt(top)]).buffer)];
                    // mov rsp/esp, top; mov ebx, 0x11223344; mov ebp, esp (a frame for enter's
                    // nesting); <instruction>; mov ecx, 0x40; L: dec ecx; jnz L; hlt
                    const program = [...bits === 64 ? [0x48, 0xbc, ...wide]
                        : [0xbc, ...wide.slice(0, 4)], 0xbb, ...ebx, 0x89, 0xe5, ...bytes,
                    0xb9, 0x40, 0, 0, 0, 0xff, 0xc9, 0x75, 0xfc, 0xf4];
                    h.writePhysical(0x20000, Uint8Array.from(program));
                    if (bits === 64)
                    {
                        h.writeReg64('rip', 0x20000n);
                    }
                    else
                    {
                        h.writeReg32('eip', 0x20000);
                    }
                    for (; turns < 100 && !h.halted(); turns++)
                    {
                        h.runSlice(1000);
                        await h.cork().translatePending();
                        await new Promise(resolve=>setImmediate(resolve));
                    }
                    assert.ok(laters > 0, 'the frame answered later');
                    assert.equal(h.fault(), null, 'no fault reached the program');
                    assert.equal(h.halted(), true, 'the program went on to its end');
                    const sp = bits === 64 ? Number(h.readReg64('rsp'))
                        : h.readReg32('esp') >>> 0;
                    assert.equal(sp - top, moved, 'the stack pointer moved once');
                    if (left.length > 0)
                    {
                        assert.deepEqual([...h.readPhysical(top + at, left.length)], left,
                            'what it left on the stack');
                    }
                });
            }
        }
    }
}

// A program's word about its memory goes to the space's frames, whole frames only: a
// discard reads zeros after, an offer taken back keeps its bytes, a frame's other pages
// keep theirs.
test('the hints to a space: discard zeros whole frames, offer and reclaim keep what was not taken',
    async()=>{
        const h = spaceHost({ run: await spaceRun() });
        assert.equal(h.back(0x40000000, 0x40030000), true);
        for (const at of [0x40000008, 0x40010008, 0x40020008])
        {
            h.writePhysical(at, Uint8Array.of(0x5a));
        }
        assert.equal(h.hint('discard', 0x40000000, 0x40018000), true);
        assert.deepEqual([...h.readPhysical(0x40000008, 1), ...h.readPhysical(0x40010008, 1)],
            [0, 0x5a], 'the whole frame let go, the part of the next kept');
        h.hint('offer', 0x40020000, 0x40030000);
        assert.equal(h.hint('reclaim', 0x40020000, 0x40030000), true, 'nothing took it');
        assert.deepEqual([...h.readPhysical(0x40020008, 1)], [0x5a]);
        assert.equal(h.hint('pageIn', 0x40000000, 0x40030000), true);
    });

// A page held for another thread's read is pinned: its frame is not put out under the
// reader, and goes out again once the hold is let go of.
test('a held page pins its frame until the hold is let go of', async()=>{
    const pageFile = testPageFile();
    const h = spaceHost({ pageFile, run: await spaceRun() });
    assert.equal(h.back(0x40000000, 0x40010000), true);
    assert.equal(h.holdPages(0x40001000, 0x2000, true), true);
    const frames = h.frames();
    frames.evictNow(0x40000000, 0x10000);
    frames.settle();
    assert.equal(pageFile.out.size, 0, 'kept where the reader reads it');
    h.holdPages(0x40001000, 0x2000, false);
    assert.equal(frames.figures().pinsNow, 0, 'a release a pin');
    frames.evictNow(0x40000000, 0x10000);
    frames.settle();
    assert.equal(pageFile.out.size, 1, 'put out once let go of');
});

for (const spaced of [false, true])
{
    test(`a held page the program opens stays held: its store waits for the hold,`
        + ` ${spaced ? 'in a space' : 'in a RAM'}`, async()=>{
        const h = spaced ? spaceHost({ run: await spaceRun() }) : host();
        const data = spaced ? 0x40000800 : 0x100800;
        const code = spaced ? 0x20000 : 0x30000;
        if (spaced)
        {
            assert.equal(h.back(0x40000000, 0x40010000), true);
            assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
        }
        // mov [data], eax; hlt
        h.writePhysical(code, Uint8Array.of(0xa3, data & 0xff, (data >>> 8) & 0xff,
            (data >>> 16) & 0xff, data >>> 24, 0xf4));
        h.writeReg32('eax', 0x1234);
        h.writeReg32('eip', code);
        const page = data & ~0xfff;
        assert.equal(h.holdPages(page, 0x1000, true), true);
        // The program makes the page writable again (VirtualProtect) while it is held.
        assert.equal(h.pageAccess(page, 0x1000, true), true);
        /** @type {number[]} */
        const waited = [];
        h.onHeldPage((/** @type {number} */ address)=>{
            waited.push(address, h.readU32(data));
            h.holdPages(page, 0x1000, false);
            return true;
        });
        h.runSlice(100);
        assert.equal(h.fault(), null);
        assert.deepEqual(waited, [data, 0], 'the store waited for the hold, before it was made');
        assert.equal(h.readU32(data), 0x1234);
        // Held again and closed by the program: closed still once the hold ends.
        assert.equal(h.holdPages(page, 0x1000, true), true);
        assert.equal(h.pageAccess(page, 0x1000, false), true);
        h.holdPages(page, 0x1000, false);
        h.onHeldPage(()=>assert.fail('no hold is left'));
        h.writeReg32('eip', code);
        h.runSlice(100);
        assert.notEqual(h.fault(), null, 'the program\'s own closing stands');
    });
}

for (const spaced of [false, true])
{
    test('a region whose stores wait for a held page keeps its windows, '
        + `${spaced ? 'in a space' : 'in a RAM'}`, async()=>{
        const h = spaced ? spaceHost({ run: await spaceRun() }) : host();
        const data = spaced ? 0x40000000 : 0x100000;
        const code = spaced ? 0x20000 : 0x30000;
        if (spaced)
        {
            assert.equal(h.back(data, data + 0x10000), true);
            assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
        }
        // S: xor ecx, ecx; L: mov eax, [esi+ecx*4]; mov [ebx+ecx*4], eax; test edi, edi; je N;
        // mov [ebp], eax; mov [ebp+4], eax; mov [ebp+8], eax; N: inc ecx; cmp ecx, 1024;
        // jne L; inc edx; jmp S - the three stores one window, tested where they start.
        h.writePhysical(code, Uint8Array.of(0x31, 0xc9, 0x8b, 0x04, 0x8e, 0x89, 0x04, 0x8b,
            0x85, 0xff, 0x74, 0x09, 0x89, 0x45, 0, 0x89, 0x45, 4, 0x89, 0x45, 8, 0x41,
            0x81, 0xf9, 0, 4, 0, 0, 0x75, 0xe4, 0x42, 0xeb, 0xdf));
        const page = data + 0x6000;
        const registers = { esi: data, ebx: data + 0x4000, ebp: page, edi: 1, edx: 0, eip: code };
        for (const [name, value] of Object.entries(registers))
        {
            h.writeReg32(/** @type {'esi'} */ (name), value);
        }
        let waited = 0;
        h.onHeldPage(()=>{
            waited++;
            h.holdPages(page, 0x1000, false);
            return true;
        });
        for (let i = 0; i < 200 && h.corkDiagnostics().regions === 0; i++)
        {
            h.runSlice(100_000);
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        assert.notEqual(h.corkDiagnostics().regions, 0, 'the loop is translated');
        for (let i = 0; i < 200; i++)
        {
            assert.equal(h.holdPages(page, 0x1000, true), true);
            h.runSlice(20_000);
        }
        assert.equal(h.fault(), null);
        assert.equal(waited, 200);
        const { exits, untranslatedBy, windowsOwn } = h.corkDiagnostics();
        assert.ok(untranslatedBy.held >= 64, `left held ${untranslatedBy.held} times`);
        assert.equal(windowsOwn, 0, JSON.stringify(exits));
    });
}

/** A space in one run of its memory (`flatSpace`), a program at 0x20000 that is translated.
 * @param {number[]} code @param {object} [cork]  settings of its own */
async function flatHost(code, cork = {}, config = {}){
    const run = await createMemory({ memory: { hot: SPACE_RAM, window: 2 ** 31 } });
    const h = spaceHost({ run, ...config, cork: { flatSpace: true, ...cork } });
    assert.ok(h.back(0x20000, 0x30000));
    assert.ok(h.back(0x400000, 0x420000));
    h.writePhysical(0x20000, Uint8Array.from(code));
    h.writeReg32('eip', 0x20000);
    for (const pointer of /** @type {const} */ (['ebx', 'esi', 'edi']))
    {
        h.writeReg32(pointer, 0x400000);
    }
    h.runSlice(1);
    h.cork().noteHot(0x20000, 0);
    assert.ok(await h.cork().translatePending() >= 1);
    assert.equal(h.corkDiagnostics().readSwitches, 0, 'reads are compared, not tested');
    /** @type {number | null} */
    let faulted = null;
    h.onFault((/** @type {{ address: number }} */ fault)=>{
        faulted = fault.address;
        return true;
    });
    return { h, run,
        /** What the read left in eax, or the address it faulted at. @param {number} ebx */
        from(ebx){
            faulted = null;
            h.writeReg32('eax', 0x5a5a5a5a);
            h.writeReg32('ebx', ebx);
            h.writeReg32('eip', 0x20000);
            h.runSlice(100);
            return faulted === null ? { eax: h.readReg32('eax') } : { faulted };
        } };
}

// mov eax, [ebx]; hlt
const READ = [0x8b, 0x03, 0xf4];

test('a change of how code is made leaves its pages as ones no store wrote', async()=>{
    const { h } = await flatHost(READ);
    // Over a page's edge: test eax, eax; jz next; hlt, and next, on the page after: inc eax; hlt
    const at = 0x24ff0, next = 0x25000;
    h.writePhysical(at, Uint8Array.of(0x85, 0xc0, 0x74, next - at - 4, 0xf4));
    h.writePhysical(next, Uint8Array.of(0x40, 0xf4));
    const cork = h.cork();
    // Run once, as a way never taken is left out of a region.
    h.writeReg32('eax', 0);
    h.writeReg32('eip', at);
    h.runSlice(100);
    assert.equal(h.readReg32('eax'), 1);
    const translate = async()=>{
        cork.noteHot(at, 0);
        await cork.translatePending();
    };
    for (let change = 0; change < 4; change++)
    {
        await translate();
        cork.runHoled();
        await translate();
        cork.runWhole();
    }
    await translate();
    const record = cork.recordOf(cork.entryOf(at, 0));
    assert.ok(record !== undefined && cork.recordOf(cork.entryOf(next, 0)) === record,
        'a region runs on over the page\'s edge');
    assert.equal(h.corkDiagnostics().invalidations, 0, 'nothing was written');
});

test('a push past the edge of a frame lands in the stack, whatever pieces the RAM gave it in',
    async()=>{
        const h = spaceHost({ run: await spaceRun() });
        assert.ok(h.back(0x20000, 0x30000));
        // The program gave back every other page of what it had: a new stack lies in those.
        assert.ok(h.back(0x400000, 0x480000));
        for (let at = 0x400000; at < 0x480000; at += 0x20000)
        {
            h.unback(at, at + 0x10000);
        }
        h.frames().settle();
        const [low, high] = [0x40000000, 0x40040000];
        assert.ok(h.back(low, high));
        assert.notEqual(h.placed(high - 0x10001), h.placed(high - 0x10000) - 1, 'not in a row');
        const block = h.block();
        h.nameStack(low, high, new DataView(block.buffer, block.byteOffset, block.byteLength),
            h.blockLayout());
        // L: mov [esp], ecx; mov [esp-0x1000], ecx; dec ecx; jnz L; hlt - a page's probe.
        h.writePhysical(0x20000, Uint8Array.of(0x89, 0x0c, 0x24,
            0x89, 0x8c, 0x24, 0x00, 0xf0, 0xff, 0xff, 0x49, 0x75, 0xf3, 0xf4));
        for (const esp of [high - 0x8000, high - 0x10000 + 0x800, high - 0x20000 + 0x800])
        {
            h.writeU32Data(esp, 0);
            h.writeU32Data(esp - 0x1000, 0);
            h.writeReg32('esp', esp);
            h.writeReg32('ecx', 100_000);
            h.writeReg32('eip', 0x20000);
            while (h.readReg32('ecx') !== 0)
            {
                h.runSlice(20_000);
                h.cork().noteHot(0x20000, 0);
                await h.cork().translatePending();
            }
            assert.equal(h.fault(), null);
            assert.deepEqual([h.readU32(esp), h.readU32(esp - 0x1000)], [1, 1],
                `the stores at esp 0x${esp.toString(16)}`);
        }
    });

test('pages held and let go make nothing for a page, wherever in the space they lie', async()=>{
    // Past 2^31 an address is an object to V8 (2^30 in a browser): 32 to 80 bytes a page held.
    const h = spaceHost({ space: 2 ** 32, run: await spaceRun() });
    const base = 0x90000000;
    assert.ok(h.back(base, base + 2 * 0x10000));
    let page = 0;
    /** @param {number} count */
    const madeBy = count=>bytesPerCall(()=>{
        page = (page + 1) % 24;
        h.holdPages(base + page * 4096, count * 4096, true);
        h.holdPages(base + page * 4096, count * 4096, false);
    });
    const one = await madeBy(1);
    const eight = await madeBy(8);
    assert.ok(eight < one + 8, `${one} bytes for a page, ${eight} for eight`);
    assert.equal(h.pagesHeld(base, 32 * 4096), false);
    assert.equal(h.frames().figures().pinsNow, 0);
});

test('code away on the translator as the run is holed comes back as none that wraps its reads',
    async t=>{
        const run = await createMemory({ memory: { hot: SPACE_RAM, window: 2 ** 31 } });
        const h = spaceHost({ run, cork: { flatSpace: true, worker: true, bundleId: 'test' } });
        const cork = h.cork();
        t.after(()=>cork.flush());
        const until = Date.now() + 20_000;
        const turn = ()=>new Promise(resolve=>setTimeout(resolve, 1));
        while (!h.corkDiagnostics().translatorsReady && Date.now() < until)
        {
            await turn();
        }
        assert.ok(h.back(0x20000, 0x30000));
        for (let lap = 0; lap < 10; lap++)
        {
            cork.runWhole();
            // mov eax, lap; add eax, [ebx]; hlt - code no lap before made, and with no store
            // through the stack, which would have it refused for that alone.
            const starts = Array.from({ length: 8 }, (_, k)=>0x20000 + lap * 0x1000 + k * 0x80);
            starts.forEach((at, k)=>h.writePhysical(at,
                Uint8Array.of(0xb8, lap, k, 0, 0, 0x03, 0x03, 0xf4)));
            starts.forEach(at=>cork.noteHot(at, 0, 64));
            void cork.translatePending();
            // Flipped a little later each lap: before it is sent, and while it is away.
            for (let k = 0; k < lap; k++)
            {
                await new Promise(resolve=>setImmediate(resolve));
            }
            // In the last, back before the switch, which has it go: the program comes to it anew.
            const waits = lap === 9 ? starts : [];
            while (waits.some(at=>cork.entryOf(at, 0) < 0) && Date.now() < until)
            {
                await turn();
                await cork.translatePending();
            }
            const back = starts.filter(at=>cork.entryOf(at, 0) >= 0);
            cork.runHoled();
            back.forEach(at=>cork.noteHot(at, 0, 64));
            while (starts.some(at=>cork.entryOf(at, 0) < 0) && Date.now() < until)
            {
                await turn();
                await cork.translatePending();
            }
            for (const at of starts)
            {
                const record = cork.recordOf(cork.entryOf(at, 0));
                assert.ok(record !== undefined && !record.wrapped,
                    `0x${at.toString(16)}, lap ${lap}`);
            }
        }
        assert.ok(h.corkDiagnostics().dropped > 0, 'code was away as the run changed');
    });

for (const [how, shut] of /** @type {[string, (h: any, on: boolean) => void][]} */ ([
    ['held for a reader', (h, on)=>assert.equal(h.holdPages(0x24000, 0x1000, on), true)],
    ['closed by the program', (h, on)=>assert.ok(h.pageAccess(0x24000, 0x1000, !on))]]))
{
    test(`code asked for while its page was ${how} is translated once the page is open`, async()=>{
        const { h } = await flatHost(READ);
        // inc eax; hlt
        h.writePhysical(0x24000, Uint8Array.of(0x40, 0xf4));
        const cork = h.cork();
        cork.noteHot(0x24000, 0);
        shut(h, true);
        await cork.translatePending();
        assert.equal(cork.entryOf(0x24000, 0), -1);
        shut(h, false);
        cork.noteHot(0x24000, 0);
        await cork.translatePending();
        assert.ok(cork.entryOf(0x24000, 0) >= 0, h.corkDiagnostics().refused);
    });
}

/**
 * A host with a page of the run's homes and one past them backed, a store translated.
 *
 * @param {number[]} code  a store of eax at [ebx] @param {object} cork
 */
async function holdHost(code, cork){
    const { h } = await flatHost(code, cork);
    assert.ok(h.back(0x20000000, 0x20010000));
    let faulted = false;
    let waited = false;
    /** The first touch of a guard page, whose guard goes with it. @type {(() => void) | null} */
    let touched = null;
    h.onFault(()=>{
        faulted = true;
        touched?.();
        return true;
    });
    // The hold is not let go of: the store ends as one into a closed page.
    h.onHeldPage(()=>{
        waited = true;
        return false;
    });
    return { h,
        /** @param {(() => void) | null} handler */
        onTouch(handler){
            touched = handler;
        },
        /** What came of a store. @param {number} address @param {number} value */
        stores(address, value){
            faulted = waited = false;
            h.writeReg32('eax', value);
            h.writeReg32('ebx', address);
            h.writeReg32('eip', 0x20000);
            h.runSlice(100);
            // Whether the touch's own slice makes the store again is the clock's: the next does.
            if (faulted && touched !== null)
            {
                h.runSlice(100);
            }
            h.wake();
            return { waited, faulted, made: h.readU32(address) === value };
        } };
}

test('a read in a space of one run finds what was written, and faults at the null pointer\'s'
    + ' range and past the run\'s end, its last byte over it too', async()=>{
    const { h, from } = await flatHost(READ);
    // The RAM is seen from the run on: a place in it is the address itself.
    assert.ok(h.ramView().byteOffset > 0);
    assert.equal(h.ramView().byteOffset, h.frames()?.window?.at);
    assert.equal(h.placed(0x400123), 0x400123);
    h.writePhysical(0x40fffe, Uint8Array.of(0x78, 0x56, 0x34, 0x12));
    assert.deepEqual(from(0x40fffe), { eax: 0x12345678 }, 'over the frames\' edge');
    assert.equal(h.corkDiagnostics().framesMapped, false);
    for (const at of [0, 0x10, 0xfffc, 0x7ffffffe, 0x80000000, 0xc0000000, 0xfffffffe])
    {
        // Others' memory lies where the constant alone would reach.
        assert.deepEqual(from(at), { faulted: at }, `0x${at.toString(16)}`);
    }
});

test('a stored module\'s functions are compiled on the translator before a program meets them',
    async()=>{
        /** @type {Map<string, Uint8Array>} */
        const records = new Map();
        const store = { get: async(/** @type {string} */ key)=>records.get(key) ?? null,
            put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
                records.set(key, bytes);
            } };
        // mov ecx, 100; L: add eax, ecx; dec ecx; jnz L; hlt
        const code = Uint8Array.from([0xb9, 100, 0, 0, 0, 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4]);
        const run = async(/** @type {number[]} */ ...asked)=>{
            const h = spaceHost({ run: await spaceRun(),
                cork: { worker: true, store, bundleId: 'test' } });
            assert.ok(h.back(0x20000, 0x30000));
            asked.forEach(at=>h.writePhysical(at, code));
            const until = Date.now() + 20_000;
            while (!h.corkDiagnostics().translatorsReady && Date.now() < until)
            {
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            asked.forEach(at=>h.cork().noteHot(at, 0, 64));
            while (asked.some(at=>h.cork().entryOf(at, 0) < 0) && Date.now() < until)
            {
                await h.cork().translatePending();
                await new Promise(resolve=>setTimeout(resolve, 5));
            }
            h.writeReg32('eax', 0);
            h.writeReg32('eip', 0x20000);
            h.runSlice(1000);
            assert.equal(h.readReg32('eax'), 5050);
            await h.cork().flush();
            return h.corkDiagnostics();
        };
        const first = await run(0x20000, 0x20800);
        assert.equal(first.compiledApart, 0, 'nothing stored yet');
        const { cacheHits, compiledApart, compiledAhead } = await run(0x20000);
        assert.deepEqual({ cacheHits, compiledApart, compiledAhead },
            { cacheHits: 1, compiledApart: 1, compiledAhead: 1 });
    });

test('a short file is read as it is mapped into a space\'s run, a long one as it is touched',
    async()=>{
        const { h, from } = await flatHost(READ);
        const short = testSource();
        assert.ok(h.source(0x500000, 0x520000, short));
        assert.deepEqual([...short.fills.keys()], [0x50, 0x51]);
        const read = h.readU32(0x510000);
        assert.deepEqual(from(0x510000), { eax: read });
        assert.equal(h.corkDiagnostics().readSwitches, 0);
        const long = testSource();
        assert.ok(h.source(0x1000000, 0x2100000, long));
        assert.equal(long.fills.size, 0, '17 MiB: none read yet');
        const { eax } = from(0x1040000);
        assert.deepEqual([...long.fills.keys()], [0x104]);
        assert.equal(eax, h.readU32(0x1040000));
        assert.equal(h.corkDiagnostics().readSwitches, 1, 'its reads test their pages');
        assert.deepEqual(from(0x510000), { eax: read });
    });

test('a space\'s reads test no page again once every page of its run has come back', async()=>{
    const { h, from } = await flatHost(READ);
    const state = ()=>Atomics.load(new Int32Array(h.ramView().buffer,
        /** @type {any} */ (h.frames()).windowStateAt, 1), 0);
    const before = h.corkDiagnostics().moduleBytes;
    const long = testSource();
    assert.ok(h.source(0x1000000, 0x2100000, long));
    assert.deepEqual(from(0x1040000), { eax: 0x04040404 });
    assert.equal(state(), 1);
    await new Promise(resolve=>setTimeout(resolve, 1100));
    assert.deepEqual(from(0x1040000), { eax: 0x04040404 });
    assert.equal(state(), 1, 'most of the file is not read yet');
    for (let at = 0x1000000; at < 0x2100000; at += 0x10000)
    {
        h.readU32(at);
    }
    await new Promise(resolve=>setTimeout(resolve, 1100));
    assert.deepEqual(from(0x1040000), { eax: 0x04040404 });
    assert.equal(state(), 0);
    h.cork().noteHot(0x20000, 0);
    assert.ok(await h.cork().translatePending() >= 1);
    const steps = h.interpretedSteps();
    assert.deepEqual(from(0x1050000), { eax: 0x05050505 });
    assert.equal(h.interpretedSteps(), steps, 'translated');
    assert.equal(h.cork().readsChecked?.(), false);
    assert.ok(h.corkDiagnostics().moduleBytes > before);
    assert.deepEqual(h.corkDiagnostics().readSwitchesBy, { faulted: { switched: 0, returned: 0 },
        holed: { switched: 1, returned: 1 } });
});

test('a read past what a space\'s run holds is made by the table, and by code once it holds more',
    async()=>{
        const { h, from } = await flatHost(READ);
        h.writeU32Data(0x410000, 7);
        const translated = h.corkDiagnostics().regions;
        const interpreted = ()=>{
            const before = h.interpretedSteps();
            assert.deepEqual(from(0x410000), { eax: 7 });
            return h.interpretedSteps() - before;
        };
        assert.equal(interpreted(), 0);
        h.cork().runTop?.(0x410000);
        assert.ok(interpreted() > 0, 'past the top');
        h.cork().runTop?.(0x420000);
        assert.equal(interpreted(), 0);
        assert.equal(h.corkDiagnostics().regions, translated, 'nothing translated again');
        assert.equal(h.corkDiagnostics().invalidations, 0);
    });

test('a page the program closes in a space of one run faults its reads from then on', async()=>{
    const { h, from } = await flatHost(READ);
    h.writeU32Data(0x410000, 7);
    assert.deepEqual(from(0x410000), { eax: 7 });
    assert.equal(h.pageAccess(0x410000, 0x1000, false), true);
    h.readsDenied();
    assert.deepEqual(from(0x410000), { faulted: 0x410000 });
    assert.deepEqual(from(0x40fff0), { eax: 0 }, 'the page before it reads on');
});

test('a page closed by a host call faults the read right after it, in the loop that called',
    async()=>{
        // mov ecx, 10; mov dx, 0x1234; L: out dx, eax; mov eax, [ebx]; dec ecx; jnz L; hlt
        const { h, from } = await flatHost([0xb9, 10, 0, 0, 0, 0x66, 0xba, 0x34, 0x12,
            0xef, 0x8b, 0x03, 0x49, 0x75, 0xfa, 0xf4]);
        h.writeU32Data(0x410000, 7);
        const steps = h.interpretedSteps();
        let calls = 0;
        h.onTrap(()=>{
            calls++;
            if (calls === 15)
            {
                assert.equal(h.interpretedSteps(), steps, 'translated');
                h.pageAccess(0x410000, 0x1000, false);
                h.readsDenied();
            }
        });
        assert.deepEqual(from(0x410000), { eax: 7 });
        assert.equal(calls, 10);
        assert.deepEqual(from(0x410000), { faulted: 0x410000 });
        assert.equal(calls, 15, 'not one turn more');
    });

test('a page shared at a second address of a space in one run is one page to code and host alike',
    async()=>{
        // L: mov [esi], ecx; add eax, [edi]; dec ecx; jnz L; hlt
        const { h, run } = await flatHost([0x89, 0x0e, 0x03, 0x07, 0x49, 0x75, 0xf9, 0xf4]);
        const beside = spaceHost({ run });
        const kept = h.ramView().byteOffset;
        /** What the loop sums through the page's two addresses, and what the host reads there. */
        const agree = (/** @type {number} */ one, /** @type {number} */ other)=>{
            const registers = { eax: 0, ecx: 1000, esi: one, edi: other, eip: 0x20000 };
            for (const [name, value] of Object.entries(registers))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            for (let slices = 0; slices < 1000 && h.readReg32('ecx') !== 0; slices++)
            {
                h.runSlice(100_000);
            }
            assert.equal(h.readReg32('eax'), 500_500);
            h.writeU32Data(one + 8, one);
            assert.equal(h.readU32(other + 8), one);
            h.writeData(other + 12, Uint8Array.of(1, 2, 3, 4));
            assert.equal(h.readU32(one + 12), 0x04030201);
        };
        assert.ok(h.back(0x600000, 0x610000));
        const own = h.shareFrames(0x400000, 0x10000);
        assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
        agree(0x400000, 0x410000);
        agree(0x410000, 0x400000);
        assert.equal(h.ramView().byteOffset, kept, 'its own page lies in the run');

        // A page of a space by the table, one that lies before this one's run: such are given
        // once the rest of the RAM is.
        let before = 0x500000;
        while (beside.back(before, before + 0x10000)
            && beside.placed(before) + beside.ramView().byteOffset >= kept)
        {
            before += 0x10000;
        }
        assert.ok(beside.placed(before) + beside.ramView().byteOffset < kept);
        const theirs = beside.shareFrames(before, 0x10000);
        assert.ok(theirs !== null && h.shareFrames(0x600000, 0x10000, theirs) !== null);
        beside.writeU32Data(before, 77);
        assert.equal(h.readU32(0x600000), 77);
        h.writeU32Data(0x600004, 78);
        assert.equal(beside.readU32(before + 4), 78);
        agree(0x600000, 0x600000);
        agree(0x400000, 0x410000);
        assert.ok(h.ramView().byteOffset < kept, 'the RAM is seen whole');
    });

test('a loop over memory off the run reads the frame table, the process flat', async()=>{
    // L: add eax, [ebx]; dec ecx; jnz L; hlt - by a clock of instructions: within a second.
    const { h } = await flatHost([0x03, 0x03, 0x49, 0x75, 0xfb, 0xf4], { clock: 'virtual' });
    const own = h.shareFrames(0x400000, 0x10000);
    assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
    h.writeU32Data(0x400000, 1);
    const exits = ()=>{
        const { fault, untranslated } = h.corkDiagnostics().exits;
        return fault + untranslated;
    };
    /** The loop's turns at an address, and the times it left for the interpreter.
     * @param {number} address @param {number} turns */
    const left = async(address, turns)=>{
        const before = exits();
        const registers = { eax: 0, ebx: address, ecx: turns, eip: 0x20000 };
        for (const [name, value] of Object.entries(registers))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        while (h.readReg32('ecx') !== 0)
        {
            h.runSlice(100_000);
            h.cork().noteHot(0x20000, 0);
            await h.cork().translatePending();
        }
        assert.equal(h.readReg32('eax'), turns);
        return exits() - before;
    };
    assert.ok(await left(0x400000, 400_000) < 100);
    assert.equal(h.corkDiagnostics().tabled, 0, 'not for what lies in the run');
    const missed = await left(0x410000, 50_000);
    assert.ok(missed >= 8 && missed < 100, `${missed} times`);
    assert.ok(await left(0x410000, 100_000) < 100, 'found by the table');
    const { framesMapped, runLeft, tabled } = h.corkDiagnostics();
    assert.deepEqual([framesMapped, runLeft, tabled], [false, null, 1]);
});

test('a region that misses the run once a frame reads the frame table in the end', async()=>{
    // O: add eax, [ebx]; mov ecx, 2^24; L: dec ecx; jnz L; dec edx; jnz O; hlt
    const { h } = await flatHost([0x03, 0x03, 0xb9, 0, 0, 0, 1, 0x49, 0x75, 0xfd, 0x4a, 0x75, 0xf3,
        0xf4], { clock: 'virtual' });
    const own = h.shareFrames(0x400000, 0x10000);
    assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
    h.writeU32Data(0x400000, 1);
    for (const [name, value] of Object.entries({ eax: 0, ebx: 0x410000, edx: 14, eip: 0x20000 }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    while (h.readReg32('edx') !== 0)
    {
        h.runSlice(20_000_000);
        h.cork().noteHot(0x20000, 0);
        await h.cork().translatePending();
    }
    assert.equal(h.readReg32('eax'), 14);
    const { runMisses, tabled } = h.corkDiagnostics();
    assert.deepEqual([runMisses, tabled], [8, 1]);
});

test('of a routine\'s callers the one that misses the run goes to the table, the others stay flat',
    async()=>{
        // Eight of L: call R; dec ecx; jnz L; hlt, and R: add eax, [ebx]; ret, formed into each.
        const code = new Uint8Array(0x1000).fill(0xcc);
        code.set([0x90, 0xf4]);
        for (let k = 1; k <= 8; k++)
        {
            code.set([0xe8, ...[0, 8, 16, 24].map(by=>0x800 - k * 0x40 - 5 >> by & 255),
                0x49, 0x75, 0xf8, 0xf4], k * 0x40);
        }
        code.set([0x03, 0x03, 0xc3], 0x800);
        const { h } = await flatHost([...code], { clock: 'virtual', hotThreshold: 32 });
        assert.ok(h.back(0x500000, 0x510000));
        const own = h.shareFrames(0x400000, 0x10000);
        assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
        h.writeU32Data(0x400000, 1);
        /** @param {number} k @param {number} address */
        const loop = async(k, address)=>{
            for (const [name, value] of Object.entries({ eax: 0, ebx: address, ecx: 50_000,
                esp: 0x508000, eip: 0x20000 + k * 0x40 }))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            while (h.readReg32('ecx') !== 0)
            {
                h.runSlice(10_000);
                h.cork().noteHot(0x20000 + k * 0x40, 0);
                await h.cork().translatePending();
            }
            assert.equal(h.readReg32('eax'), 50_000);
        };
        for (let k = 1; k <= 8; k++)
        {
            await loop(k, 0x400000);
        }
        assert.equal(h.corkDiagnostics().tabled, 0);
        await loop(3, 0x410000);
        // That caller, once more with ways into its loop, which the interpreter met, and the
        // first, whose region has the routine's entry for calls from there.
        const gone = h.corkDiagnostics().tabled;
        assert.ok(gone >= 1 && gone <= 3, `${gone} regions`);
        const byTable = (/** @type {number} */ k)=>((h.cork().recordOf(
            h.cork().entryOf(0x20000 + k * 0x40 + 5, 0))?.frameFallback ?? 0) & 4) !== 0;
        assert.ok(byTable(3));
        assert.deepEqual([2, 4, 5, 6, 7, 8].filter(byTable), []);
        for (let k = 1; k <= 8; k++)
        {
            await loop(k, 0x400000);
        }
        assert.equal(h.corkDiagnostics().tabled, gone);
    });

test('a loop whose accesses share a look goes to the frame table as it is, each not its own',
    async()=>{
        // O: mov ecx, 6; call R; dec edx; jnz O; hlt. R: L: mov eax, [ebx]; add eax, [ebx+4];
        // mov [ebx+8], eax; mov ebx, [ebx+12]; dec ecx; jnz L; ret - formed into O, where the
        // loop has no entry to come back to. The pointer is loaded each turn, so its accesses
        // are looked at together.
        const code = new Uint8Array(0x80).fill(0xcc);
        code.set([0x90, 0xf4]);
        code.set([0xb9, 6, 0, 0, 0, 0xe8, 0x36, 0, 0, 0, 0x4a, 0x75, 0xf3, 0xf4], 0x10);
        code.set([0x8b, 0x03, 0x03, 0x43, 0x04, 0x89, 0x43, 0x08, 0x8b, 0x5b, 0x0c, 0x49, 0x75,
            0xf2, 0xc3], 0x50);
        const { h } = await flatHost([...code], { clock: 'virtual' });
        assert.ok(h.back(0x500000, 0x510000));
        const own = h.shareFrames(0x400000, 0x10000);
        assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
        h.writeU32Data(0x40000c, 0x410000);
        for (const [name, value] of Object.entries({ ebx: 0x410000, edx: 40_000, esp: 0x508000,
            eip: 0x20010 }))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        while (h.readReg32('edx') !== 0)
        {
            h.runSlice(5_000);
            h.cork().noteHot(0x20010, 0);
            await h.cork().translatePending();
        }
        const { tabled, windowsOwn, framesMapped, untranslatedBy } = h.corkDiagnostics();
        assert.ok(tabled > 0 && untranslatedBy.held < 200, `${tabled}, ${untranslatedBy.held}`);
        assert.deepEqual([windowsOwn, framesMapped], [0, false]);
    });

test('a loop over memory past the run goes to the frame table on an executor that did not map it',
    async()=>{
        const run = await createMemory({ memory: { hot: SPACE_RAM, window: 2 ** 31 } });
        const config = { run, clock: 'virtual', executors: 2, cork: { flatSpace: true } };
        const first = spaceHost(config);
        assert.ok(first.back(0x20000, 0x30000));
        const second = spaceHost({ ...config, executor: 1, memory: first.wasmMemory(),
            ...first.makeRoomFor(1) });
        // L: movzx eax, byte [edi+3]; add ebx, eax; movzx eax, byte [edi]; add ebx, eax;
        // test ebx, ebx; js M; M: movzx eax, byte [edi+1]; add ebx, eax; add edi, 4; dec ecx;
        // jnz L; hlt - M a region of its own, so that each leaves with nothing run.
        first.writePhysical(0x20000, Uint8Array.of(0x0f, 0xb6, 0x47, 3, 0x01, 0xc3, 0x0f, 0xb6,
            0x07, 0x01, 0xc3, 0x85, 0xdb, 0x78, 0, 0x0f, 0xb6, 0x47, 1, 0x01, 0xc3, 0x83, 0xc7, 4,
            0x49, 0x75, 0xe5, 0xf4));
        const DATA = 0x20000000;
        const TURNS = 50_000;
        assert.ok(first.back(DATA, DATA + 0x40000));
        first.writePhysical(DATA, new Uint8Array(0x40000).fill(1));
        /** @param {typeof first} h */
        const left = async h=>{
            const before = h.corkDiagnostics().untranslatedBy.held;
            for (const [name, value] of Object.entries({ ebx: 0, edi: DATA, ecx: TURNS,
                eip: 0x20000 }))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            while (h.readReg32('ecx') !== 0)
            {
                h.runSlice(20_000);
                h.cork().noteHot(0x20000, 0);
                h.cork().noteHot(0x2000f, 0);
                await h.cork().translatePending();
            }
            assert.equal(h.readReg32('ebx'), TURNS * 3);
            return h.corkDiagnostics().untranslatedBy.held - before;
        };
        for (const h of [second, first])
        {
            const times = await left(h);
            assert.ok(times < 40, `${times} leaves in ${TURNS} turns`);
            const { tabled, windowsOwn } = h.corkDiagnostics();
            assert.ok(tabled > 0, 'by the frame table');
            assert.equal(windowsOwn, 0, 'with its accesses looked at together');
        }
    });

test('an access over the end of a frame whose neighbour lies apart is the wasm interpreter\'s,'
    + ' as is what runs after it to the next entry', async()=>{
    const run = await createMemory({ memory: { hot: SPACE_RAM, window: 2 ** 31 } });
    const h = spaceHost({ run, clock: 'virtual', cork: { flatSpace: false } });
    assert.ok(h.back(0x20000, 0x30000));
    backDisjoint(h, 0x410000);
    // L: add eax, [ebx]; add [ebx], ecx; rol eax, 1; dec ecx; jnz L; hlt
    h.writePhysical(0x20000, Uint8Array.of(0x03, 0x03, 0x01, 0x0b, 0xd1, 0xc0, 0x49, 0x75, 0xf7,
        0xf4));
    const TURNS = 20_000;
    /** @param {number} ebx */
    const turns = async ebx=>{
        h.writeU32Data(ebx, 0x12345678);
        for (const [name, value] of Object.entries({ eax: 0, ebx, ecx: TURNS, eip: 0x20000 }))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        const before = h.corkDiagnostics();
        while (h.readReg32('ecx') !== 0)
        {
            h.runSlice(10_000);
            h.cork().noteHot(0x20000, 0);
            await h.cork().translatePending();
        }
        const after = h.corkDiagnostics();
        return { eax: h.readReg32('eax'), sum: String(h.readPhysical(ebx, 4)),
            held: after.untranslatedBy.held - before.untranslatedBy.held,
            script: after.interpretedByScript - before.interpretedByScript };
    };
    const whole = await turns(0x400100);
    // The tier is started by then: what comes before is the JavaScript interpreter's.
    await turns(0x40fffe);
    const over = await turns(0x40fffe);
    assert.deepEqual([over.eax, over.sum], [whole.eax, whole.sum]);
    assert.ok(over.held > TURNS / 2, `${over.held} leaves: the case is no longer met here`);
    assert.ok(over.script < 200, `${over.script} instructions by script`);
});

test('a report counts the frames at home, those past the last home not among them', async()=>{
    const { h } = await flatHost(READ);
    const { mapped, home } = h.corkDiagnostics().frameRuns;
    assert.ok(mapped > 0 && home === mapped, `${home} of ${mapped}`);
    assert.ok(h.back(0x20000000, 0x20030000));
    const past = h.corkDiagnostics().frameRuns;
    assert.deepEqual([past.mapped, past.home], [mapped + 3, home]);
});

test('a store off the run, beside code in its page, is made by the table, none left', async()=>{
    // L: mov eax, [ebx]; add eax, [ebx+4]; mov [ebx+8], eax; mov ebx, [ebx+12]; dec ecx; jnz L;
    // hlt - the pointer loaded each turn, so its accesses are looked at together.
    const { h } = await flatHost([0x8b, 0x03, 0x03, 0x43, 0x04, 0x89, 0x43, 0x08, 0x8b, 0x5b, 0x0c,
        0x49, 0x75, 0xf2, 0xf4], { clock: 'virtual' });
    const own = h.shareFrames(0x400000, 0x10000);
    assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
    h.writeU32Data(0x40000c, 0x410000);
    // Code far from the loop's bytes, in the same page: inc edx; hlt
    h.writePhysical(0x410800, Uint8Array.of(0x42, 0xf4));
    h.writeReg32('eip', 0x410800);
    h.runSlice(1);
    h.cork().noteHot(0x410800, 0);
    await h.cork().translatePending();
    assert.equal(h.cork().pages.get(0x410) & 2, 2, 'the page holds translated code');
    /** The times the loop left before an access. @param {number} turns */
    const left = async turns=>{
        const before = h.corkDiagnostics().untranslatedBy.held;
        for (const [name, value] of Object.entries({ ebx: 0x410000, ecx: turns, eip: 0x20000 }))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        while (h.readReg32('ecx') !== 0)
        {
            h.runSlice(5_000);
            h.cork().noteHot(0x20000, 0);
            await h.cork().translatePending();
        }
        return h.corkDiagnostics().untranslatedBy.held - before;
    };
    await left(10_000);
    assert.equal(h.corkDiagnostics().tabled, 1);
    assert.equal(await left(50_000), 0);
});

test('a page past 4 GiB of a process in one run is held for a reader, and a store there waits',
    async()=>{
        const FAR = 0x140000000;
        const run = await createMemory({ memory: { hot: SPACE_RAM, window: 2 ** 31 } });
        const h = spaceHost({ run, bits: 64, space: SPACE_64, cork: { flatSpace: true,
            clock: 'virtual' } });
        assert.ok(h.back(0x20000, 0x30000) && h.back(FAR, FAR + 0x10000));
        // L: mov [rbx], ecx; dec ecx; jnz L; hlt
        h.writePhysical(0x20000, Uint8Array.of(0x89, 0x0b, 0xff, 0xc9, 0x75, 0xfa, 0xf4));
        /** @param {number} turns */
        const loop = async turns=>{
            h.writeReg64('rbx', BigInt(FAR));
            h.writeReg32('ecx', turns);
            h.writeReg32('eip', 0x20000);
            while (h.readReg32('ecx') !== 0 && h.fault() === null)
            {
                h.runSlice(2_000);
                h.cork().noteHot(0x20000, 0);
                await h.cork().translatePending();
            }
        };
        await loop(20_000);
        assert.equal(h.corkDiagnostics().framesMapped, false);
        assert.equal(h.holdPages(FAR, 0x1000, true), true);
        assert.equal(h.pagesHeld(FAR, 0x1000), true);
        let waited = 0;
        h.onHeldPage(()=>{
            waited++;
            return h.holdPages(FAR, 0x1000, false);
        });
        await loop(1_000);
        assert.deepEqual([h.fault(), waited, h.readU32(FAR)], [null, 1, 1]);
        assert.equal(h.pagesHeld(FAR, 0x1000), false);
    });

for (const [bits, away] of /** @type {const} */ ([[32, false], [64, false], [32, true],
    [64, true]]))
{
    test(`cold code run between two hot turns leads esp off the run, and no plain access follows:`
        + ` ${bits} bits${away ? ', a page of it away' : ''}`, async()=>{
        const [LOOP, COLD, WORDS] = [0x20000, 0x28000, 0x600000];
        const [STACK, OFF] = [0x110000, 0x60010000];
        const u32 = (/** @type {number} */ value)=>[...new Uint8Array(
            Int32Array.of(value).buffer)];
        // The interpreter runs the cold code from inside wasm, and hands over there too.
        const h = spaceHost({ run: await createMemory({ memory: { hot: SPACE_RAM,
            window: 2 ** 31 } }), ...bits === 64 ? { bits, space: SPACE_64 } : {},
        stack: [STACK - 0x10000, STACK + 0x10000],
        cork: { flatSpace: true, looseStacks: true, clock: 'virtual',
            hotThreshold: 128 } });
        for (const at of [LOOP, STACK - 0x10000, STACK, WORDS, OFF - 0x10000, OFF])
        {
            assert.ok(h.back(at, at + 0x10000));
        }
        // L: push ecx; pop eax; add ebx, eax; dec ecx; jz out; test cx, 0xfff; jnz L;
        // jmp [WORDS]; out: hlt
        h.writePhysical(LOOP, Uint8Array.from([0x51, 0x58, 0x01, 0xc3, 0xff, 0xc9, 0x74, 0x0e,
            0x66, 0xf7, 0xc1, 0xff, 0x0f, 0x75, 0xf1,
            ...bits === 64 ? [0xff, 0x24, 0x25] : [0x90, 0xff, 0x25], ...u32(WORDS), 0xf4]));
        // cmp ecx, 0x20000; ja L; mov esp, [WORDS + 8]; jmp L
        const cold = [0x81, 0xf9, ...u32(0x20000), 0x0f, 0x87, ...u32(LOOP - COLD - 12),
            ...bits === 64 ? [0x48] : [], 0x8b, 0x24, 0x25, ...u32(WORDS + 8)];
        h.writePhysical(COLD, Uint8Array.from([...cold,
            0xe9, ...u32(LOOP - COLD - cold.length - 5)]));
        h.writePhysical(WORDS, new Uint8Array(BigUint64Array.of(BigInt(COLD), BigInt(OFF))
            .buffer));
        const turns = 0x40000;
        for (const [name, value] of Object.entries({ eax: 0, ebx: 0, ecx: turns, esp: STACK,
            eip: LOOP }))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        h.holdStack(STACK - 0x10000, STACK + 0x10000);
        if (away)
        {
            // Most of a file mapped is not read yet: accesses test their pages, the stack's not.
            assert.ok(h.source(0x1000000, 0x2100000, testSource()));
            h.runSlice(1);
            assert.equal(h.cork().readsChecked(), true);
        }
        assert.equal(h.cork().stacksLoose(), true);
        h.cork().noteHot(LOOP, 0, 256);
        await h.cork().translatePending();
        while (!h.halted() && h.fault() === null)
        {
            h.runSlice(1e6);
        }
        assert.deepEqual([h.fault(), h.readReg32('ebx') >>> 0],
            [null, turns * (turns + 1) / 2 % 2 ** 32]);
        const { stackLeft, exits } = h.corkDiagnostics();
        assert.deepEqual([stackLeft, exits.interpreted], [1, 1]);
    });
}

test('a stack not held, or that nobody named, has its stores tested once a page is away', async()=>{
    for (const held of [true, false])
    {
        const h = spaceHost({ run: await createMemory({ memory: { hot: SPACE_RAM,
            window: 2 ** 31 } }), stack: [0x100000, 0x120000],
        cork: { flatSpace: true, looseStacks: true, clock: 'virtual' } });
        assert.ok(h.back(0x20000, 0x30000) && h.back(0x100000, 0x120000));
        held && h.holdStack(0x100000, 0x120000);
        // push eax; pop eax; hlt
        h.writePhysical(0x20000, Uint8Array.of(0x50, 0x58, 0xf4));
        const turn = (esp = 0x110000)=>{
            h.writeReg32('esp', esp);
            h.writeReg32('eip', 0x20000);
            h.runSlice(100);
        };
        turn();
        assert.equal(h.cork().stacksLoose(), true, 'with all there');
        assert.ok(h.source(0x1000000, 0x2100000, testSource()));
        turn();
        turn();
        assert.equal(h.cork().readsChecked(), true);
        assert.equal(h.cork().stacksLoose(), held);
        if (held)
        {
            // A fiber's, named as the thread moves to it and so held, then one nobody names.
            assert.ok(h.back(0x140000, 0x180000));
            h.nameStack(0x140000, 0x150000);
            turn(0x148000);
            assert.equal(h.cork().stacksLoose(), true, 'a fiber\'s held');
            h.nameStack(0, 0);
            turn(0x168000);
            assert.equal(h.cork().stacksLoose(), false, 'one nobody named');
        }
    }
});

test('a region gone to the frame table is taken so from the store, never flat first', async()=>{
    const records = new Map();
    const store = { get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        getNow: (/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {any} */ value)=>{
            records.set(key, value);
        } };
    /** A run of the loop over memory off the run: the times it left there, and what was made. */
    const runs = async()=>{
        const memory = await createMemory({ memory: { hot: SPACE_RAM, window: 2 ** 31 } });
        const h = spaceHost({ run: memory, cork: { flatSpace: true, clock: 'virtual', store } });
        assert.ok(h.back(0x20000, 0x30000) && h.back(0x400000, 0x420000));
        const own = h.shareFrames(0x400000, 0x10000);
        assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
        h.writeU32Data(0x400000, 1);
        // L: add eax, [ebx]; dec ecx; jnz L; hlt
        h.writePhysical(0x20000, Uint8Array.of(0x03, 0x03, 0x49, 0x75, 0xfb, 0xf4));
        for (const [name, value] of Object.entries({ eax: 0, ebx: 0x410000, ecx: 100_000,
            eip: 0x20000 }))
        {
            h.writeReg32(/** @type {'eax'} */ (name), value);
        }
        while (h.readReg32('ecx') !== 0)
        {
            h.runSlice(5_000);
            h.cork().noteHot(0x20000, 0);
            await h.cork().translatePending();
        }
        assert.equal(h.readReg32('eax'), 100_000);
        const { runMisses, tabled } = h.corkDiagnostics();
        return { runMisses, tabled };
    };
    assert.deepEqual(await runs(), { runMisses: 8, tabled: 1 });
    assert.deepEqual(await runs(), { runMisses: 0, tabled: 0 }, 'warm');
});

/**
 * A loop that begins with its read, L: add eax, [ebx]; dec ecx; jnz L; hlt, run by the table.
 *
 * @param {object} [cork]
 */
async function readsAtEntry(cork = {}){
    const h = spaceHost({ run: await spaceRun(), cork: { clock: 'virtual', ...cork } });
    assert.ok(h.back(0x20000, 0x30000) && h.back(0x400000, 0x420000)
        && h.back(0x600000, 0x610000));
    // The frame after the data's is another's, so it lies elsewhere.
    const own = h.shareFrames(0x600000, 0x10000);
    assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
    h.writePhysical(0x20000, Uint8Array.of(0x03, 0x03, 0x49, 0x75, 0xfb, 0xf4));
    return { h,
        /** @param {number} ebx @param {number} ecx */
        async turns(ebx, ecx){
            for (const [name, value] of Object.entries({ ebx, ecx, eip: 0x20000 }))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            while (h.readReg32('ecx') !== 0)
            {
                h.runSlice(1_000);
                h.cork().noteHot(0x20000, 0);
                await h.cork().translatePending();
            }
            h.wake();
        },
        told(){
            const { framesClosed, untranslatedBy, cacheHits } = h.corkDiagnostics();
            return { formed: framesClosed, held: untranslatedBy.held, hits: cacheHits };
        } };
}

test('a region that asks which pages are closed is taken so from the store, one made before the'
    + ' asking is not', async()=>{
    /** @type {Map<string, any>} */
    const records = new Map();
    const store = { get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        getNow: (/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {any} */ value)=>{
            records.set(key, value);
        } };
    const seen = [];
    for (const closed of [false, true, true])
    {
        const { h, turns, told } = await readsAtEntry({ store });
        h.writeU32Data(0x400000, 1);
        closed && h.pageAccess(0x408000, 0x1000, false);
        await turns(0x400000, 100_000);
        assert.equal(h.readReg32('eax'), 100_000);
        seen.push(told());
    }
    const [open, first, warm] = seen;
    assert.deepEqual(open, { formed: 0, held: 0, hits: 0 });
    assert.ok(first.formed === 1 && first.held > 0 && first.held < 500 && first.hits > 0,
        JSON.stringify(first));
    assert.ok(warm.formed === 0 && warm.held === 0 && warm.hits > 0, JSON.stringify(warm));
});

test('a region that has left at its entry for a seam asks for a page closed later', async()=>{
    const { h, turns, told } = await readsAtEntry();
    await turns(0x400000, 1000);
    // Two bytes in each frame: left for the interpreter each turn, whatever it is formed as -
    // without its windows from the 64th on, what is left of that slice interpreted.
    for (let k = 0; k < 3; k++)
    {
        await turns(0x40fffe, 150);
    }
    assert.equal(told().formed, 0);
    const before = told().held;
    assert.ok(before >= 290, `${before} at the seam`);
    h.pageAccess(0x408000, 0x1000, false);
    await turns(0x400000, 50_000);
    assert.ok(told().formed === 1 && told().held - before < 500, JSON.stringify(told()));
});

test('a loop over a frame another keeps from its home reads the table, and finds it there',
    async()=>{
        // L: add eax, [ebx]; dec ecx; jnz L; hlt - by a clock of instructions: within a second.
        const { h, run } = await flatHost([0x03, 0x03, 0x49, 0x75, 0xfb, 0xf4],
            { clock: 'virtual' });
        const { pages } = /** @type {any} */ (run);
        const held = pages.takeHome(pages.homesAt + 0x50);
        assert.ok(held !== null);
        pages.placed(held.page);
        assert.ok(h.back(0x500000, 0x510000));
        h.writeU32Data(0x500000, 1);
        /** @param {number} turns @returns {Promise<number>} the times it left the code */
        const left = async turns=>{
            const exits = ()=>{
                const { fault, untranslated } = h.corkDiagnostics().exits;
                return fault + untranslated;
            };
            const before = exits();
            const registers = { eax: 0, ebx: 0x500000, ecx: turns, eip: 0x20000 };
            for (const [name, value] of Object.entries(registers))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            while (h.readReg32('ecx') !== 0)
            {
                h.runSlice(100_000);
                h.cork().noteHot(0x20000, 0);
                await h.cork().translatePending();
            }
            assert.equal(h.readReg32('eax'), turns);
            return exits() - before;
        };
        const missed = await left(800_000);
        assert.ok(missed >= 8 && missed < 100, `${missed} times`);
        const away = h.corkDiagnostics();
        assert.deepEqual([away.framesMapped, away.runLeft, away.runHomes.strays,
            away.runHomes.largest], [false, null, 1, [{ frame: 0x50, length: 1 }]]);
        pages.give(held.page);
        for (let turn = 0; turn < 400 && h.corkDiagnostics().runHomes.wentHome === 0; turn++)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
            h.runSlice(1);
        }
        const home = h.corkDiagnostics();
        assert.deepEqual([home.framesMapped, home.runHomes.strays, home.runHomes.wentHome],
            [false, 0, 1]);
        assert.ok(await left(100_000) < 100, 'found at home');
    });

/**
 * A loop of accesses drawn from `seed` to a page at its home, by esi, and at a second address,
 * by edi and esp: what it leaves in the registers and on the page depends on each.
 * @param {number} seed
 */
function mixedLoop(seed){
    let state = seed;
    const draw = (/** @type {number} */ n)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * n);
    };
    const at = ()=>[draw(256) & 0xfc, draw(8), 0, 0];
    const forms = [
        ()=>[0x03, 0x84, 0x9e, ...at()], //                      add eax, [esi+ebx*4+at]
        ()=>[0x89, 0x84, 0x9f, ...at()], //                      mov [edi+ebx*4+at], eax
        ()=>[0x01, 0x96, ...at()], //                            add [esi+at], edx
        ()=>[0x33, 0x94, 0x9f, ...at()], //                      xor edx, [edi+ebx*4+at]
        // push eax; push [edi+at]; pop edx; pop ebp
        ()=>[0x50, 0xff, 0xb7, ...at(), 0x5a, 0x5d],
        ()=>[0xdb, 0x87, ...at(), 0xdb, 0x9e, ...at()], //       fild [edi+at]; fistp [esi+at]
        // movdqu xmm0, [edi+at]; movdqu [esi+at], xmm0
        ()=>[0xf3, 0x0f, 0x6f, 0x87, ...at(), 0xf3, 0x0f, 0x7f, 0x86, ...at()],
        ()=>[0xc1, 0xc0, 1 + draw(30)], //                       rol eax, n
    ];
    const body = [...forms, ...forms].map(()=>forms[draw(forms.length)]()).flat();
    // inc ebx; and ebx, 255; dec ecx; jnz loop; hlt
    const loop = [...body, 0x43, 0x81, 0xe3, 255, 0, 0, 0, 0x49, 0x0f, 0x85];
    const back = -(loop.length + 4);
    return [...loop, back & 255, back >> 8 & 255, back >> 16 & 255, back >> 24 & 255, 0xf4];
}

for (const seed of [1, 2, 3, 4])
{
    test(`a region that goes over to the frame table in the middle of its loop ends as one by`
        + ` the table from its start (seed ${seed})`, async()=>{
        const code = mixedLoop(seed);
        /** @type {string[]} */
        const said = [];
        /** What the program leaves, and how many regions had gone to the table after each part.
         * @param {boolean} flatSpace */
        const leaves = async flatSpace=>{
            const h = spaceHost({ run: await createMemory({ memory: { hot: SPACE_RAM,
                window: 2 ** 31 } }), cork: { flatSpace, clock: 'virtual' },
            onRunLeft: (/** @type {string} */ why)=>said.push(why) });
            assert.ok(h.back(0x20000, 0x30000) && h.back(0x400000, 0x420000));
            h.writePhysical(0x20000, Uint8Array.from(code));
            const own = h.shareFrames(0x400000, 0x10000);
            assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
            h.writePhysical(0x400000, Uint8Array.from({ length: 0x3000 },
                (_, i)=>Math.imul(i + seed, 0x9e3779b1) >>> 24));
            const registers = { eax: seed, ebx: 0, ecx: 120_000, edx: 1, ebp: 0, esi: 0x400000,
                edi: 0x410000, esp: 0x418000, eip: 0x20000 };
            for (const [name, value] of Object.entries(registers))
            {
                h.writeReg32(/** @type {'eax'} */ (name), value);
            }
            const gone = new Set();
            while (h.readReg32('ecx') !== 0)
            {
                h.runSlice(20_000);
                assert.equal(h.fault(), null);
                h.cork().noteHot(0x20000, 0);
                await h.cork().translatePending();
                gone.add(h.corkDiagnostics().tabled);
                assert.equal(h.corkDiagnostics().framesMapped, !flatSpace);
            }
            return { gone: [...gone], left: [...['eax', 'ebx', 'edx', 'ebp', 'esp']
                .map(name=>h.readReg32(/** @type {'eax'} */ (name)) >>> 0), Buffer.from(h.readPhysical(0x400000, 0x10000))
                .toString('base64')] };
        };
        const crossed = await leaves(true);
        const table = await leaves(false);
        assert.ok((crossed.gone.at(-1) ?? 0) > 0, 'over in the middle');
        assert.deepEqual(table.gone, [0]);
        assert.deepEqual(crossed.left, table.left);
        assert.deepEqual(said, []);
    });
}

// An allocation backed over a frame given back and the held frame beside it (a heap's
// block freed and placed again, a texture lent from the next frame): the held frame is
// neither moved nor opened.
test('a range backed again over a held frame leaves the held frame where it lies, held',
    async()=>{
        const h = spaceHost({ run: await spaceRun() });
        assert.equal(h.back(0x40000000, 0x40020000), true);
        assert.equal(h.back(0x20000, 0x30000), true, 'the code frame');
        h.writePhysical(0x40010800, Uint8Array.of(0x5a, 0x5a, 0x5a, 0x5a));
        const placedBefore = h.placed(0x40010800);
        assert.equal(h.holdPages(0x40010000, 0x1000, true), true);
        h.unback(0x40000000, 0x40010000);
        assert.equal(h.back(0x40000ff0, 0x40010900), true);
        assert.equal(h.placed(0x40010800), placedBefore, 'the held frame where it was');
        // mov [0x40010800], eax; hlt
        h.writePhysical(0x20000, Uint8Array.of(0xa3, 0x00, 0x08, 0x01, 0x40, 0xf4));
        h.writeReg32('eax', 0x1234);
        h.writeReg32('eip', 0x20000);
        /** @type {number[]} */
        const waited = [];
        h.onHeldPage((/** @type {number} */ address)=>{
            waited.push(address, h.readU32(0x40010800));
            h.holdPages(0x40010000, 0x1000, false);
            return true;
        });
        h.runSlice(100);
        assert.equal(h.fault(), null);
        assert.deepEqual(waited, [0x40010800, 0x5a5a5a5a], 'the store waited for the hold');
    });

// A region adds a stack's delta checking its bounds alone (decisions.md B13): a thread's
// stack is pinned while it is one, and let go of as its frames are given back.
test('the stack of a thread is pinned until its frames are given back', async()=>{
    const pageFile = testPageFile();
    const h = spaceHost({ pageFile, run: await spaceRun() });
    assert.equal(h.back(0x40000000, 0x40020000), true);
    assert.equal(h.pinRange(0x40000000, 0x40020000), true);
    assert.equal(h.pinRange(0x40000000, 0x40020000), true, 'named again: pinned once');
    const frames = h.frames();
    frames.trim(1 << 20);
    frames.evictNow(0x40000000, 0x20000);
    frames.settle();
    assert.equal(pageFile.out.size, 0, 'neither trimmed nor put out');
    h.unback(0x40000000, 0x40020000);
    assert.equal(frames.figures().pinsNow, 0, 'let go of with its frames');
    assert.throws(()=>h.writePhysical(0x40000000, Uint8Array.of(1)), /no region holds/);
});

test('frames kept for another thread are brought back and stay until they are let go of; one that'
    + ' cannot come is counted', async()=>{
    const pageFile = testPageFile();
    const h = spaceHost({ pageFile, run: await spaceRun() });
    const base = 0x40000000;
    assert.equal(h.back(base, base + 0x40000), true);
    [0, 1, 2, 3].forEach(k=>h.writePhysical(base + k * 0x10000, Uint8Array.of(0x50 + k)));
    const frames = h.frames();
    const putOut = ()=>{
        frames.evictNow(base, 0x40000);
        frames.settle();
        return pageFile.out.size;
    };
    assert.equal(putOut(), 4);
    // From the middle of one to the middle of another, the space's end past them.
    const { missing, letGo } = h.keepFrames(base + 0x18000, base + 0x50000);
    assert.equal(missing, 1);
    assert.equal(frames.figures().pinsNow, 3);
    pageFile.out.clear();
    putOut();
    assert.equal(pageFile.out.size, 0, 'none of them goes');
    // A stack among them is pinned by itself, and stays so.
    assert.equal(h.pinRange(base + 0x20000, base + 0x30000), true);
    letGo();
    assert.equal(frames.figures().pinsNow, 1);
    assert.equal(putOut(), 2);
    assert.deepEqual([1, 2, 3].map(k=>h.readPhysical(base + k * 0x10000, 1)[0]),
        [0x51, 0x52, 0x53]);
});

test('a stack put out before it is named is brought back and pinned, in a RAM with no page free',
    async()=>{
        const run = await createMemory({ memory: { hot: SPACE_RAM, limit: 2 * SPACE_RAM } });
        const pageFile = testPageFile();
        /** @type {string[]} */
        const losses = [];
        const h = spaceHost({ pageFile, run,
            onLoss: (/** @type {string} */ detail)=>losses.push(detail) });
        assert.equal(h.back(0x40000000, 0x40020000), true);
        h.writePhysical(0x40000000, Uint8Array.of(1, 2, 3, 4));
        // Frames that can go for the stack, and nothing free.
        assert.equal(h.back(0x41000000, 0x41080000), true);
        for (let at = 0x41000000; at < 0x41080000; at += 0x10000)
        {
            h.writePhysical(at, Uint8Array.of(9));
        }
        const frames = h.frames();
        assert.equal(frames.evictNow(0x40000000, 0x20000), 2);
        frames.settle();
        while (run.pages.take() !== null)
        {
            // The rest is another's.
        }
        // Asked as a call of the program asks: in its section, which its own put-outs wait for.
        assert.equal(h.viewStands(h.readPhysical(0x41000000, 4), 0x41000000), true);
        assert.equal(h.pinRange(0x40000000, 0x40020000), true, losses.join('; '));
        assert.equal(frames.figures().pinsNow, 2);
        assert.deepEqual([...h.readPhysical(0x40000000, 4)], [1, 2, 3, 4]);
        assert.deepEqual(losses, []);
    });

test('a run pinned for a reader comes back from the page file first, stays while it is read, and'
    + ' can go again after', async()=>{
    const pageFile = testPageFile();
    /** @type {string[]} */
    const losses = [];
    const h = spaceHost({ pageFile, run: await spaceRun(),
        onLoss: (/** @type {string} */ detail)=>losses.push(detail) });
    assert.equal(h.back(0x40000000, 0x40020000), true);
    h.writePhysical(0x40000000, Uint8Array.of(1, 2, 3, 4));
    const frames = h.frames();
    assert.equal(frames.evictNow(0x40000000, 0x20000), 2);
    frames.settle();
    assert.equal(h.pinRun(0x40001000, 0x40011000), true);
    const at = h.placed(0x40000000);
    assert.deepEqual([...h.ramView(at + 4, true).subarray(at, at + 4)], [1, 2, 3, 4],
        'its bytes are where it is told to lie');
    frames.trim(1 << 20);
    assert.equal(frames.evictNow(0x40000000, 0x20000), 0, 'it does not leave');
    assert.equal(h.placed(0x40000000), at);
    // Another reader of the same frame, and one of the two ends.
    assert.equal(h.pinRun(0x40008000, 0x40009000), true);
    h.unpinRun(0x40001000, 0x40011000);
    assert.equal(frames.figures().pinsNow, 1);
    h.unpinRun(0x40008000, 0x40009000);
    assert.equal(frames.figures().pinsNow, 0);
    assert.equal(frames.evictNow(0x40000000, 0x20000), 2, 'and goes as any other');
    assert.deepEqual(losses, []);
});

test('a run freed while a reader holds it stays where the reader reads it, and that is said',
    async()=>{
        /** @type {string[]} */
        const losses = [];
        const h = spaceHost({ pageFile: testPageFile(), run: await spaceRun(),
            onLoss: (/** @type {string} */ detail)=>losses.push(detail) });
        assert.equal(h.back(0x40000000, 0x40010000), true);
        h.writePhysical(0x40000000, Uint8Array.of(7));
        assert.equal(h.pinRun(0x40000000, 0x40010000), true);
        const at = h.placed(0x40000000);
        h.unback(0x40000000, 0x40010000);
        assert.equal(h.ramView(at + 1, true)[at], 7, 'nobody else was given its page');
        assert.match(losses.join(), /freed while pinned/);
    });

test('a run lies where its own process has it, and a process that ends with one held gives its'
    + ' pages back', async()=>{
    /** The pages free once both are done with theirs. @param {boolean} pins */
    const freeAfter = async pins=>{
        const run = await spaceRun();
        const first = spaceHost({ run });
        const child = spaceHost({ run });
        for (const [h, byte] of /** @type {[any, number][]} */ ([[first, 1], [child, 2]]))
        {
            assert.equal(h.back(0x40000000, 0x40020000), true);
            h.writePhysical(0x40000000, Uint8Array.of(byte));
            assert.equal(!pins || h.pinRun(0x40000000, 0x40020000), true);
            const at = h.placed(0x40000000);
            assert.equal(h.ramView(at + 1, true)[at], byte);
        }
        assert.equal(child.endSpace(), true);
        if (pins)
        {
            first.unpinRun(0x40000000, 0x40020000);
        }
        first.unback(0x40000000, 0x40020000);
        return first.framesFree();
    };
    assert.equal(await freeAfter(true), await freeAfter(false));
});

test('a run that finds no room is refused, and nothing is lost by it', async()=>{
    const run = await createMemory({ memory: { hot: SPACE_RAM, limit: 2 * SPACE_RAM } });
    /** @type {string[]} */
    const losses = [];
    const h = spaceHost({ pageFile: testPageFile(), run,
        onLoss: (/** @type {string} */ detail)=>losses.push(detail) });
    assert.equal(h.back(0x40000000, 0x40020000), true);
    const frames = h.frames();
    assert.equal(frames.evictNow(0x40000000, 0x20000), 2);
    frames.settle();
    while (run.pages.take() !== null)
    {
        // All the rest is another's, and stays.
    }
    assert.equal(h.pinRun(0x40000000, 0x40020000), false);
    assert.equal(frames.figures().pinsNow, 0);
    assert.deepEqual(losses, []);
});

// One RAM for several processes: each its own range past the RAM (`slotAt`), the RAM's
// frames taken from one account in the run's header (`ramHeader`). A frame is never
// given twice, whichever process or executor asks, and a process gone gives back every
// frame it held, the others' as they were.
test('processes in one memory take the RAM\'s frames from one account, never one twice, and'
    + ' one gone gives all of its own back', async()=>{
    const run = await spaceRun();
    const a = spaceHost({ executors: 2, run });
    const a1 = spaceHost({ executors: 2, executor: 1, run, ...a.makeRoomFor(1) });
    const beforeB = a.framesFree();
    const b = spaceHost({ run });
    assert.ok(b.slotAt() > a.slotAt(), 'each process its own range of frames');
    const free = a.framesFree();
    for (let k = 0; k < 8; k++)
    {
        assert.equal(a.back(0x40000000 + k * 0x10000, 0x40010000 + k * 0x10000), true);
        assert.equal(a1.back(0x50000000 + k * 0x10000, 0x50010000 + k * 0x10000), true);
        assert.equal(b.back(0x40000000 + k * 0x10000, 0x40010000 + k * 0x10000), true);
    }
    /** @param {any} h @param {number} base */
    const framesOf = (h, base)=>Array.from({ length: 8 },
        (_, k)=>h.placed(base + k * 0x10000) >>> 16);
    const ofA = [...framesOf(a, 0x40000000), ...framesOf(a, 0x50000000)];
    const ofB = framesOf(b, 0x40000000);
    assert.equal(new Set([...ofA, ...ofB]).size, 24, 'no frame given twice');
    // Each 256 MiB chunk of a space a frame is backed in has a state page (Cellar's): a's
    // two, b's one.
    assert.equal(free - a.framesFree(), 24 + 3, 'the one account counts them all');
    for (const at of [0x40000000, 0x50000000])
    {
        a.writePhysical(at + 8, Uint8Array.of(0xa5));
    }
    b.writePhysical(0x40000008, Uint8Array.of(0x5b));
    assert.equal(b.giveBackAll(), 8);
    assert.equal(b.framesFree(), beforeB - 16 - 2, 'every frame of the one gone given back,'
        + ' its own range too: the frames of the first and their state pages are what is held');
    assert.deepEqual([...a.readPhysical(0x40000008, 1), ...a.readPhysical(0x50000008, 1)],
        [0xa5, 0xa5], 'the other\'s as they were');
    // Its own range is free again too: a frame apart at a time, the lowest free each,
    // until they reach past it into its RAM's.
    const count = beforeB - free + 8;
    /** @param {number} k */
    const apart = k=>0x60000000 + k * 0x100000;
    for (let k = 0; k < count; k++)
    {
        assert.equal(a.back(apart(k), apart(k) + 0x10000), true);
    }
    const reused = Array.from({ length: count }, (_, k)=>a.placed(apart(k)) >>> 16)
        .indexOf(ofB[0]);
    assert.ok(reused >= 0, 'given to another');
    assert.deepEqual([...a.readPhysical(apart(reused) + 8, 1)], [0],
        'zeroed as it was given');
});

// A process's own range (its state page, tables, the other executors' pages) is taken
// from the run's frames and the machine's memory: a process gone gives it back with its
// frames, or an installer's children would eat the bottle one range each.
test('processes made and ended on one memory give their own ranges back, pages and machine'
    + ' memory', async()=>{
    const run = await spaceRun();
    const memoryBudget = testAccount();
    const first = spaceHost({ run, memoryBudget });
    const free = first.framesFree();
    const used = first.machineMemory().used;
    for (let k = 0; k < 4; k++)
    {
        const child = spaceHost({ executors: 2, run, memoryBudget });
        assert.ok(child.framesFree() < free, 'the child took its range');
        assert.equal(child.back(0x40000000, 0x40010000), true);
        child.giveBackAll();
        assert.equal(first.framesFree(), free, `child ${k}: every page given back`);
        assert.equal(first.machineMemory().used, used, `child ${k}: the machine's memory too`);
    }
});

// A frame of the space pinned by another opening - a lend the graphics worker reads in
// place - is the process's too at its exit: every pin goes, and the range comes back.
test('a process gone with a frame another opening pinned still gives its range back', async()=>{
    const run = await spaceRun();
    const memoryBudget = testAccount();
    const first = spaceHost({ run, memoryBudget });
    const free = first.framesFree();
    const child = spaceHost({ executors: 2, run, memoryBudget });
    assert.equal(child.back(0x40000000, 0x40010000), true);
    assert.equal(child.frames().pin(0x40000000, 4096), 'ok');
    child.giveBackAll();
    assert.equal(first.framesFree(), free, 'every page given back');
});

// Its space ends once no thread is inside a section of it. A thread that may not block - a
// page's - is told that it has not yet; its pages given then were another process's while
// the space still wrote them.
test('a process whose space has not ended keeps its range until it has', async t=>{
    const run = await spaceRun();
    const memoryBudget = testAccount();
    const first = spaceHost({ run, memoryBudget });
    const free = first.framesFree();
    const used = first.machineMemory().used;
    const child = spaceHost({ run, memoryBudget });
    const [from, pages] = [child.slotAt() / 65536, /** @type {any} */ (run).pages];
    assert.equal(child.back(0x10000, 0x20000), true);
    // mov dx, 0x1234; out dx, eax; hlt
    child.writePhysical(0x11000, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
    child.writeReg32('eip', 0x11000);
    const wait = t.mock.method(Atomics, 'wait', ()=>{
        throw new TypeError('Atomics.wait cannot be called in this context');
    });
    /** @type {any} */
    let inside = null;
    child.onTrap(()=>{
        child.stop();
        child.giveBackAll();
        inside = { ended: child.endSpace(), taken: pages.taken(from),
            used: first.machineMemory().used };
    });
    child.wake?.();
    child.runSlice(100);
    assert.deepEqual([inside.ended, inside.taken], [false, true], 'its pages are its own yet');
    assert.ok(inside.used > used, 'and charged');
    /** @type {string[]} */
    const lost = [];
    await spaceEnded({ endSpace: ()=>false }, detail=>lost.push(detail), 1);
    assert.match(lost.join(), /keeps its memory/, 'one that never ends is said');
    let asked = 0;
    await spaceEnded({ endSpace: ()=>++asked > 1 && child.endSpace() }, detail=>lost.push(detail));
    assert.deepEqual([asked, lost.length], [2, 1], 'the thread out of its section, it ends');
    assert.equal(first.framesFree(), free, 'every page given back');
    assert.equal(first.machineMemory().used, used);
    assert.equal(child.endSpace(), true, 'once');
    assert.equal(first.framesFree(), free);
    wait.mock.restore();
});

// V8 hands a thread the buffer it saw before another thread grew the memory: an executor
// whose memory grew elsewhere reads the frames given there whole, not cut at the old end.
test('an executor reads frames another one was given past the end its stale buffer says', async()=>{
    const run = await spaceRun();
    const first = spaceHost({ executors: 2, run });
    const second = spaceHost({ executors: 2, executor: 1,
        run: { ...run, memory: seenAsNow(structuredClone(run.memory)) },
        ...first.makeRoomFor(1) });
    for (let k = 0; k < 16; k++)
    {
        assert.equal(first.back(0x40000000 + k * 0x10000, 0x40010000 + k * 0x10000), true);
    }
    const last = 0x40000000 + 15 * 0x10000 + 8;
    first.writePhysical(last, Uint8Array.of(0x5a));
    const at = second.placed(last);
    assert.equal(second.ramView(at + 1)?.[at], 0x5a);
    assert.deepEqual([...second.readPhysical(last, 1)], [0x5a]);
});

test('a frame 4 GiB above the null frame, its low half the same, is backed, its place changing'
    + ' too', async()=>{
    const run = await createMemory({ memory: { hot: 4.5 * 2 ** 30 } });
    const h = spaceHost({ run });
    assert.equal(h.back(0x20000, 0x30000), true);
    const nullPage = engine.nullFrameOf(h.stateLayout()) / 0x10000;
    // Every page taken but the one there.
    const { pages } = /** @type {any} */ (run);
    for (let length = 2 ** 15; length >= 1; length /= 2)
    {
        while ((length === 1 ? pages.take() : pages.takeRun(length)) !== null)
        {
            // None left of that length.
        }
    }
    pages.give(nullPage + 0x10000);
    const at = 0x400000;
    assert.equal(h.back(at, at + 0x10000), true);
    assert.equal(h.placed(at), (nullPage + 0x10000) * 0x10000);
    // A page of it closed: the entry has CHECK, and why.
    h.pageAccess(at + 0x8000, 4096, false);
    const held = ()=>[true, false].map(on=>h.holdPages(at, 4096, on));
    assert.deepEqual(held(), [true, true]);
    // As it stands between the two writes of a change: CHECK, and no reason beside it.
    const words = new Int32Array(run.memory.buffer, h.framesAt() + at / 0x10000 * 8, 1);
    const entry = words[0];
    words[0] = entry & ~0xffff | FRAME_CHECK | FRAME_SEAM;
    assert.deepEqual(held(), [true, true]);
    words[0] = entry;
    // mov dword [at], 0x5a; hlt
    h.writePhysical(0x20000, Uint8Array.of(0xc7, 0x05, 0, 0, 0x40, 0, 0x5a, 0, 0, 0, 0xf4));
    h.writeReg32('eip', 0x20000);
    h.runSlice(100);
    assert.equal(h.fault(), null);
    assert.equal(h.readPhysical(at, 1)[0], 0x5a);
    run.close();
});

// Translated code keeps a frame's delta in a local while its region runs (Cellar's quiet): a
// frame taken from the table is not given again while another executor is inside the
// slice it was in when the frame was taken, so its stores land in a frame nobody holds.
test('a frame given back is not given again before the other executors leave their slices',
    async()=>{
        const run = await spaceRun();
        const first = spaceHost({ executors: 2, run });
        const second = spaceHost({ executors: 2, executor: 1, run,
            ...first.makeRoomFor(1) });
        assert.equal(first.back(0x20000, 0x30000), true, 'the code\'s frame');
        assert.equal(first.back(0x40000000, 0x40010000), true);
        const frame = first.placed(0x40000000) >>> 16;
        // mov dx, 0x1234; out dx, eax; hlt - the other executor stops in a trap mid-slice.
        second.writePhysical(0x20000, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
        first.writePhysical(0x20100, Uint8Array.of(0xf4));
        /** @type {number[]} */
        const takenInside = [];
        second.onTrap(()=>{
            first.unback(0x40000000, 0x40010000);
            assert.equal(first.back(0x50000000, 0x50010000), true);
            takenInside.push(first.placed(0x50000000) >>> 16);
        });
        second.writeReg32('eip', 0x20000);
        second.runSlice(100);
        assert.equal(takenInside.length, 1, 'the trap ran');
        assert.notEqual(takenInside[0], frame, 'not given while the other executor was inside');
        // The other executor has left its slice: the frame goes back at this one's next.
        const free = first.framesFree();
        first.writeReg32('eip', 0x20100);
        first.runSlice(100);
        assert.equal(first.framesFree(), free + 1, 'given back after it left');
    });

test('a call into code left untranslated runs on the wasm tier in place, not through the host',
    async()=>{
        const CALLS = 3000;
        /** @param {number} value */
        const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];
        /** @param {boolean} wasmInterpreter */
        const run = async wasmInterpreter=>{
            const h = host({
                cork: { wasmInterpreter, leafCalls: false, hotThreshold: 32,
                    volatileAfter: 1, volatileHoldMs: 1e9 } });
            // mov ecx, CALLS; L: call F; dec ecx; jnz L; hlt - where F is mov [F + 7], cl;
            // mov dl, imm8; ret: a routine that writes another byte into its own code at every
            // call, left to the interpreter once a write has dropped its region.
            load(h, 0x11000, [0xb9, ...u32(CALLS), 0xe8, ...u32(0x14000 - 0x1100a),
                0x49, 0x75, 0xf8, 0xf4]);
            h.writePhysical(0x14000, Uint8Array.from([0x88, 0x0d, ...u32(0x14007), 0xb2, 0,
                0xc3]));
            while (!h.halted())
            {
                h.runSlice(100_000);
                await h.cork().translatePending();
            }
            return { ecx: h.readReg32('ecx'), count: h.instructionCount(),
                exits: h.corkDiagnostics().exits,
                left: h.corkDiagnostics().volatilePages };
        };
        const js = await run(false);
        const tier = await run(true);
        assert.deepEqual([tier.ecx, tier.count], [js.ecx, js.count], 'the same run');
        assert.deepEqual([tier.left, js.left], [1, 1], 'F\'s page is left to the interpreter');
        assert.ok(js.exits.untranslated > CALLS * 0.8, `${js.exits.untranslated} calls left`);
        assert.ok(tier.exits.untranslated + tier.exits.interpreted < CALLS * 0.1,
            `${tier.exits.untranslated} + ${tier.exits.interpreted} calls left`);
    });

test('a slice whose every access brings a page back ends by its time', ()=>{
    // A slice had its time at once: the clock is looked at after each page, or not at all.
    const h = spaceHost({ cork: { translate: false, sliceMs: 0 } });
    const FILE = 0x40000000, PAGES = 64;
    const u32 = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >>> by & 0xff);
    let brought = 0;
    assert.equal(h.source(FILE, FILE + PAGES * 0x10000, { writable: ()=>false, wait: ()=>true,
        fill: ()=>{
            brought++;
            return true;
        } }), true);
    assert.ok(h.back(0, 0x20000));
    // mov esi, FILE; mov ecx, PAGES; L: mov eax, [esi]; add esi, 0x10000; dec ecx; jnz L; hlt
    load(h, 0x11000, [0xbe, ...u32(FILE), 0xb9, ...u32(PAGES),
        0x8b, 0x06, 0x81, 0xc6, ...u32(0x10000), 0x49, 0x75, 0xf5, 0xf4]);
    let most = 0;
    for (let slices = 0; slices < 1000 && !h.halted(); slices++)
    {
        const before = brought;
        h.runSlice(1_000_000);
        most = Math.max(most, brought - before);
    }
    assert.ok(h.halted() && h.readReg32('ecx') === 0, 'every page was read');
    assert.ok(brought >= PAGES && most <= 2, `${brought} pages, ${most} in one slice`);
});

test('code met once raises the x87\'s sticky flags, whatever the engine relaxes in translated code',
    ()=>{
        for (const precise of [false, true])
        {
            const h = host({ cork: { translate: false, precise } });
            // fld1; fldz; fdivp; fnstsw ax; hlt
            load(h, 0x11000, [0xd9, 0xe8, 0xd9, 0xee, 0xde, 0xf9, 0xdf, 0xe0, 0xf4]);
            assert.equal(h.runSlice(100), 5);
            assert.equal(h.readReg32('eax') & 4, 4, `a division by zero, precise ${precise}`);
        }
    });

test('the host boots a real runtime over cork\'s own memory', ()=>{
    const h = host();
    assert.ok(h.cork(), 'the translator runtime is built');
    assert.equal(h.readReg32('eflags'), 0x2, 'the boot eflags word');
});

test('guest memory is shared, and regions translate over it',
    async()=>{
        const h = host();
        assert.ok(h.wasmMemory().buffer instanceof SharedArrayBuffer);
        // mov ecx, 1000; L: add eax, ecx; dec ecx; jnz L; hlt
        load(h, 0x11000, [0xb9, 0xe8, 0x03, 0, 0, 0x01, 0xc8, 0x49, 0x75, 0xfb, 0xf4]);
        h.cork().noteHot(0x11000, 0);
        assert.ok(await h.cork().translatePending() >= 1, 'a region was published over it');
        h.writeReg32('eip', 0x11000);
        for (let slice = 0; slice < 100 && !h.halted(); slice++)
        {
            h.runSlice(10_000);
        }
        assert.equal(h.readReg32('eax'), 500500);
        assert.deepEqual(/** @type {any} */ (h.cork().diagnostics()).refused?.batch, undefined,
            'and no batch refused');
    });

test('an access to a page held again each time it is let go of is a fault after 10 s, said', t=>{
    /** @type {string[]} */
    const lost = [];
    const h = host({ onLoss: (/** @type {string} */ detail)=>lost.push(detail) });
    load(h, 0x11000, [0xa3, 0x00, 0x00, 0x20, 0x00, 0xf4]); // mov [0x200000], eax; hlt
    assert.equal(h.holdPages(0x200000, 4096, true), true);
    let ms = 0;
    let asked = 0;
    t.mock.method(performance, 'now', ()=>ms);
    h.onHeldPage(()=>{
        ms += 500;
        asked++;
        return true;
    });
    h.writeReg32('eip', 0x11000);
    h.runSlice(1000);
    assert.equal(asked, 20);
    assert.equal(h.fault()?.address, 0x200000);
    assert.equal(lost.length, 1, lost.join('; '));
    assert.match(lost[0], /page 0x200000 was held again each time/);
});

test('an ask of another executor the handler puts off is asked again at the guest\'s next back'
    + ' edge, the guest running on between', async()=>{
    // The process's executor answering inside a routine that holds a lock the
    // answer takes waited for itself (the Direct3D device's, 200 ms a time):
    // put off, the ask comes back once the guest has gone on a step.
    const h = host({ executors: 2 });
    assert.equal(h.interruptible, true);
    // mov ecx, 100; L: inc edx; dec ecx; jnz L; hlt
    load(h, 0x11000, [0xb9, 100, 0, 0, 0, 0x42, 0x49, 0x75, 0xfc, 0xf4]);
    h.cork().noteHot(0x11000, 0);
    assert.ok(await h.cork().translatePending() >= 1);
    /** @type {number[]} */
    const asked = [];
    h.onInterrupt(()=>{
        asked.push(h.readReg32('edx'));
        return asked.length > 3;
    });
    h.writeReg32('eip', 0x11000);
    h.writeReg32('edx', 0);
    h.interruptProcess();
    for (let slice = 0; slice < 10 && !h.halted(); slice++)
    {
        h.runSlice(10_000);
    }
    assert.equal(h.halted(), true, 'the loop ran to its end');
    assert.equal(h.readReg32('edx'), 100);
    assert.equal(asked.length, 4, `asked until answered, and no more: ${asked}`);
    assert.ok(asked.every((edx, at)=>at === 0 || edx > asked[at - 1]),
        `the guest went on between asks: ${asked}`);
});

test('a process of several executors translates on its own executor for the shared layout, and'
    + ' one alone for its own', ()=>{
    // One translation for every executor of the process: the process's own made
    // its own, and code run there and on another executor was translated twice.
    const several = host({ executors: 2 });
    assert.equal(/** @type {any} */ (several.cork().diagnostics()).emitLayout,
        engine.sharedLayout(several.stateLayout()).id);
    const alone = host();
    assert.equal(/** @type {any} */ (alone.cork().diagnostics()).emitLayout,
        alone.stateLayout().id, 'one executor keeps its constant addresses');
});

test('a translated loop that stores nothing sees the interrupt word another thread stores, and'
    + ' leaves at its next back edge', async()=>{
    // The word is read with a plain load (`spentTest`): a compiler that took it
    // out of such a loop would run this one's four billion rounds.
    const { Worker } = await import('node:worker_threads');
    const h = host({ executors: 2 });
    // mov ecx, -1; L: dec ecx; jnz L; hlt
    load(h, 0x11000, [0xb9, 0xff, 0xff, 0xff, 0xff, 0x49, 0x75, 0xfd, 0xf4]);
    h.cork().noteHot(0x11000, 0);
    assert.ok(await h.cork().translatePending() >= 1);
    assert.ok(h.cork().entryOf(0x11000, 0) >= 0, 'translated');
    let seenAt = 0;
    h.onInterrupt(()=>{
        seenAt++;
        h.stop();
        return true;
    });
    // The word's place in the whole memory: the block's own offset into it.
    const at = (h.block().byteOffset + /** @type {number} */ (h.blockLayout().interrupt)) >>> 2;
    const worker = new Worker(`const { workerData } = require('node:worker_threads');
        setTimeout(()=>Atomics.store(new Int32Array(workerData.buffer), workerData.at,
            0x7fffffff), 100);`, { eval: true, workerData: { buffer: h.wasmMemory().buffer, at } });
    h.writeReg32('eip', 0x11000);
    const retired = h.runSlice(2 ** 31 - 1);
    await worker.terminate();
    assert.ok(seenAt > 0, 'the word was answered');
    // Counted, not timed: left inside the loop with the slice's budget not
    // spent. A word read once before the loop leaves only at the budget's end,
    // 2^31 - 1 instructions, a second or two of this thread's work against the
    // other's 100 ms; a wall bound on the run held the two threads' turns on a
    // busy machine to it as well.
    assert.ok(retired < 2 ** 31 - 1, `left after ${retired} instructions, inside its budget`);
    assert.equal(h.halted(), false, 'inside the loop');
});

test('the interpreter stops only at an entry for the top the machine has', async()=>{
    const h = host();
    // fld1; hlt -- translated at top 0 alone.
    load(h, 0x11000, [0xd9, 0xe8, 0xf4]);
    h.cork().noteHot(0x11000, 0);
    assert.ok(await h.cork().translatePending() >= 1, 'the top 0 region formed');
    assert.ok(h.cork().entryOf(0x11000, 0) >= 0);
    assert.equal(h.cork().entryOf(0x11000, 1), -1, 'no region for top 1');
    // The machine stands at the same address with top 1: the entry compiled
    // for top 0 is no answer, so the interpreter runs the code and leaves the
    // top its own fld1 wrote (0), not the region's static (7).
    h.block()[h.blockLayout().x87Top] = 1;
    h.writeReg32('eip', 0x11000);
    assert.equal(h.runSlice(100), 2, 'the interpreter ran fld1 and hlt');
    assert.equal(h.block()[h.blockLayout().x87Top], 0, 'the machine top, not the region top');
});

test('only a jump target is a hot start, not where a slice stopped', ()=>{
    const h = host({ cork: { translate: false, hotThreshold: 2 } });
    // mov ecx, 3; nop; nop; L: dec ecx; jnz L; hlt
    load(h, 0x11000, [0xb9, 3, 0, 0, 0, 0x90, 0x90, 0x49, 0x75, 0xfd, 0xf4]);
    const runtime = h.cork();
    /** @type {number[]} */
    const noted = [];
    runtime.noteHot = (/** @type {number} */ address)=>{
        noted.push(address);
    };
    // Twice through the straight line one instruction a slice, every slice
    // starting where the last one stopped, then the loop to its end.
    for (let pass = 0; pass < 2; pass++)
    {
        h.writeReg32('eip', 0x11000);
        for (let i = 0; i < 3; i++)
        {
            h.runSlice(1);
        }
    }
    h.runSlice(100);
    assert.deepEqual(noted, [0x11007], 'the loop head its jnz reached twice, and nothing else');
});

test('hotness is a rate: a start met once in hundreds of instructions cools before it is hot,'
    + ' a loop stays hot, and a threshold past what a count holds is held to its ceiling', ()=>{
    // L: mov ecx, 200; M: dec ecx; jnz M; jmp L -- L once a pass of about 400.
    /** @param {Record<string, any>} cork */
    const notedWith = cork=>{
        const h = host({ cork: { translate: false, wasmInterpreter: false, ...cork } });
        load(h, 0x11000, [0xb9, 200, 0, 0, 0, 0x49, 0x75, 0xfd, 0xeb, 0xf6]);
        const runtime = h.cork();
        /** @type {Set<number>} */
        const noted = new Set();
        runtime.noteHot = (/** @type {number} */ address)=>{
            noted.add(address);
        };
        h.writeReg32('eip', 0x11000);
        for (let slice = 0; slice < 200; slice++)
        {
            h.runSlice(100);
        }
        return noted;
    };
    const counted = notedWith({ hotThreshold: 4 });
    assert.ok(counted.has(0x11000) && counted.has(0x11005), 'by count both are hot');
    const rate = notedWith({ hotThreshold: 4, hotDecay: 128 });
    assert.ok(rate.has(0x11005), 'the loop is hot as a rate');
    assert.ok(!rate.has(0x11000), 'the start met once a pass cools first');
    assert.ok(notedWith({ hotThreshold: 1024 }).has(0x11005),
        'a threshold no count reaches is held to the ceiling');
});

test('the interpreter forgets the runs it no longer meets as the program goes on', ()=>{
    let forgot = 0;
    const h = host({ engine: { ...engine, forgetRuns: (/** @type {object} */ state)=>{
        forgot++;
        engine.forgetRuns(state);
    } }, cork: { translate: false, wasmInterpreter: false, hotDecay: 128 } });
    load(h, 0x11000, [0xb9, 200, 0, 0, 0, 0x49, 0x75, 0xfd, 0xeb, 0xf6]);
    h.writeReg32('eip', 0x11000);
    /** @param {number} instructions */
    const run = instructions=>{
        for (let ran = 0; ran < instructions; ran += 1000)
        {
            h.runSlice(1000);
        }
    };
    run(128 * 100);
    assert.equal(forgot, 0, 'not before its time');
    run(128 * 128 * 3);
    assert.ok(forgot >= 2 && forgot <= 4, `${forgot} times in three times as long`);
});

test('a function translated at one x87 top is asked for at another it is called at later on',
    async()=>{
        await engine.loadInterpreter();
        const h = host({ cork: { worker: false, leafCalls: false } });
        const [MAIN, F] = [0x11000, 0x14000];
        const le = (/** @type {number} */ value)=>[...new Uint8Array(
            Uint32Array.of(value).buffer)];
        // F: mov edx, 3; fld1; K: fadd st0, st0; dec edx; jnz K; fstp dword [0x20000]; ret --
        // counted to the most a count holds before the first translation comes, as anything a
        // load runs hot is.
        h.writePhysical(F, Uint8Array.from([0xba, ...le(3), 0xd9, 0xe8, 0xd8, 0xc0, 0x4a, 0x75,
            0xfb, 0xd9, 0x1d, ...le(0x20000), 0xc3]));
        // MAIN: xor ebx, ebx; mov ecx, 5000; L: call F; dec ecx; jnz L; test ebx, ebx; jnz END;
        // inc ebx; fld1; mov ecx, 200000; jmp L; END: fstp st0; hlt
        load(h, MAIN, [0x31, 0xdb, 0xb9, ...le(5000), 0xe8, ...le(F - (MAIN + 12)), 0x49,
            0x75, 0xf8, 0x85, 0xdb, 0x75, 0x0a, 0x43, 0xd9, 0xe8, 0xb9, ...le(200_000),
            0xeb, 0xea, 0xdd, 0xd8, 0xf4]);
        // Slices as long as a game's: the host meets no start of its own but at their ends.
        for (let slices = 0; !h.halted() && slices < 100; slices++)
        {
            h.runSlice(1 << 21);
            await h.cork().translatePending();
        }
        assert.ok(h.halted());
        const { retired } = /** @type {any} */ (h.corkDiagnostics());
        assert.ok(retired > 0.9 * h.instructionCount(),
            `${retired} of ${h.instructionCount()} translated`);
    });

test('hot counts halved keep a start that ran at 1 at least: a region is formed of what ran',
    ()=>{
        // Halved to nothing, a start read as never run, and a region was cut there:
        // crc-x87 moved between its regions 70 604 times a run against 4.
        const counts = new Uint8Array(96);
        counts.set([0, 1, 2, 3, 64, 255, 0, 0, 7]);
        // A run of ones alone, and one whose last count is the only one to halve.
        counts.fill(1, 32, 64);
        counts[95] = 200;
        const words = new Uint32Array(counts.buffer);
        /** @param {(count: number) => number} halved */
        const by = halved=>[...counts].map(count=>(count === 0 ? 0 : Math.max(1, halved(count))));
        const once = by(count=>count >> 1);
        halveCounts(words, 1);
        assert.deepEqual([...counts], once);
        const gone = by(()=>0);
        halveCounts(words, 8);
        assert.deepEqual([...counts], gone);
    });

test('by default a start is a candidate once jumped to 64 times: a start met 40 times is not', ()=>{
    // Doom 3's demo to 40 G instructions, 2 runs an arm: a threshold of 2 and no decay
    // made 179-180 MB of wasm and held 145-150; 64 with counts halved every 2^27
    // instructions 108-111 MB and 82-87.
    const h = host({ cork: { translate: false, wasmInterpreter: false } });
    // mov ecx, 40; L: dec ecx; jnz L; hlt
    load(h, 0x11000, [0xb9, 40, 0, 0, 0, 0x49, 0x75, 0xfd, 0xf4]);
    /** @type {number[]} */
    const noted = [];
    h.cork().noteHot = (/** @type {number} */ address)=>{
        noted.push(address);
    };
    h.writeReg32('eip', 0x11000);
    h.runSlice(1000);
    assert.deepEqual(noted, []);
});

test('eflags read through the host folds the record a region left, a write replaces it',
    async()=>{
        const h = host();
        // cmp eax, ebx; hlt -- translated, so the region leaves its record.
        load(h, 0x11000, [0x39, 0xd8, 0xf4]);
        h.cork().noteHot(0x11000, 0);
        assert.ok(await h.cork().translatePending() >= 1);
        h.writeReg32('eax', 1);
        h.writeReg32('ebx', 2);
        h.writeReg32('eip', 0x11000);
        h.runSlice(100);
        assert.equal(h.readReg32('eflags') & 0x81, 0x81, 'CF and SF of 1 - 2');
        h.writeReg32('eflags', 0x202);
        assert.equal(h.readReg32('eflags'), 0x202, 'the written word, no record over it');
    });

test('a hlt ends the slice and the next slice goes on after it, as the timer interrupt does',
    ()=>{
        const h = host();
        // hlt; jmp -3 -- the idle loop a scheduler parks the processor in.
        load(h, 0x11000, [0xf4, 0xeb, 0xfd]);
        h.writeReg32('eip', 0x11000);
        assert.equal(h.runSlice(100), 1, 'the hlt retired and ended the slice');
        assert.equal(h.halted(), true);
        assert.equal(h.readReg32('eip'), 0x11001, 'eip past the hlt');
        assert.equal(h.runSlice(100), 2, 'the next slice runs the jump and halts again');
        assert.equal(h.halted(), true);
        assert.equal(h.runSlice(100), 2);
    });

test('a loop whose stores reach translated code goes on to its end', async()=>{
    const h = host();
    // A region on the data page: its code makes the page's stores notes.
    h.writePhysical(0x13100, Uint8Array.from([0xc3]));
    h.cork().noteHot(0x13100, 0);
    // mov esi, 0x13000; mov ecx, 64; L: mov eax, [esi]; mov [esi+4], eax;
    // add esi, 8; dec ecx; jnz L; hlt -- the loop's two accesses are one
    // group, whose window meets the code at 0x13100.
    load(h, 0x11000, [0xbe, 0x00, 0x30, 0x01, 0, 0xb9, 64, 0, 0, 0,
        0x8b, 0x06, 0x89, 0x46, 0x04, 0x83, 0xc6, 0x08, 0x49, 0x75, 0xf5, 0xf4]);
    h.cork().noteHot(0x11000, 0);
    assert.ok(await h.cork().translatePending() >= 2);
    h.writeReg32('eip', 0x11000);
    // The group's check leaves for the host, which interprets the access;
    // an exit the epilogue probed straight back into the same entry spun
    // there for ever with the budget untouched.
    for (let slice = 0; slice < 100 && !h.halted(); slice++)
    {
        h.runSlice(10_000);
    }
    assert.equal(h.halted(), true, 'the loop ran to its hlt');
    assert.equal(h.readReg32('ecx'), 0);
    assert.equal(h.readReg32('esi'), 0x13200);
});

test('a trap a region leaves for with x87 held in its locals runs the handler', async()=>{
    const h = host();
    // fld1; mov dx, 0x1234; mov eax, 0x55; out dx, eax; int3 -- a hook stub that
    // holds EIP, reached with the x87 stack live: the handler moves EIP on.
    load(h, 0x11000, [0xd9, 0xe8, 0x66, 0xba, 0x34, 0x12, 0xb8, 0x55, 0, 0, 0, 0xef, 0xcc]);
    h.writePhysical(0x11100, Uint8Array.from([0xf4]));
    /** @type {number[]} */
    const seen = [];
    h.onTrap((/** @type {number} */ value)=>{
        seen.push(value);
        h.writeReg32('eip', 0x11100);
    });
    h.cork().noteHot(0x11000, 0);
    assert.ok(await h.cork().translatePending() >= 1);
    h.writeReg32('eip', 0x11000);
    h.runSlice(100);
    assert.deepEqual(seen, [0x55]);
    assert.equal(h.readReg32('eip'), 0x11101, 'where the handler put EIP, then its hlt');
});

test('a context carries the flags, the x87 block and fsBase field for field', ()=>{
    const h = host();
    const layout = h.blockLayout();
    const block = h.block();
    const view = new DataView(block.buffer, block.byteOffset, block.byteLength);
    view.setUint32(layout.eflags, 0x246, true);
    view.setUint32(layout.fsBase, 0x7ffde000, true);
    view.setFloat64(layout.x87, 1.5, true);
    view.setUint8(layout.x87Top, 7);
    view.setUint16(layout.x87Status, 0x3840, true);
    const context = h.captureContext();
    assert.equal(context.fsBase, 0x7ffde000);
    block.fill(0);
    h.restoreContext(context);
    assert.equal(view.getUint32(layout.eflags, true), 0x246);
    assert.equal(view.getUint32(layout.fsBase, true), 0x7ffde000);
    assert.equal(view.getFloat64(layout.x87, true), 1.5);
    assert.equal(view.getUint8(layout.x87Top), 7);
    assert.equal(view.getUint16(layout.x87Status, true), 0x3840);
});

test('a host write into a translated page invalidates the region', async()=>{
    const h = host();
    const runtime = h.cork();
    h.writePhysical(0x11000, Uint8Array.from([0xb8, 1, 0, 0, 0, 0xf4]));
    runtime.noteHot(0x11000);
    assert.equal(await runtime.translatePending(), 1, 'the region was formed');
    assert.equal(runtime.holdsPage(0x11000 >>> 12), true);
    h.writePhysical(0x11000, Uint8Array.from([0x90]));
    assert.equal(runtime.holdsPage(0x11000 >>> 12), false, 'the host write dropped it');
});

test('bytes taken as written drop the region over them and are not written again', async()=>{
    // A host swap, or a worker's write into the shared RAM, is in the memory
    // already: told, the region goes; the bytes, which another executor may
    // have stored to since, are left as they are.
    const h = host();
    const runtime = h.cork();
    h.writePhysical(0x11000, Uint8Array.from([0xb8, 1, 0, 0, 0, 0xf4]));
    runtime.noteHot(0x11000);
    assert.equal(await runtime.translatePending(), 1, 'the region was formed');
    const ram = /** @type {Uint8Array} */ (h.ramView());
    ram[0x11001] = 2;
    h.wrote(0x11000, 4);
    assert.equal(runtime.holdsPage(0x11000 >>> 12), false, 'the write it was told of dropped it');
    assert.deepEqual([...h.readPhysical(0x11000, 6)], [0xb8, 2, 0, 0, 0, 0xf4], 'nothing copied');
});

test('code the host rewrites between two calls of it runs as written; a host write beside it'
    + ' leaves it translated', async()=>{
    const h = host();
    const runtime = h.cork();
    // call F; mov ebx, eax; mov dx, 0x1234; out dx, eax; call F; hlt -- F (0x11100): mov eax,
    // 1; ret, translated before the program starts; the trap's handler rewrites F's immediate.
    load(h, 0x11000, [0xe8, 0xfb, 0x00, 0, 0, 0x89, 0xc3, 0x66, 0xba, 0x34, 0x12, 0xef,
        0xe8, 0xef, 0x00, 0, 0, 0xf4]);
    h.writePhysical(0x11100, Uint8Array.from([0xb8, 1, 0, 0, 0, 0xc3]));
    runtime.noteHot(0x11100);
    assert.equal(await runtime.translatePending(), 1);
    /** @type {boolean[]} */
    const held = [];
    h.onTrap(()=>{
        // An answer into the stack's page, where nothing of the translator's is.
        h.writeData(0x2fff00, Uint8Array.from([1, 2, 3, 4]));
        h.fillData(0x2fff04, 0, 8);
        held.push(runtime.entryOf(0x11100) >= 0);
        h.writeData(0x11101, Uint8Array.from([7]));
        held.push(runtime.entryOf(0x11100) >= 0);
    });
    for (let slice = 0; slice < 10 && !h.halted(); slice++)
    {
        h.runSlice(1000);
    }
    assert.equal(h.halted(), true);
    assert.deepEqual(held, [true, false],
        'kept past the write beside it, dropped by the one into it');
    assert.equal(h.readReg32('ebx'), 1, 'the first call ran the code as translated');
    assert.equal(h.readReg32('eax'), 7, 'the second ran the code the host wrote');
});

test('newContext under cork positions eip and esp', async()=>{
    const { cpuModule } = await import('../module.js');
    const log = await testLog();
    const api = await cpuModule.create({
        engineUrl: ENGINE_URL, memorySize: MEMORY, memoryBudget: testAccount(),
    }, /** @type {any} */ ({ requireApi: (/** @type {string} */ name)=>(name === 'cache' ? roomy.api
        : log), provide: ()=>{} }));
    try
    {
        await api.boot();
        const context = api.newContext({ entry: 0x401000, stackTop: 0x80000 });
        api.restoreContext(context, 0);
        assert.equal(api.readReg32('eip'), 0x401000);
        assert.equal(api.readReg32('esp'), 0x80000);
        assert.equal(api.readReg32('eflags'), 0x202,
            'interrupts enabled and nothing else, as a new thread on Windows');
    }
    finally
    {
        await cpuModule.dispose();
    }
});

test('a tight loop run with no frame to feed the translator is translated in its stretch', ()=>{
    const h = host();
    // mov ecx, 400000; L: add eax, ecx; xor ebx, eax; dec ecx; jnz L; hlt -- every
    // note of the loop's head falls in its first 20000 interpreted instructions,
    // and only slices of the scheduler's quantum run it, as a loader's do.
    load(h, 0x11000, [0xb9, 0x80, 0x1a, 0x06, 0x00, 0x01, 0xc8, 0x31, 0xc3, 0x49, 0x75, 0xf9,
        0xf4]);
    let retired = h.runSlice(100_000);
    while (!h.halted())
    {
        retired += h.runSlice(100_000);
    }
    assert.equal(retired, 1 + 400_000 * 4 + 1);
    assert.ok(h.cork().counters().translatedShare > 0.98,
        `translated share ${h.cork().counters().translatedShare}`);
});

test('an engine with no interpreter in JavaScript runs a program, and refuses one told to use it',
    ()=>{
        const inJs = ['interpret', 'blockState', 'interpret64', 'blockState64', 'forgetRuns'];
        const apart = Object.fromEntries(Object.entries(engine)
            .filter(([name])=>!inJs.includes(name)));
        assert.equal(Object.keys(apart).length, Object.keys(engine).length - 5);
        for (const bits of [32, 64])
        {
            const wide = bits === 64 ? { bits } : {};
            const h = host({ engine: apart, ...wide, cork: { translate: false } });
            // mov ecx, 2000; L: sub ecx, 1; jnz L; hlt
            load(h, 0x11000, [0xb9, 0xd0, 7, 0, 0, 0x83, 0xe9, 1, 0x75, 0xfb, 0xf4]);
            for (let slices = 0; !h.halted() && slices < 1000; slices++)
            {
                h.runSlice(100_000);
            }
            assert.ok(h.halted());
            assert.equal(h.readReg32('ecx'), 0);
            assert.throws(()=>host({ engine: apart, ...wide, cork: { wasmInterpreter: false } }),
                /no interpreter in JavaScript, which wasmInterpreter: false runs on/);
        }
    });

test('a slow slice accounts for itself only when the translator\'s timings are asked for', ()=>{
    // mov dx, 0x1234; out dx, eax; hlt -- the port's handler holds the slice past
    // its 20 ms floor, as a host call the program waits on does.
    for (const timings of [false, true])
    {
        // The host's own time slice: what ends this one is its time.
        const h = host({ cork: { translate: false, timings, sliceMs: undefined } });
        h.onTrap(()=>{
            const until = performance.now() + 25;
            while (performance.now() < until)
            {
                // the host call's own time
            }
        });
        load(h, 0x11000, [0x66, 0xba, 0x34, 0x12, 0xef, 0xf4]);
        // The slice ends past the handler, its time spent, before the hlt.
        assert.equal(h.runSlice(100), 2);
        const stalls = /** @type {any} */ (h.cork().diagnostics()).stalls;
        assert.deepEqual(stalls.map((/** @type {{ what: string }} */ one)=>one.what.split(' ')[0]),
            timings ? ['slice'] : [], `timings ${timings}`);
    }
});

test('a fresh thread\'s block starts at 0x27f and MXCSR 0x1f80, not its creator\'s modes', ()=>{
    const h = host();
    h.restoreX87State({ top: 5, empty: 0x1f, control: 0x007f, status: 0x21,
        raw: new Uint8Array(128).fill(0x40) });
    h.writeMxcsr(0x9fc0); // flush to zero and denormals are zero
    h.writeReg32('ebx', 0x1234);
    const context = h.captureContext();
    freshThreadFpu(context);
    h.restoreContext(context);
    const x87 = h.x87State();
    assert.equal(x87.control, 0x27f);
    assert.equal(x87.top, 0);
    assert.equal(x87.empty, 0xff);
    assert.equal(x87.status, 0);
    assert.equal(h.readMxcsr(), 0x1f80);
    assert.equal(h.readReg32('ebx'), 0x1234, 'the rest of the template stays');
});

test('rdtsc counts the guest\'s clock once one is given, at CORK_TSC_MHZ, never backward', t=>{
    t.mock.method(performance, 'now', ()=>1000);
    const h = host();
    const perMs = BigInt(CORK_TSC_MHZ) * 1000n;
    let ms = 5000;
    h.useGuestClock(()=>ms);
    /** @returns {bigint} edx:eax after rdtsc; hlt */
    const read = ()=>{
        load(h, 0x11000, [0x0f, 0x31, 0xf4]);
        h.writeReg32('eip', 0x11000);
        h.wake?.();
        h.runSlice(10);
        return BigInt(h.readReg32('edx') >>> 0) << 32n | BigInt(h.readReg32('eax') >>> 0);
    };
    const first = read();
    assert.equal(first, 5000n * perMs);
    ms = 5100;
    h.publishGuestClock();
    const second = read();
    assert.equal(second - first, 100n * perMs);
    const third = read();
    assert.ok(third > second, 'the guest clock standing still, the counter still moves on');
    ms = 0;
    h.publishGuestClock();
    assert.equal(read(), third + 1n, 'an earlier sample cannot take back a tick past 32 bits');
});

test('the engine reads the time-stamp counter in the guest\'s milliseconds, past what the program'
    + ' was last told and before what it is told next', t=>{
    t.mock.method(performance, 'now', ()=>1000);
    const h = host();
    let ms = 5000;
    h.useGuestClock(()=>ms);
    const read = ()=>{
        load(h, 0x11000, [0x0f, 0x31, 0xf4]);
        h.writeReg32('eip', 0x11000);
        h.wake?.();
        h.runSlice(10);
        return (h.readReg32('edx') >>> 0) * 2 ** 32 + (h.readReg32('eax') >>> 0);
    };
    const cell = new Float64Array(2);
    const counts = ()=>{
        h.readTimeStamp(cell, 1);
        return Math.round(cell[1] * CORK_TSC_MHZ * 1000);
    };
    let last = read();
    for (let round = 0; round < 20; round++)
    {
        // The clock stands, as within a slice, then moves, then is found behind the counter.
        ms += [0, 0, 7, -3][round % 4];
        h.publishGuestClock();
        for (const next of [counts(), counts(), read(), read()])
        {
            assert.ok(next > last, `round ${round}: ${next} after ${last}`);
            last = next;
        }
    }
});

test('rdtsc goes on with the host from the moment the guest\'s clock was moved, to a credit\'s cap',
    t=>{
        let at = 1000;
        t.mock.method(performance, 'now', ()=>at);
        const h = host();
        const perMs = CORK_TSC_MHZ * 1000;
        let ms = 5000;
        const read = ()=>{
            load(h, 0x11000, [0x0f, 0x31, 0xf4]);
            h.writeReg32('eip', 0x11000);
            h.wake?.();
            h.runSlice(10);
            return ((h.readReg32('edx') >>> 0) * 2 ** 32 + (h.readReg32('eax') >>> 0)) / perMs;
        };
        h.useGuestClock(()=>ms);
        // A turn that worked for 40 ms before it asks has had them already: counted from
        // the first look, they came all at once with the next turn.
        at += 40;
        assert.equal(Math.round(read()), 5040);
        at += 160;
        assert.equal(Math.round(read()), 5200, 'translating, a turn is as long');
        at += 150;
        assert.equal(Math.round(read()), 5000 + CLOCK_CREDIT_CAP_MS, 'as much as will be credited');
        ms += CLOCK_CREDIT_CAP_MS;
        h.publishGuestClock();
        assert.equal(Math.round(read()), 5250, 'and the credit is no step');
        at += 3;
        assert.equal(Math.round(read()), 5253);
    });

test('the RAM lent to the memory layer is the machine\'s own, byte 0 at address 0', ()=>{
    const h = host();
    const ram = h.ramView();
    h.writePhysical(0x12000, new Uint8Array([0x78, 0x56, 0x34, 0x12]));
    assert.equal(new DataView(ram.buffer, ram.byteOffset).getUint32(0x12000, true), 0x12345678);
    ram[0x13000] = 0xab;
    assert.equal(h.readU32(0x13000) & 0xff, 0xab, 'and a byte written in place reads back');
    assert.equal(h.ramView(), ram, 'one view for the life of the machine');
});

test('addresses below closedBelow fault on a fetch and a store; none are closed by default',
    ()=>{
        // call [0x20100], whose word is zero: a call through a null pointer.
        const call = [0xff, 0x15, 0x00, 0x01, 0x02, 0x00, 0xf4];
        const closed = host({ closedBelow: 0x10000 });
        load(closed, 0x20000, call);
        closed.runSlice(100);
        assert.equal(closed.fault()?.eip, 0, 'the fetch at address zero faults');

        // mov [0x10], eax; hlt
        const store = host({ closedBelow: 0x10000 });
        load(store, 0x20000, [0xa3, 0x10, 0, 0, 0, 0xf4]);
        store.runSlice(100);
        assert.equal(store.fault()?.eip, 0x20000, 'the store faults at its instruction');

        const open = host();
        load(open, 0x20000, [0xa3, 0x10, 0, 0, 0, 0xf4]);
        assert.equal(open.runSlice(100), 2);
        assert.equal(open.fault(), null);
    });

for (const translated of [false, true])
{
    test(`the engine's pages under 64 KiB are closed to the guest's stores, the rest of the range`
        + ` is not, ${translated ? 'translated' : 'interpreted'}`, async()=>{
        // Guest RAM starts at the memory's start, and the engine's part of the
        // state page lies in the range a Windows program never maps:
        // a store there faults rather than rewriting the machine's registers.
        const store = host({ cork: { translate: translated } });
        const before = store.block().slice();
        // mov [eax+4], eax; hlt -- with eax the state page's own address.
        load(store, 0x20000, [0x89, 0x40, 0x04, 0xf4]);
        store.writeReg32('eax', store.block().byteOffset);
        if (translated)
        {
            store.cork().noteHot(0x20000, 0);
            assert.ok(await store.cork().translatePending() >= 1);
        }
        store.runSlice(100);
        const fault = store.fault();
        assert.equal(fault?.vector, 14, 'a page fault');
        assert.equal(fault?.eip, 0x20000, 'at the store');
        assert.equal(fault?.address, store.block().byteOffset + 4);
        const registers = store.blockLayout().regs;
        assert.deepEqual([...store.block().slice(registers + 4, registers + 8)],
            [...before.slice(registers + 4, registers + 8)], 'ECX as it was');

        // mov [0x54], eax; mov ebx, [0x58]; mov [0x8000], eax; hlt -- the first page,
        // and the range past the engine's pages, read and take a store as before:
        // a mixer thread reads through a pointer not yet set.
        const low = host({ cork: { translate: translated } });
        load(low, 0x20000, [0xa3, 0x54, 0, 0, 0, 0x8b, 0x1d, 0x58, 0, 0, 0,
            0xa3, 0x00, 0x80, 0, 0, 0xf4]);
        low.writeReg32('eax', 0x1234);
        low.writeReg32('ebx', -1);
        if (translated)
        {
            low.cork().noteHot(0x20000, 0);
            assert.ok(await low.cork().translatePending() >= 1);
        }
        low.runSlice(100);
        assert.equal(low.fault(), null);
        assert.deepEqual([low.readU32(0x54), low.readU32(0x8000)], [0x1234, 0x1234]);
        assert.equal(low.readReg32('ebx'), 0, 'a zero, not the engine\'s');
    });
}

test('a host write across the engine\'s pages, the whole RAM made new, leaves the machine as it'
    + ' was', ()=>{
    for (const wasmInterpreter of [false, true])
    {
        const h = host({ cork: { translate: false, wasmInterpreter } });
        h.writeReg32('ebx', 0x1234);
        const before = h.block().slice();
        h.writePhysical(0, new Uint8Array(MEMORY));
        h.writeData(0x800, new Uint8Array(0x8000).fill(0x5a));
        h.fillData(0, 0xa5, 0x6000);
        assert.deepEqual(h.block(), before, 'the state block');
        assert.equal(h.readU32(0x800), 0xa5a5a5a5, 'the guest\'s first page took the writes');
        assert.equal(h.readU32(0x5000), 0xa5a5a5a5, 'and the range past the engine\'s pages');
        // mov ecx, 2000; L: dec ecx; jnz L; hlt -- the interpreter runs on.
        load(h, 0x20000, [0xb9, 0xd0, 0x07, 0, 0, 0x49, 0x75, 0xfd, 0xf4]);
        for (let slices = 0; !h.halted() && slices < 1000; slices++)
        {
            h.runSlice(1 << 16);
        }
        assert.equal(h.instructionCount(), 4002, `wasm interpreter ${wasmInterpreter}`);
        assert.equal(h.readReg32('ebx'), 0x1234);
    }
});

test('a dword the host writes or reads is whole to a thread on the same memory', async()=>{
    // As an x86 dword store and load are: a pointer, a count or a flag the host
    // publishes is read by guest code on another executor while it is written.
    const { Worker } = await import('node:worker_threads');
    const h = host();
    const address = 0x12004; // 4-aligned, not 8-aligned: the shared copy's byte path
    const index = (h.blockLayout().ramBase + address) / 4;
    const control = new Int32Array(new SharedArrayBuffer(16));
    const worker = new Worker(`
        const { workerData } = require('node:worker_threads');
        const words = new Int32Array(workerData.buffer);
        const control = new Int32Array(workerData.control);
        Atomics.store(control, 0, 1);
        let torn = 0;
        for (let turn = 0; Atomics.load(control, 1) === 0; turn++)
        {
            const seen = words[workerData.index];
            torn += seen !== 0 && seen !== -1 ? 1 : 0;
            // Writing for the host's reads, between its own.
            words[workerData.index + 1] = turn & 1 ? -1 : 0;
        }
        Atomics.store(control, 2, torn);
        Atomics.store(control, 0, 2);
        Atomics.notify(control, 0);
    `, { eval: true,
        workerData: { buffer: h.wasmMemory().buffer, control: control.buffer, index } });
    try
    {
        Atomics.wait(control, 0, 0, 5000);
        const zero = new Uint8Array(4);
        const ones = new Uint8Array(4).fill(0xff);
        let tornHere = 0;
        const until = performance.now() + 300;
        for (let turn = 0; performance.now() < until; turn++)
        {
            h.writeData(address, turn & 1 ? ones : zero);
            const seen = h.readU32(address + 4);
            tornHere += seen !== 0 && seen !== 0xffffffff ? 1 : 0;
        }
        Atomics.store(control, 1, 1);
        Atomics.wait(control, 0, 1, 5000);
        assert.equal(control[2], 0, 'the host\'s writes seen half written');
        assert.equal(tornHere, 0, 'the other thread\'s writes read half written');
    }
    finally
    {
        await worker.terminate();
    }
});

for (const wasmInterpreter of [true, false])
{
    test('two state blocks change places but for what each retired, '
        + (wasmInterpreter ? 'in wasm' : 'by the host'), ()=>{
        const h = host({ cork: { wasmInterpreter } });
        const ours = /** @type {Uint8Array} */ (h.block());
        const { counter, regs } = h.blockLayout();
        const other = 0x40000;
        const theirs = new Uint8Array(ours.buffer, other, ours.length + 8);
        const bytes = (/** @type {number} */ seed)=>Uint8Array.from({ length: ours.length },
            (_, k)=>Math.imul(k + seed, 0x9e3779b1) >>> 24);
        ours.set(bytes(1));
        theirs.fill(0xee);
        theirs.set(bytes(7));
        /** @param {number} seed @param {number} retired */
        const expected = (seed, retired)=>{
            const all = bytes(seed);
            all.set(bytes(retired).subarray(counter - regs, counter - regs + 4), counter - regs);
            return [...all];
        };
        h.swapBlock(other);
        assert.deepEqual([...ours], expected(7, 1));
        assert.deepEqual([...theirs], [...expected(1, 7), ...Array(8).fill(0xee)]);
        h.swapBlock(other);
        assert.deepEqual([...ours], [...bytes(1)]);
    });
}

test('a slice run inside a trap\'s handler leaves the one around it its own start', ()=>{
    const h = host();
    // mov dx, 0x1234; out dx, eax; hlt - and beside it a hlt the handler runs a slice of.
    load(h, 0x11000, [0x66, 0xba, 0x34, 0x12, 0xef, 0xf4]);
    h.writePhysical(0x12000, Uint8Array.of(0x90, 0xf4));
    h.onTrap(()=>{
        const back = h.readReg32('eip');
        h.writeReg32('eip', 0x12000);
        h.runSlice(100);
        h.writeReg32('eip', back);
    });
    h.runSlice(100);
    assert.deepEqual(h.recentSlices().slice(-2).map((/** @type {string} */ one)=>
        parseInt(one, 16)), [0x12000, 0x11000]);
});

test('what the interpreter has no code for is an invalid instruction, counted by a run with'
    + ' timings', ()=>{
    // inc eax; cli; hlt
    const code = [0x40, 0xfa, 0xf4];
    const counted = [true, false].map(timings=>{
        const h = host({ cork: { timings, wasmInterpreter: true } });
        load(h, 0x11000, code);
        h.runSlice(100);
        assert.equal(h.fault()?.vector, 6);
        assert.equal(h.eip(), 0x11001);
        return h.leftInstructions();
    });
    assert.deepEqual(counted, [['fa: 1'], null]);
});

test('interpretedSteps counts what the interpreters retired, not zero', ()=>{
    const h = host();
    // mov eax, 0; inc eax; inc eax; inc eax; hlt -- five instructions, new code, interpreted.
    load(h, 0x11000, [0xb8, 0, 0, 0, 0, 0x40, 0x40, 0x40, 0xf4]);
    assert.equal(h.interpretedSteps(), 0);
    h.runSlice(100);
    assert.ok(h.interpretedSteps() > 0, 'a frame can tell code met for the first time');
    assert.ok(h.interpretedSteps() <= h.instructionCount());
});


// A memory of its own (a harness's, never a process's: every process is a space) holds its
// whole RAM from its start and grows by nothing: there is no growing memory, with the
// engine's tables in a range of the guest's space, any more.
test('a memory of its own holds its whole RAM from its start, and never grows', ()=>{
    const MIB = 1 << 20;
    const fixed = host({ memorySize: 256 * MIB, engineArea: { at: 64 * MIB, span: 32 * MIB } });
    assert.equal(fixed.ramHeld(), 256 * MIB);
    assert.ok(fixed.wasmMemory().buffer.byteLength > 256 * MIB, 'the tables past the RAM');
    assert.equal(/** @type {any} */ (fixed).growTo, undefined);
});

/** A 64-bit space of 16 GiB, the engine's (`LONG_SPACE`): its tables fit the tests' RAM. */
const SPACE_64 = 2 ** 34;
/** Where its data lies: 12 GiB, past anything a 4 GiB layout reaches. */
const DATA_64 = 0x300000000;

/**
 * movabs rax, data; mov rcx, [rax]; add rcx, 1; mov [rax+8], rcx; mov edx, 64;
 * L: dec edx; jnz L; hlt - a read and a store past 4 GiB, then a loop to get hot.
 */
const PAST_4_GIB = [0x48, 0xb8, ...new Uint8Array(new BigUint64Array([BigInt(DATA_64)]).buffer),
    0x48, 0x8b, 0x08, 0x48, 0x83, 0xc1, 0x01, 0x48, 0x89, 0x48, 0x08, 0xba, 0x40, 0, 0, 0,
    0xff, 0xca, 0x75, 0xfc, 0xf4];

test('a framed long mode layout needs a space wider than 4 GiB', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    assert.throws(()=>spaceHost({ bits: 64, space: 2 ** 32, run }), /state page/);
});

test('long mode retries even a low address by its page fault when its frame is away',
    async t=>{
        const run = await spaceRun();
        t.after(()=>run.close());
        const pageFile = testPageFile();
        const h = spaceHost({ bits: 64, space: SPACE_64, run, pageFile,
            cork: { wasmInterpreter: false, translate: false } });
        assert.ok(h.back(0x20000, 0x30000));
        assert.ok(h.back(0x40000000, 0x40010000));
        h.writePhysical(0x40000008, Uint8Array.of(0x5a));
        h.frames().evictNow(0x40000000, 0x10000);
        h.frames().settle();
        assert.equal(pageFile.out.size, 1);
        // mov eax, [rcx]; hlt
        h.writePhysical(0x20000, Uint8Array.of(0x8b, 0x01, 0xf4));
        h.writeReg64('rcx', 0x40000008n);
        h.writeReg64('rip', 0x20000n);
        let faults = 0;
        const runtime = h.cork();
        const reached = runtime.closedReached;
        runtime.closedReached = ()=>{
            faults++;
            reached?.();
        };
        h.runSlice(10);
        assert.ok(h.halted());
        assert.equal(h.fault(), null);
        assert.equal(h.readReg64('rax'), 0x5an);
        for (const whole of [0x8000000180000002n, 0x7fffffff00000001n, 0xffffffffffffffffn])
        {
            h.writeReg64('r11', whole);
            assert.equal(BigInt(h.readRegHalf('r11', true) >>> 0) << 32n
                | BigInt(h.readRegHalf('r11', false) >>> 0), whole);
            h.writeRegHalves('r12', h.readRegHalf('r11', false), h.readRegHalf('r11', true));
            assert.equal(h.readReg64('r12'), whole);
        }
        assert.throws(()=>h.readRegHalf('r16', true), /Unknown register/);
        assert.equal(faults, 1, 'the host reopened the faulting address before retrying');
    });

test('long mode reports a run start and its bytes at the whole address', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    const h = spaceHost({ bits: 64, space: SPACE_64, run, codeBase: 2 ** 32,
        cork: { wasmInterpreter: false, translate: false } });
    // The low dword alone would put the code at the park loop.
    const code = 0x100100000;
    assert.ok(h.back(code, code + 0x10000));
    assert.ok(h.back(0x20000, 0x30000));
    // add [rax], al; hlt
    h.writePhysical(code, Uint8Array.of(0, 0, 0xf4));
    h.writeReg64('rax', 0x20001n);
    h.writeReg64('rip', BigInt(code));
    assert.equal(h.runSlice(10), 2);
    assert.equal(h.fault(), null);
    assert.match(h.recentStarts().at(-1) ?? '', /100100000:0000f4/);
});

// A 64-bit process's space past 4 GiB is Cellar's frames as a 32-bit one's is: a frame
// there is backed, read and written by its whole address on every tier and by the host,
// put out to the page file and brought back.
for (const tier of ['JavaScript', 'wasm', 'translated'])
{
    for (const code of [0x20000, 0x140001000])
    {
        test(`a 64-bit space's frame past 4 GiB, code at 0x${code.toString(16)}, on the ${tier}`
            + ' tier: read, written and brought back from the page file', async()=>{
            const pageFile = testPageFile();
            const h = spaceHost({ bits: 64, space: SPACE_64, pageFile, run: await spaceRun(),
                ...code > 2 ** 32 ? { codeBase: 2 ** 32 } : {},
                cork: { wasmInterpreter: tier !== 'JavaScript',
                    hotThreshold: tier === 'translated' ? 1 : 1e9 } });
            const frame = Math.floor(code / 0x10000) * 0x10000;
            assert.equal(h.back(frame, frame + 0x10000), true, 'the code frame');
            assert.equal(h.back(DATA_64, DATA_64 + 0x10000), true, 'a frame at 12 GiB');
            assert.ok(h.back(0, 0x10000), 'the same frame number in the low block is resident');
            h.writePhysical(DATA_64, Uint8Array.of(0x41));
            const frames = h.frames();
            frames.evictNow(DATA_64, 0x10000);
            frames.settle();
            assert.equal(pageFile.out.size, 1, 'put out');
            h.writePhysical(code, Uint8Array.from(PAST_4_GIB));
            h.writeReg64('rip', BigInt(code));
            for (let turns = 0; turns < 100 && !h.halted(); turns++)
            {
                h.runSlice(1000);
                await h.cork().translatePending();
            }
            assert.equal(h.fault(), null, 'no fault reached the program');
            assert.equal(h.readReg64('rcx'), 0x42n, 'read past 4 GiB and added to');
            assert.deepEqual([...h.readPhysical(DATA_64 + 8, 1)], [0x42], 'stored there');
            assert.deepEqual([...h.readPhysical(DATA_64 - 2 ** 32 + 8, 1)], [0],
                'not 4 GiB below, where its low half would put it');
        });
    }
}

test('a 64-bit space keeps its frame table, page flags and kept bits for the whole space',
    async()=>{
        const h = spaceHost({ bits: 64, space: SPACE_64, run: await spaceRun() });
        const layout = h.stateLayout();
        assert.equal(layout.space, SPACE_64);
        assert.ok(layout.mmu >= h.slotAt() && layout.tables > layout.mmu + SPACE_64 / 2 ** 14,
            'the frame table, a dword a frame of 16 GiB, in the process\'s own range');
        assert.equal(h.back(SPACE_64 - 0x10000, SPACE_64), true, 'its last frame');
        h.writePhysical(SPACE_64 - 1, Uint8Array.of(7));
        assert.deepEqual([...h.readPhysical(SPACE_64 - 1, 1)], [7]);
        /** @type {import('../../../system/port.js').FoldBytes} */
        const fold = h.foldPhysical;
        assert.equal(fold(SPACE_64 - 1, 1, (n, at, part)=>n + part[0], 0), 7);
        assert.throws(()=>h.writePhysical(SPACE_64 - 0x20000, Uint8Array.of(1)),
            /no region holds/, 'the frame below it not backed');
    });

test('a dword the host stores into data is one word in the RAM: beside translated code it keeps'
    + ' it, into it drops it, and unaligned it goes as bytes', async()=>{
    const h = host();
    const runtime = h.cork();
    // call F; mov ebx, eax; mov dx, 0x1234; out dx, eax; call F; hlt -- F (0x11100): mov eax,
    // 1; ret, translated before the program starts; the trap's handler stores over it.
    load(h, 0x11000, [0xe8, 0xfb, 0x00, 0, 0, 0x89, 0xc3, 0x66, 0xba, 0x34, 0x12, 0xef,
        0xe8, 0xef, 0x00, 0, 0, 0xf4]);
    h.writePhysical(0x11100, Uint8Array.from([0xb8, 1, 0, 0, 0, 0xc3]));
    runtime.noteHot(0x11100);
    assert.equal(await runtime.translatePending(), 1);
    /** @type {boolean[]} */
    const held = [];
    h.onTrap(()=>{
        h.writeU32Data(0x2fff00, 0x04030201);
        h.writeU32Data(0x2fff05, 0x08070605);
        held.push(runtime.entryOf(0x11100) >= 0);
        // b8 07 00 00: mov eax, 7, its last immediate byte and the ret left as they are.
        h.writeU32Data(0x11100, 0x000007b8);
        held.push(runtime.entryOf(0x11100) >= 0);
    });
    for (let slice = 0; slice < 10 && !h.halted(); slice++)
    {
        h.runSlice(1000);
    }
    assert.equal(h.halted(), true);
    assert.deepEqual([...h.readPhysical(0x2fff00, 9)], [1, 2, 3, 4, 0, 5, 6, 7, 8],
        'aligned and unaligned, little-endian, nothing beside them touched');
    assert.deepEqual(held, [true, false],
        'kept past the stores beside it, dropped by the one into it');
    assert.equal(h.readReg32('ebx'), 1, 'the first call ran the code as translated');
    assert.equal(h.readReg32('eax'), 7, 'the second ran the code the host stored');
});

test('an XMM register read is a copy of its lanes, and lanes written as they come are its bits',
    ()=>{
        const made = host();
        made.writeXmm(1, /** @type {any} */ ([-1, 2, 0x80000000, 4]));
        const read = made.readXmm(1);
        assert.deepEqual([...read], [0xffffffff, 2, 0x80000000, 4]);
        assert.equal(read.buffer.byteLength, 16, 'a buffer of the reader\'s own');
        read[0] = 9;
        assert.equal(made.readXmm(1)[0], 0xffffffff, 'not the register itself');
        made.writeXmm(1, Uint32Array.of(5, 6, 7, 8));
        assert.deepEqual([...made.readXmm(1)], [5, 6, 7, 8]);
        assert.deepEqual([...made.readXmm(0)], [0, 0, 0, 0], 'its neighbour untouched');
    });

for (const translated of [false, true])
{
    test(`a store into a held page waits for the hold to be let go, then is made; a held page`
        + ` reads as it is, ${translated ? 'translated' : 'interpreted'}`, async()=>{
        const machine = host({ cork: { translate: translated } });
        machine.writePhysical(0x100800, Uint8Array.of(0x5a, 0x5a, 0x5a, 0x5a));
        // mov ebx, [0x100800]; mov [0x100800], eax; mov [0x102000], eax; hlt
        load(machine, 0x20000, [0x8b, 0x1d, 0x00, 0x08, 0x10, 0x00, 0xa3, 0x00, 0x08, 0x10, 0x00,
            0xa3, 0x00, 0x20, 0x10, 0x00, 0xf4]);
        machine.writeReg32('eax', 0x1234);
        assert.equal(machine.holdPages(0x100000, 0x2000, true), true);
        assert.equal(machine.holdPages(0x100000, 0x1000, true), true, 'held again: stays');
        /** @type {number[]} */
        const waited = [];
        machine.onHeldPage((/** @type {number} */ address)=>{
            // What the hold's reader sees before it lets go: the store not made.
            waited.push(address, machine.readU32(0x100800));
            machine.holdPages(0x100000, 0x2000, false);
            return true;
        });
        if (translated)
        {
            machine.cork().noteHot(0x20000, 0);
            assert.ok(await machine.cork().translatePending() >= 1);
        }
        machine.runSlice(100);
        assert.equal(machine.fault(), null);
        assert.deepEqual(waited, [0x100800, 0x5a5a5a5a], 'one wait, before the store');
        assert.equal(machine.readReg32('ebx'), 0x5a5a5a5a);
        assert.deepEqual([machine.readU32(0x100800), machine.readU32(0x102000)], [0x1234, 0x1234]);
    });
}

// A translated store through esp tests no page while stacks are loose (cork's `looseStacks`):
// a hold there would not stop it, and a reader would read what the program stored after the
// lend - a stack array handed to glBufferData overwritten by the next call's frame.
for (const loose of [true, false])
{
    test(`a page of a thread's stack is ${loose ? 'not held while its stores through esp go'
        + ' untested' : 'held once every store there tests its page'}`, ()=>{
        const machine = host({ cork: { looseStacks: loose } });
        const stack = 0x200000;
        machine.noteStack(stack, 0x4000);
        assert.equal(machine.holdPages(stack + 0x3000, 0x2000, true),
            loose ? 'stores untested' : true,
            'a range reaching the stack\'s top page');
        assert.equal(machine.holdPages(stack + 0x4000, 0x1000, true), true, 'a page past it');
        if (!loose)
        {
            machine.holdPages(stack + 0x3000, 0x2000, false);
        }
        machine.holdPages(stack + 0x4000, 0x1000, false);
    });
}

test('an access another executor found held is offered to the holder at its whole address:'
    + ' a 64-bit one past 4 GiB is not its low dword', ()=>{
    const machine = host({ bits: 64, memorySize: 16 << 20 });
    /** @type {number[]} */
    const offered = [];
    machine.onHeldPage((/** @type {number} */ address)=>{
        offered.push(address);
        return true;
    });
    assert.equal(machine.offerHeldPage(0x7ff600005010), true);
    assert.equal(machine.offerHeldPage(0x80001000), true);
    assert.deepEqual(offered, [0x7ff600005010, 0x80001000]);
});

for (const bits of [32, 64])
{
    for (const translated of [false, true])
    {
        test(`a copy into a page whose hold another thread let go after the copy found it held`
            + ` goes on, ${bits}-bit, ${translated ? 'translated' : 'interpreted'}`, async()=>{
            const machine = host({ bits, memorySize: 16 << 20, cork: { translate: translated } });
            const source = Uint8Array.from({ length: 0x2000 }, (_, index)=>index * 7);
            machine.writePhysical(0x200000, source);
            // rep movsd; hlt: 0x2000 bytes from 0x200000 to 0xff000, into the held page.
            load(machine, 0x20000, [0xf3, 0xa5, 0xf4]);
            machine.writeReg32('esi', 0x200000);
            machine.writeReg32('edi', 0xff000);
            machine.writeReg32('ecx', 0x800);
            assert.equal(machine.holdPages(0x100000, 0x1000, true), true);
            // The memory layer's answer once the hold was let go before the access
            // reached it: no hold of its own there, the page open again.
            machine.onHeldPage(()=>{
                machine.holdPages(0x100000, 0x1000, false);
                return false;
            });
            if (translated)
            {
                machine.cork().noteHot(0x20000, 0);
                assert.ok(await machine.cork().translatePending() >= 1);
            }
            // A repeat counts each of its steps against the slice.
            for (let slice = 0; slice < 100 && !machine.halted(); slice++)
            {
                machine.runSlice(100);
            }
            assert.equal(machine.fault(), null, 'the page was open when the copy was made again');
            assert.equal(machine.halted(), true);
            assert.deepEqual([...machine.readPhysical(0xff000, 0x2000)], [...source]);
        });
    }
}

for (const bits of [32, 64])
{
    for (const translated of [false, true])
    {
        test(`a store into a page held again after its hold was waited out waits that hold out`
            + ` too, then is made, ${bits}-bit, ${translated ? 'translated' : 'interpreted'}`,
        async()=>{
            const machine = host({ bits, memorySize: 16 << 20, cork: { translate: translated } });
            // mov [0x100010], eax (a SIB with no base: one encoding at either width); hlt
            load(machine, 0x20000, [0x89, 0x04, 0x25, 0x10, 0x00, 0x10, 0x00, 0xf4]);
            machine.writeReg32('eax', 0x1234);
            assert.equal(machine.holdPages(0x100000, 0x1000, true), true);
            // The holder waits each hold out; the first time another thread holds the
            // page again before the access is made again - the next draw's lend of a
            // buffer the program is filling, on another executor.
            let waits = 0;
            machine.onHeldPage(()=>{
                waits++;
                machine.holdPages(0x100000, 0x1000, false);
                if (waits === 1)
                {
                    assert.equal(machine.holdPages(0x100000, 0x1000, true), true);
                }
                return true;
            });
            if (translated)
            {
                machine.cork().noteHot(0x20000, 0);
                assert.ok(await machine.cork().translatePending() >= 1);
            }
            for (let slice = 0; slice < 10 && !machine.halted(); slice++)
            {
                machine.runSlice(100);
            }
            assert.equal(machine.fault(), null, 'no access violation for a hold waited out');
            assert.equal(waits, 2, 'both holds waited out');
            assert.equal(machine.readU32(0x100010), 0x1234);
        });
    }
}

test('a held page the program closes stays closed when the hold ends, and a hold that is not'
    + ' let go faults as a closed page', ()=>{
    const machine = host();
    assert.equal(machine.holdPages(0x100000, 0x1000, true), true);
    assert.equal(machine.pageAccess(0x100000, 0x1000, false), true);
    machine.holdPages(0x100000, 0x1000, false);
    // mov [0x100010], eax; hlt
    load(machine, 0x20000, [0xa3, 0x10, 0x00, 0x10, 0x00, 0xf4]);
    machine.runSlice(100);
    assert.equal(machine.fault()?.address, 0x100010, 'the program\'s closure');

    const held = host();
    assert.equal(held.holdPages(0x100000, 0x1000, true), true);
    held.onHeldPage(()=>false);
    load(held, 0x20000, [0xa3, 0x10, 0x00, 0x10, 0x00, 0xf4]);
    held.runSlice(100);
    assert.equal(held.fault()?.address, 0x100010);
});

test('only a hold has a page closed and run nothing at once, whatever else is told of pages',
    async()=>{
        const { h } = await flatHost(READ, {}, { closedBelow: 0x10000, noExecuteBelow: 0x20000 });
        const flagsOf = (/** @type {number} */ at)=>h.cork().pages.get(at >>> 12);
        // Every state a page is told: with no memory, given back, past the run's homes, closed by
        // the program and opened again, shared, with translated code (`flatHost`'s).
        assert.ok(h.back(0x500000, 0x510000) && h.back(0x20000000, 0x20010000));
        h.unback(0x500000, 0x510000);
        for (const at of [0x401000, 0x20001000])
        {
            h.pageAccess(at, 0x2000, false);
            h.pageAccess(at + 0x1000, 0x1000, true);
        }
        const own = h.shareFrames(0x400000, 0x10000);
        assert.ok(own !== null && h.shareFrames(0x410000, 0x10000, own) !== null);
        h.runSlice(1000);
        const closed = [];
        for (let at = 0x20000; at < 2 ** 31; at += 0x1000)
        {
            assert.equal(flagsOf(at) & 17, flagsOf(at) & 1, `0x${at.toString(16)} runs`);
            flagsOf(at) & 1 && closed.length < 3 && closed.push(at);
        }
        assert.equal(closed.length, 3, 'pages closed, to be told from held ones');
        assert.equal(flagsOf(0x1000) & 17, 17, 'the range where nothing runs, closed too');
        assert.equal(h.pagesHeld(0, 2 ** 31), false);
        assert.equal(h.holdPages(0x1000, 0x1000, true), 'no page of the program\'s');
        assert.equal(h.holdPages(0x20003000, 0x1000, true), true);
        assert.deepEqual([0x20002000, 0x20003000, 0x20004000].map(at=>h.pagesHeld(at, 0x1000)),
            [false, true, false]);
    });

for (const [name, cork] of /** @type {[string, object][]} */ ([
    ['one run', { flatSpace: true }], ['the frame table', { flatSpace: false }]]))
{
    test(`a program that closes and opens a page meanwhile it is held finds its own word kept, by`
        + ` ${name}`, async()=>{
        // mov [ebx], eax; hlt
        const { h, stores, onTouch } = await holdHost([0x89, 0x03, 0xf4], cork);
        // A page of the run's homes and one past them.
        for (const [seed, page] of [0x401000, 0x20001000].entries())
        {
            const pick = picks(seed + 1);
            const model = { held: false, closed: false };
            let guarded = 0;
            let waits = 0;
            for (let step = 0; step < 400; step++)
            {
                const told = `step ${step}, 0x${page.toString(16)}`;
                const what = pick(6);
                onTouch(null);
                if (what === 0)
                {
                    assert.equal(h.holdPages(page, 0x1000, true),
                        model.held || !model.closed ? true : 'closed', told);
                    model.held ||= !model.closed;
                }
                else if (what === 1)
                {
                    h.holdPages(page, 0x1000, false);
                    model.held = false;
                }
                else if (what < 4)
                {
                    h.pageAccess(page, 0x1000, what === 2);
                    model.closed = what === 3;
                }
                else if (what === 4)
                {
                    // PAGE_GUARD: closed until its first touch, which opens it (`GUARD_PAGES`).
                    h.pageAccess(page, 0x1000, false);
                    model.closed = true;
                    onTouch(()=>{
                        h.pageAccess(page, 0x1000, true);
                        guarded += model.held ? 1 : 0;
                    });
                }
                assert.equal(h.pagesHeld(page, 0x1000), model.held, told);
                const { waited, faulted, made } = stores(page + 0x10, step);
                assert.deepEqual({ waited, faulted, made }, { waited: model.held,
                    faulted: model.held || model.closed,
                    made: !model.held && (!model.closed || what === 4) },
                told);
                waits += waited ? 1 : 0;
                model.closed &&= what !== 4;
            }
            assert.ok(waits > 50 && guarded > 10, `${waits} met the hold, ${guarded} a guard too`);
        }
    });
}

test('the host reads and writes guest memory where the frame table puts it, across a frame', ()=>{
    const cpu = host();
    const memory = cpu.wasmMemory();
    const layout = cpu.stateLayout();
    scrambleFrames(memory, layout, 4242);
    const place = placeFrames(memory, layout);
    const bytes = ()=>new Uint8Array(memory.buffer);
    // Across the end of the frame at 0x20000, whose next frame the order put elsewhere.
    const at = 0x2fffa;
    const data = Uint8Array.from({ length: 12 }, (_, i)=>0x41 + i);
    cpu.writePhysical(at, data);
    assert.deepEqual([...readPlaced(bytes(), layout.ramBase, place, at, 12)], [...data]);
    assert.deepEqual([...cpu.readPhysical(at, 12)], [...data]);
    assert.equal(cpu.readU32(0x2fffe), 0x48474645);
    assert.equal(cpu.readByte(0x30001), 0x48);
    cpu.fillData(0x3fff0, 0x5a, 0x20);
    assert.deepEqual([...readPlaced(bytes(), layout.ramBase, place, 0x3fff0, 0x20)],
        Array(0x20).fill(0x5a));
    cpu.writeU32Data(0x50000, 0x12345678);
    assert.deepEqual([...readPlaced(bytes(), layout.ramBase, place, 0x50000, 4)],
        [0x78, 0x56, 0x34, 0x12]);
    /** @type {number[]} */
    const words = [];
    cpu.readU32sInto(0x2fff8, 4, words, 0);
    assert.equal(words[2] >>> 0, 0x4a494847);
});

// A forming of hot code that failed is said as a loss, not dropped: what the translator was
// to form is left interpreted, and nobody would know why it ran slow.
test('a forming of hot code that failed is said as a loss', async()=>{
    /** @type {string[]} */
    const lost = [];
    const h = host({ onLoss: (/** @type {string} */ detail)=>lost.push(detail) });
    h.cork().translatePending = ()=>Promise.reject(new Error('the translator went away'));
    h.formPending();
    await new Promise(resolve=>setImmediate(resolve));
    assert.equal(lost.length, 1);
    assert.match(lost[0], /translating hot code failed.*the translator went away/s);
});

test('flat physical reads borrow by default, while snapshots own their zero-padded tail', ()=>{
    const h = host();
    h.writePhysical(MEMORY - 2, Uint8Array.of(7, 8));
    const borrowed = h.readPhysical(MEMORY - 2, 2);
    const owned = h.readPhysical(MEMORY - 2, 2, true);
    const tail = h.readPhysical(MEMORY - 2, 4, true);
    h.writePhysical(MEMORY - 2, Uint8Array.of(9, 10));
    assert.deepEqual([...borrowed], [9, 10]);
    assert.deepEqual([...owned], [7, 8]);
    assert.deepEqual([...tail], [7, 8, 0, 0]);
    assert.equal(owned.buffer.byteLength, 2);
    assert.equal(h.readPhysical(MEMORY, 0, true).byteLength, 0);
});

test('flat and single-frame stores consume the original view, preserving its bounds',
    async()=>{
        const flat = host();
        const mapped = spaceHost({ run: await spaceRun() });
        assert.equal(mapped.back(0x40000000, 0x40010000), true);
        const source = Uint8Array.of(9, 1, 2, 3, 4, 9).subarray(1, 5);
        source.subarray = ()=>assert.fail('made another source view');
        for (const h of [flat, mapped])
        {
            const at = h === flat ? 0x12000 : 0x40000200;
            h.writePhysical(at, source);
            h.writeData(at + 5, source);
            assert.deepEqual([...h.readPhysical(at, 10)], [1, 2, 3, 4, 0, 1, 2, 3, 4, 0]);
        }
    });

test('split scalar reads need no host snapshot for any word alignment', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    backDisjoint(h, 0x40010000);
    h.readPhysical = ()=>assert.fail('unexpected physical snapshot');
    const data = new Uint8Array(4);
    const view = new DataView(data.buffer);
    for (const before of [1, 2, 3])
    {
        const at = 0x40010000 - before;
        for (const bits of [0xbf912345, 0x80000000, 1, 0x7f800000, 0xffc12345])
        {
            view.setUint32(0, bits, true);
            h.writePhysical(at, data);
            assert.equal(h.readU32(at), bits);
            assert.equal(h.readF32(at), view.getFloat32(0, true));
        }
    }
});

test('the first executor reports the same RAM that backs its space', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    const first = spaceHost({ run });
    assert.equal(first.wasmMemory(), run.memory);
    assert.equal(first.ramInRun(), true);
    assert.equal(first.corkDiagnostics().framesMapped, true);
    assert.equal(first.corkDiagnostics().inRunMemory, true);
    const second = spaceHost({ run });
    assert.equal(second.wasmMemory(), run.memory);
    assert.notEqual(first.slotAt(), second.slotAt(), 'a live process owns its slot exclusively');
    const separate = host();
    assert.notEqual(separate.wasmMemory(), testRun.memory);
    assert.equal(separate.ramInRun(), false);
    assert.equal(separate.corkDiagnostics().inRunMemory, false);
});

test('a guest mapping can hand off its frames at its own outer host call only', async()=>{
    const run = await spaceRun();
    const h = spaceHost({ executors: 2, run });
    const nested = spaceHost({ executors: 2, run, executor: 1, ...h.makeRoomFor(1) });
    const at = 0x40000000;
    const length = 65536;
    assert.equal(h.back(0x20000, 0x30000), true);
    assert.equal(h.back(at, at + length), true);
    h.writePhysical(at, Uint8Array.of(42));
    const page = h.placed(at) >>> 16;
    const given = h.ramGiven().given;
    const pages = run.pages;
    assert.ok(pages);
    // The same host call as in the two-executor test, at two slice depths.
    h.writePhysical(0x20000, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
    let calls = 0;
    nested.onTrap(()=>{
        calls++;
        assert.equal(nested.takeFrames(at, length, pages), null);
        assert.equal(h.takeFrames(at, length, pages), null);
    });
    h.onTrap(()=>{
        calls++;
        assert.equal(nested.takeFrames(at, length, pages), null);
        nested.writeReg32('eip', 0x20000);
        nested.runSlice(100);
        assert.equal(h.readPhysical(at, 1)[0], 42);
        assert.deepEqual(h.takeFrames(at, length, pages), [page]);
        h.unback(at, at + length);
        assert.equal(h.ramGiven().given, given - length);
    });
    h.writeReg32('eip', 0x20000);
    h.runSlice(100);
    assert.equal(calls, 2);
    assert.equal(h.back(at, at + length), true);
    assert.equal(h.readPhysical(at, 1)[0], 0);
    assert.equal(new Uint8Array(run.memory.buffer, page * length, 1)[0], 42);
    pages.give(page);
});

test('backing disjoint gaps charges each new frame once and keeps existing holds', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    const F = 65536;
    const at = 0x40000000;
    const existing = [0, 3, 5, 6, 39];
    for (const i of existing)
    {
        const base = at + i * F;
        assert.equal(h.back(base, base + F), true);
        h.writePhysical(base, Uint8Array.of(i + 1));
        assert.equal(h.holdPages(base, 4096, true), true);
    }
    const before = h.ramGiven().given;
    const end = at + 40 * F;
    assert.equal(h.back(at, end), true);
    assert.equal(h.back(at, end), true);
    assert.equal(h.ramGiven().given, before + (40 - existing.length) * F);
    for (let i = 0; i < 40; i++)
    {
        const base = at + i * F;
        const held = existing.includes(i);
        assert.equal(h.pagesHeld(base, 4096), held);
        assert.equal(h.readPhysical(base, 1)[0], held ? i + 1 : 0);
        if (held)
        {
            assert.equal(h.holdPages(base, 4096, false), true);
        }
    }
    h.unback(at, end);
    assert.equal(h.ramGiven().given, before - existing.length * F);
});

test('a wait for a page makes no objects of its own, nor one inside another', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    assert.ok(h.back(0x40000000, 0x40020000));
    const frames = h.frames();
    const { pinFrames } = frames;
    let nested = false;
    let looks = 0;
    // Each pin finds its page on the way once, and is asked again in a wait: the outer page's
    // look holds another page, which waits as well.
    frames.pinFrames = (/** @type {number} */ frame, /** @type {number} */ count)=>{
        if (++looks % 2 === 1)
        {
            return 'later';
        }
        if (!nested)
        {
            nested = true;
            h.holdPages(0x40010000, 4096, true);
            h.holdPages(0x40010000, 4096, false);
            nested = false;
        }
        return pinFrames(frame, count);
    };
    const made = await bytesPerCall(()=>{
        h.holdPages(0x40000000, 4096, true);
        h.holdPages(0x40000000, 4096, false);
    });
    // The clock's readings, four numbers of 16 bytes, are all that is left.
    assert.ok(made < 128, `${made} bytes for two waits`);
    assert.equal(frames.figures().pinsNow, 0);
    frames.pinFrames = pinFrames;
});

test('a late pin refusal rolls back new spans without releasing old readers', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    const at = 0x40000000;
    const P = 4096;
    assert.equal(h.back(at, at + 2 * 65536), true);
    for (const i of [1, 7, 17])
    {
        assert.equal(h.holdPages(at + i * P, P, true), true);
    }
    const frames = h.frames();
    const { pinFrames } = frames;
    let asked = 0;
    // The page past the seventeen this call pins before it, for good.
    frames.pinFrames = (/** @type {number} */ frame, /** @type {number} */ count)=>
        (asked++ >= 17 ? 'later' : pinFrames(frame, count));
    assert.equal(h.holdPages(at, 22 * P, true), 'not pinned');
    frames.pinFrames = pinFrames;
    for (let i = 0; i < 22; i++)
    {
        assert.equal(h.pagesHeld(at + i * P, P), [1, 7, 17].includes(i));
    }
    assert.equal(frames.figures().pinsNow, 3);
    assert.equal(h.holdPages(at, 22 * P, true), true);
    assert.equal(h.holdPages(at, 22 * P, true), true);
    assert.equal(frames.figures().pinsNow, 22);
    assert.equal(h.holdPages(at, 22 * P, false), true);
    assert.equal(frames.figures().pinsNow, 0);
});

test('translated accesses after a host handoff use the replacement frame', async()=>{
    const run = await spaceRun();
    const h = spaceHost({ run });
    const F = 65536;
    const at = 0x40000000;
    const pc = 0x20000;
    const pages = run.pages;
    assert.ok(pages);
    assert.ok(h.back(pc, pc + F));
    assert.ok(h.back(at, at + F));
    h.writeU32Data(at, 42);
    const page = h.placed(at) / F;
    // Load the word, cross into the host, then increment the remapped word.
    const word = [0, 0, 0, 0x40];
    h.writePhysical(pc, Uint8Array.of(0xa1, ...word, 0x66, 0xba, 0x34, 0x12, 0xef,
        0xa1, ...word, 0x40, 0xa3, ...word, 0xf4));
    let calls = 0;
    h.onTrap((/** @type {number} */ value)=>{
        calls++;
        assert.equal(value, 42);
        assert.equal(h.interpretedSteps(), 0, 'started in translated code');
        assert.deepEqual(h.takeFrames(at, F, pages), [page]);
        h.unback(at, at + F);
        assert.ok(h.back(at, at + F));
        assert.notEqual(h.placed(at) / F, page);
        h.writeU32Data(at, 16);
    });
    h.cork().noteHot(pc, 0);
    assert.ok(await h.cork().translatePending() >= 1);
    assert.ok(h.cork().entryOf(pc, 0) >= 0);
    h.writeReg32('eip', pc);
    h.runSlice(100);
    assert.equal(calls, 1);
    assert.equal(h.halted(), true);
    assert.equal(h.readU32(at), 17);
    assert.equal(new DataView(run.memory.buffer).getUint32(page * F, true), 42);
    pages.give(page);
});

for (const bits of [32, 64])
{
    const wide = bits === 64 ? { bits, codeBase: 2 ** 32, space: 2 ** 33 } : {};
    test(`a process holds the pages of the executors it has open, not of all it may (${bits}-bit)`,
        async t=>{
            const run = await spaceRun();
            t.after(()=>run.close());
            const taken = (/** @type {any} */ config)=>{
                const before = run.pages.free();
                const owner = spaceHost({ run, ...wide, ...config });
                return { owner, pages: before - run.pages.free(),
                    used: ()=>owner.machineMemory().used };
            };
            const two = taken({ executors: 2 });
            two.owner.giveBackAll();
            const { owner, pages, used } = taken({ executors: 4 });
            // What they know of code together grows by four pages an executor for each block of
            // code: past 4 GiB there are two.
            assert.ok(pages - two.pages <= (bits === 64 ? 16 : 8),
                `${pages} pages for four, ${two.pages} for two`);
            assert.equal(used(), pages * 65536);
            const [free, before] = [run.pages.free(), used()];
            const rooms = [1, 2, 3].map(index=>owner.makeRoomFor(index));
            const each = owner.executorRoom().bytes / 3;
            assert.equal(run.pages.free(), free - 3 * each / 65536);
            assert.equal(used() - before, 3 * each);
            assert.equal(new Set(rooms.map(room=>room?.executorAt)).size, 3);
            for (const index of [1, 2, 3])
            {
                owner.giveRoomOf(index);
            }
            assert.deepEqual([run.pages.free(), used(), owner.executorRoom()],
                [free, before, { bytes: 0, refused: 0 }]);
        });

    test(`an executor opened where another was reads nothing of it, the process's hash left alone`
        + ` (${bits}-bit)`, async t=>{
        const run = await spaceRun();
        t.after(()=>run.close());
        const owner = spaceHost({ run, ...wide, executors: 2 });
        const image = owner.stateLayout();
        const ours = image.tables + engine.Tables.HASH;
        new Uint8Array(run.memory.buffer)[ours] = 1;
        for (let opened = 0; opened < 3; opened++)
        {
            const room = owner.makeRoomFor(1);
            const theirs = engine.executorLayout(image, owner.executorBase(1)).tables
                + engine.Tables.HASH;
            const peer = spaceHost({ run, ...wide, executors: 2, executor: 1, ...room });
            const bytes = new Uint8Array(run.memory.buffer);
            assert.equal(peer.stateLayout().regs, room?.executorAt);
            assert.deepEqual([bytes[theirs], bytes[ours]], [0, 1], `${opened}`);
            bytes[theirs] = 2;
            owner.giveRoomOf(1);
        }
    });

    test(`with no pages free an executor does not open, moves no frame aside, and opens once`
        + ` there are some (${bits}-bit)`, async t=>{
        const run = await spaceRun();
        t.after(()=>run.close());
        const owner = spaceHost({ run, ...wide, executors: 2 });
        const at = 0x10000;
        let to = at;
        while (owner.back(to, to + 0x10000))
        {
            to += 0x10000;
        }
        const before = owner.frames().figures();
        assert.equal(owner.makeRoomFor(1), null);
        assert.equal(owner.makeRoomFor(1), null);
        assert.deepEqual(owner.executorRoom(), { bytes: 0, refused: 2 });
        const after = owner.frames().figures();
        for (const name of ['evictions', 'movedAside', 'resident', 'backed'])
        {
            assert.equal(after[name], before[name], name);
        }
        owner.unback(at, to);
        assert.ok(owner.makeRoomFor(1)?.executorAt > 0);
    });
}

test('a recycled 64-bit process slot starts with empty image and low hashes', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    /** @type {number[]} */
    const hashes = [];
    const open = ()=>spaceHost({ run, bits: 64, codeBase: 2 ** 32, space: 2 ** 33,
        engine: { ...engine, createEngine(/** @type {any} */ env){
            hashes.push(env.layout.tables + engine.Tables.HASH);
            return engine.createEngine(env);
        } } });
    const first = open();
    const slot = first.slotAt();
    assert.equal(hashes.length, 2);
    assert.notEqual(hashes[0], hashes[1]);
    const bytes = new Uint8Array(run.memory.buffer);
    for (const at of hashes)
    {
        bytes[at] = 1;
    }
    first.giveBackAll();
    const second = open();
    assert.equal(second.slotAt(), slot);
    assert.deepEqual(hashes.slice(2), hashes.slice(0, 2));
    assert.deepEqual(hashes.slice(2).map(at=>bytes[at]), [0, 0]);
});

test('a high image without a lower runtime still watches the low stack on every executor',
    async t=>{
        const at = 0x200000;
        for (const executors of [1, 2])
        {
            const run = await spaceRun();
            t.after(()=>run.close());
            const config = { run, bits: 64, codeBase: 2 ** 32, space: 2 ** 33, executors,
                cork: { lowBlock: false, looseStacks: true } };
            const owner = spaceHost(config);
            const peer = executors === 1 ? owner
                : spaceHost({ ...config, executor: 1, ...owner.makeRoomFor(1) });
            assert.equal(owner.back(at, at + 0x10000), true);
            assert.equal(peer.storesTested(at, 4), true);
            owner.noteStack(at, 4096);
            assert.equal(peer.storesTested(at, 4), false, 'low stack with ' + executors);
            assert.equal(peer.storesTested(at + 4096, 4), true);
            assert.equal(peer.storesTested(at + 2 ** 32, 4), true);
            assert.equal(peer.holdPages(at, 4096, true), 'stores untested');
            /** @type {number[]} */
            const written = [];
            assert.deepEqual(written.slice(0, peer.takeWrites(at / 4096, at / 4096, written)), [at / 4096]);
            assert.deepEqual(written.slice(0, peer.takeWrites(at / 4096, at / 4096, written)), [at / 4096]);
        }
    });

test('a partial watch past the last page never arms its low alias', ()=>{
    const machine = host();
    const end = 2 ** 32;
    /** @type {number[]} */
    const written = [];
    /** @param {number} at */
    const taken = at=>written.slice(0, machine.takeWrites(Math.floor(at / 4096),
        Math.floor((at + 3) / 4096), written));
    taken(0);
    assert.deepEqual(taken(end - 2), [0xfffff, 0x100000]);
    assert.deepEqual(taken(end - 2), [0x100000]);
    machine.markWritten(end - 2, 4);
    assert.deepEqual(taken(end - 2), [0xfffff, 0x100000]);
    machine.markWritten(end, 4);
    assert.deepEqual(taken(0), []);
});

for (const namedFirst of [true, false])
{
    test(`lower code on a stack switches both code blocks to checked stores, stack named `
        + (namedFirst ? 'first' : 'last'), async t=>{
        const run = await spaceRun();
        t.after(()=>run.close());
        const base = 2 ** 32;
        const stack = 0x200000;
        const upper = base + stack;
        const h = spaceHost({ run, bits: 64, codeBase: base, space: base * 2,
            cork: { looseStacks: true, hotThreshold: 1 } });
        const runtime = h.cork();
        assert.equal(h.back(upper, upper + 65536), true);
        assert.equal(h.back(stack, stack + 65536), true);
        h.writePhysical(upper, Uint8Array.of(0x50, 0xf4));
        h.writePhysical(stack, Uint8Array.of(0xf4));
        if (namedFirst)
        {
            h.noteStack(stack, 4096);
        }
        runtime.noteHot(upper, 0);
        await runtime.translatePending();
        assert.ok(runtime.entryOf(upper, 0) >= 0);
        assert.equal(runtime.diagnostics().looseStacks, true);
        runtime.noteHot(stack, 0);
        await runtime.translatePending();
        assert.ok(runtime.entryOf(stack, 0) >= 0);
        if (!namedFirst)
        {
            h.noteStack(stack, 4096);
        }
        const report = runtime.diagnostics();
        assert.equal(report.belowBlock.looseStacks, false);
        assert.equal(report.looseStacks, false);
        assert.equal(runtime.entryOf(upper, 0), -1, 'drop the unchecked upper store');
        assert.equal(h.storesTested(stack, 4), true);
    });
}

test('an upper block also retires unchecked stores when the low block first sees a high rsp',
    async t=>{
        const run = await spaceRun();
        t.after(()=>run.close());
        const base = 2 ** 32;
        const low = 0x200000;
        const high = base + low;
        const h = spaceHost({ run, bits: 64, codeBase: base, space: base * 2,
            cork: { looseStacks: true, hotThreshold: 1 } });
        const runtime = h.cork();
        assert.equal(h.back(low, low + 65536), true);
        assert.equal(h.back(high, high + 65536), true);
        h.writePhysical(low, Uint8Array.of(0xf4));
        h.writePhysical(high, Uint8Array.of(0x50, 0xf4));
        runtime.noteHot(high, 0);
        runtime.noteHot(low, 0);
        await runtime.translatePending();
        assert.ok(runtime.entryOf(low, 0) >= 0 && runtime.entryOf(high, 0) >= 0);
        h.writeReg64('rsp', BigInt(high + 8192));
        h.writeReg64('rip', BigInt(low));
        assert.equal(runtime.entryOf(low, 0), -1, 'the unchecked region is not entered');
        const report = runtime.diagnostics();
        assert.equal(report.belowBlock.stackFar, 1);
        assert.equal(report.stackFar, 1);
        assert.equal(runtime.entryOf(high, 0), -1);
    });

test('an image checking a high rsp first accepts the later low stack switch only once',
    async t=>{
        const run = await spaceRun();
        t.after(()=>run.close());
        const base = 2 ** 32;
        const stack = 0x200000;
        const upper = base + stack;
        const h = spaceHost({ run, bits: 64, codeBase: base, space: base * 2,
            cork: { looseStacks: true, hotThreshold: 1 } });
        const runtime = h.cork();
        assert.equal(h.back(upper, upper + 65536), true);
        assert.equal(h.back(stack, stack + 65536), true);
        h.writePhysical(upper, Uint8Array.of(0xf4));
        h.writePhysical(stack, Uint8Array.of(0xf4));
        h.noteStack(stack, 4096);
        runtime.noteHot(upper, 0);
        await runtime.translatePending();
        assert.ok(runtime.entryOf(upper, 0) >= 0);
        h.writeReg64('rsp', BigInt(upper + 8192));
        h.writeReg64('rip', BigInt(upper));
        assert.equal(runtime.entryOf(upper, 0), -1, 'the unchecked region is not entered');
        const first = runtime.diagnostics();
        assert.equal(first.stackFar, 1);
        assert.equal(first.belowBlock.looseStacks, true);
        assert.equal(h.storesTested(stack, 4), false, 'lower code can still skip the test');
        runtime.noteHot(stack, 0);
        await runtime.translatePending();
        assert.ok(runtime.entryOf(stack, 0) >= 0);
        const both = runtime.diagnostics();
        assert.equal(both.belowBlock.stackCode, 1);
        assert.equal(both.stackFar, 1);
        assert.equal(both.stackCode, 0, 'the image already switched');
        assert.equal(h.storesTested(stack, 4), true);
    });

test('a refused guest charge aborts startup and only refuses the allocation afterwards', ()=>{
    const startup = { active: true };
    for (const ceiling of ['machineMemory', 'commitLimit'])
    {
        const sizes = { [ceiling]: 65536 };
        const h = host({ memoryBudget: testAccount(sizes), startup, guestCharge: 'given',
            commitLimit: sizes.commitLimit });
        startup.active = true;
        assert.ok(h.chargeGuest(65536));
        assert.throws(()=>h.chargeGuest(1), { code: 'MACHINE_MEMORY' });
        startup.active = false;
        assert.equal(h.chargeGuest(1), false);
    }
    assert.throws(()=>host({ startup: { active: true }, guestCharge: 'length',
        memoryBudget: testAccount({ machineMemory: 65536 }) }), { code: 'MACHINE_MEMORY' });
});

test('a range producer writes into disjoint guest frames and releases them on failure', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    backDisjoint(h, 0x40010000);
    const at = 0x4000fffe;
    // The one that may lengthen the memory first, so that both views are of one buffer.
    const second = h.readPhysical(at + 2, 2);
    const first = h.readPhysical(at, 2);
    assert.notEqual(first.byteOffset + 2, second.byteOffset);
    /** @type {import('../../../system/port.js').WriteInto} */
    const fill = h.writePhysicalInto;
    fill(at, 4, (part, offset)=>{
        const held = offset ? second : first;
        assert.equal(part.buffer, held.buffer);
        assert.equal(part.byteOffset, held.byteOffset);
        assert.equal(part.length, 2);
        part.fill(offset + 7);
    });
    assert.deepEqual([...first, ...second], [7, 7, 9, 9]);
    assert.throws(()=>fill(at, 4, part=>{
        part[0] = 8;
        throw new Error('interrupted');
    }), /interrupted/);
    fill(at, 0, ()=>assert.fail('empty write'));
    assert.deepEqual([...h.readPhysical(at, 4)], [8, 7, 9, 9]);
    fill(at, 4, (part, offset)=>{
        const held = offset ? second : first;
        assert.equal(part.buffer, held.buffer);
        assert.equal(part.byteOffset, held.byteOffset);
        part[1] += 1;
    }, true);
    assert.deepEqual([...first, ...second], [8, 8, 9, 10]);
});

test('a range producer owns the written source frame before it can be evicted', async()=>{
    const pageFile = testPageFile();
    const h = spaceHost({ pageFile, run: await spaceRun() });
    const source = testSource();
    assert.equal(h.source(0x40000000, 0x40020000, source), true);
    /** @type {import('../../../system/port.js').WriteInto} */
    const fill = h.writePhysicalInto;
    fill(0x40010008, 2, bytes=>void bytes.fill(0xbb));
    h.frames().evictNow(0x40000000, 0x20000);
    h.frames().settle();
    assert.equal(pageFile.out.size, 1);
    assert.deepEqual([...h.readPhysical(0x40010007, 4)], [1, 0xbb, 0xbb, 1]);
    assert.deepEqual([...source.fills], [[0x4001, 1]]);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`a ${bits}-bit host owns only the source frames its write touches`, async()=>{
        const run = await spaceRun();
        const h = spaceHost({ run, ...bits === 64 ? { bits, space: SPACE_64 } : {} });
        const base = bits === 64 ? 0x300050000 : 0x40050000;
        const frame = 0x10000;
        let checked = 0;
        const source = { ...testSource(), writable(){
            checked++;
            return false;
        } };
        assert.equal(h.source(base, base + 4 * frame, source), true);
        assert.equal(checked, 0, 'no second host index of every clean frame');
        const frames = h.frames();
        const before = frames.figures().owned;
        const owned = ()=>frames.figures().owned - before;
        h.own(base, base);
        h.own(base - frame, base);
        h.own(base + 4 * frame, base + 4 * frame + 1);
        assert.equal(owned(), 0, 'empty and adjacent ranges');
        h.own(base - 1, base + 1);
        assert.equal(owned(), 1, 'a one-byte overlap');
        h.own(base + frame - 1, base + frame + 1);
        assert.equal(owned(), 2, 'the first frame was already private');
        h.own(base + 3 * frame - 1, base + 3 * frame + 1);
        assert.equal(owned(), 4, 'both sides of a boundary');
        h.own(base + 1, base + 4 * frame + 1);
        assert.equal(owned(), 4, 'claiming private bytes again changes nothing');
        assert.equal(source.fills.size, 0, 'taking ownership needs no file bytes');
        run.close();
    });
}

test('a second executor can own a frame before it has opened its source locally', async()=>{
    const run = await spaceRun();
    const owner = spaceHost({ executors: 2, run });
    const peer = spaceHost({ executors: 2, executor: 1, run, ...owner.makeRoomFor(1) });
    const first = 0x40000000;
    const source = testSource();
    assert.equal(owner.source(first, first + 0x20000, source), true);
    const before = owner.frames().figures().owned;
    peer.own(first + 3, first + 4);
    assert.equal(owner.frames().figures().owned, before + 1);
    owner.own(first, first + 1);
    assert.equal(owner.frames().figures().owned, before + 1);
    assert.equal(source.fills.size, 0);
    run.close();
});

test('code in a frame another executor was given in memory it grew is translated, though this'
    + ' thread still sees the memory short', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    const owner = spaceHost({ executors: 2, run });
    // The peer's own handle of the memory, as a thread of its own has one.
    const seen = openMemory(structuredClone(run.memory));
    const peer = spaceHost({ executors: 2, executor: 1, run: seen, ...owner.makeRoomFor(1) });
    seenAsNow(seen.memory);
    const base = 0x40000000;
    const code = base + 15 * 0x10000;
    assert.ok(owner.back(base, base + 16 * 0x10000));
    assert.ok(run.memory.buffer.byteLength > seen.memory.buffer.byteLength, 'the memory grew');
    // mov ecx, 100000; L: add eax, ecx; dec ecx; jnz L; hlt
    owner.writePhysical(code, Uint8Array.of(0xb9, 0xa0, 0x86, 1, 0, 1, 0xc8, 0x49, 0x75, 0xfb,
        0xf4));
    peer.writeReg32('eip', code);
    for (let slice = 0; slice < 200 && !peer.halted(); slice++)
    {
        peer.runSlice(200);
        await peer.cork().translatePending();
    }
    const { regions, barren } = peer.cork().diagnostics();
    assert.deepEqual({ regions: regions > 0, barren }, { regions: true, barren: 0 });
});

test('a process can reclaim a frame while an executor waits for its trap answer', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    const first = spaceHost({ executors: 2, run });
    const peer = spaceHost({ executors: 2, executor: 1, run, ...first.makeRoomFor(1) });
    assert.ok(first.back(0x20000, 0x30000));
    assert.ok(first.back(0x40000000, 0x40020000));
    peer.writePhysical(0x20000, Uint8Array.of(0x66, 0xba, 0x34, 0x12, 0xef, 0xf4));
    let answered = false;
    peer.onTrap(()=>{
        const free = first.framesFree();
        first.unback(0x40000000, 0x40010000);
        first.frames().settle();
        assert.equal(first.framesFree(), free, 'the slice still protects its frame');
        assert.throws(()=>peer.outsideFrames(()=>{
            first.frames().settle();
            assert.equal(first.framesFree(), free + 1, 'the process made room before answering');
            throw new Error('answer failed');
        }), /answer failed/);
        first.unback(0x40010000, 0x40020000);
        first.frames().settle();
        assert.equal(first.framesFree(), free + 1, 'the throwing wait restored the section');
        answered = true;
    });
    peer.writeReg32('eip', 0x20000);
    peer.runSlice(100);
    assert.ok(answered);
});

test('an engine view and stack sharing a frame keep one pin until that frame goes', async t=>{
    const run = await spaceRun();
    t.after(()=>run.close());
    const h = spaceHost({ run });
    const base = 0x40000000;
    const frame = 65536;
    assert.ok(h.back(base, base + 3 * frame));
    const pins = ()=>h.frames().figures().pinsNow;
    const before = pins();
    assert.ok(h.pinRange(base + frame, base + 2 * frame));
    assert.ok(h.pinRange(base, base + 3 * frame));
    assert.equal(pins(), before + 3);
    h.unback(base + frame, base + 2 * frame);
    assert.equal(pins(), before + 2);
    h.unback(base, base + 3 * frame);
    assert.equal(pins(), before);
});

test('slice history reuses its records and reports the last sixteen in order', ()=>{
    const h = host();
    load(h, 0x20000, Array(48).fill(0xf4));
    const records = new Set();
    const push = Array.prototype.push;
    Array.prototype.push = function(/** @type {any[]} */ ...items){
        const item = items[0];
        if (item && typeof item === 'object' && 'retired' in item && 'traps' in item)
        {
            records.add(item);
        }
        return push.apply(this, items);
    };
    try
    {
        for (let i = 0; i < 48; i++)
        {
            h.runSlice(1);
        }
    }
    finally
    {
        Array.prototype.push = push;
    }
    assert.ok(records.size <= 16, `made ${records.size} slice records`);
    const address = (/** @type {number} */ i)=>(0x20020 + i).toString(16).padStart(8, '0');
    assert.deepEqual(h.recentSlices(), Array.from({ length: 16 },
        (_, i)=>`${address(i)}->${address(i + 1)} r1 t0 H`));
});

for (const method of ['writeU32Data', 'writeData'])
{
    test(`${method} checks engine pages without making a predicate per store`, ()=>{
        const h = host();
        const at = h.block().byteOffset;
        const before = h.readU32(at);
        const bytes = Uint8Array.of(1, 2, 3, 4);
        const some = Array.prototype.some;
        const predicates = new Set();
        /** @this {any[]} @param {(value: any, i: number, a: any[]) => unknown} predicate
         * @param {any} [receiver] */
        const track = function(predicate, receiver){
            predicates.add(predicate);
            return some.call(this, predicate, receiver);
        };
        Array.prototype.some = track;
        try
        {
            for (const address of [at, 0x20000, 0x20004])
            {
                h[method](address, method === 'writeData' ? bytes : 0x04030201);
            }
        }
        finally
        {
            Array.prototype.some = some;
        }
        assert.equal(h.readU32(at), before);
        assert.equal(h.readU32(0x20004), 0x04030201);
        assert.ok(predicates.size <= 1, `made ${predicates.size} predicates`);
    });
}
test('only a slice that reaches the stall threshold needs a description', ()=>{
    const h = host({ cork: { timings: true } });
    h.writeReg32('eip', 0x11000);
    const runtime = h.cork();
    /** @type {string[]} */
    const descriptions = [];
    runtime.noteStall = (/** @type {string} */ what)=>descriptions.push(what);
    const real = performance.now;
    let elapsed = 0;
    try
    {
        for (const ms of [0, 19.99, 20, 21])
        {
            elapsed = 0;
            performance.now = ()=>elapsed;
            runtime.entryOf = ()=>{
                elapsed = ms;
                return 0;
            };
            runtime.run = ()=>({ kind: 'budget', retired: 1, vector: 0 });
            assert.equal(h.runSlice(1), 1);
        }
    }
    finally
    {
        performance.now = real;
    }
    assert.deepEqual(descriptions, Array(2).fill('slice i0/0ms f0ms t1 h0'));
});

test('forced steps share the register reader and see the latest registers', ()=>{
    // An instruction a step: the wasm tier finds entries in the table, not by this `entryOf`.
    const h = host({ cork: { wasmInterpreter: false } });
    load(h, 0x11000, [0x40, 0x40]);
    h.writeReg32('eax', 7);
    const runtime = h.cork();
    runtime.entryOf = ()=>0;
    runtime.run = ()=>({ kind: 'untranslated', retired: 0, vector: 0 });
    const readers = new Set();
    /** @type {number[]} */
    const seen = [];
    runtime.forcedStep = (/** @type {number} */ at, /** @type {number} */ top,
        /** @type {string} */ why, /** @type {() => number[]} */ read)=>
    {
        readers.add(read);
        seen.push(read()[0]);
    };
    assert.equal(h.runSlice(2), 2);
    assert.deepEqual(seen, [7, 8]);
    assert.equal(readers.size, 1);
});

test('feeding an idle translator between slices needs no new promises', ()=>{
    const cpu = host({ cork: { worker: false, callTargets: true } });
    cpu.formPending();
    let promises = 0;
    const hook = createHook({ init(id, type){
        if (type === 'PROMISE')
        {
            promises++;
        }
    } });
    hook.enable();
    try
    {
        for (let i = 0; i < 100; i++)
        {
            cpu.formPending();
        }
    }
    finally
    {
        hook.disable();
    }
    assert.equal(promises, 0);
});

test('frame callers count only new and released frames on this host', async()=>{
    const run = await spaceRun();
    const h = spaceHost({ run });
    const base = 0x40000000;
    const end = base + 0x30000;
    assert.ok(h.back(base, end, 'heap'));
    assert.ok(h.back(base, end + 1, 'virtual'));
    h.unback(base + 1, end, 'heap');
    h.unback(base, end, 'decommit');
    const callers = h.corkDiagnostics().frameBacking.callers;
    assert.deepEqual(callers.heap, [3, 2]);
    assert.deepEqual(callers.virtual, [1, 0]);
    assert.deepEqual(callers.decommit, [0, 1]);
    run.close();
});

// A zeroing goes eight bytes a store between its edges (Cellar's `zero`): every edge a byte
// off an eight, across frames and around the engine's pages, zeroes exactly the range.
test('the host zeroes exactly its range, edges off an eight, across frames and the engine\'s'
    + ' pages', async()=>{
    const h = spaceHost({ run: await spaceRun() });
    const base = 0x40000000;
    const span = 0x30000;
    assert.equal(h.back(base, base + span), true);
    const model = new Uint8Array(span);
    let seed = 5;
    const next = (/** @type {number} */ n)=>(seed = (seed * 1103515245 + 12345) >>> 0) % n;
    for (let round = 0; round < 200; round++)
    {
        const at = next(span - 1);
        const length = 1 + next(Math.min(span - at, round % 2 === 0 ? 40 : 0x14000));
        const value = round % 5 === 0 ? 0x5a : 0;
        if (round % 3 === 0)
        {
            const fill = new Uint8Array(length).fill(round & 0xff | 1);
            h.writePhysical(base + at, fill);
            model.set(fill, at);
        }
        else
        {
            h.fillData(base + at, value, length);
            model.fill(value, at, at + length);
        }
    }
    assert.deepEqual(h.readPhysical(base, span), model);
    const plain = host({ cork: { translate: false } });
    const before = plain.block().slice();
    plain.fillData(0, 0xa5, 0x6000);
    plain.fillData(3, 0, 0x6000 - 7);
    assert.deepEqual(plain.block(), before, 'the engine\'s pages untouched');
    assert.deepEqual([...plain.readPhysical(0x800, 4)], [0, 0, 0, 0]);
    assert.deepEqual([...plain.readPhysical(0x6000 - 5, 4)], [0, 0xa5, 0xa5, 0xa5]);
});

test('aligned and block writes keep their byte count past four gigabytes', async()=>{
    const cpu = host();
    const block = Uint8Array.of(1, 2, 3, 4);
    for (let k = 0; k < 4096; k++)
    {
        cpu.wrote(0x100000, 1 << 20);
    }
    const before = cpu.hostWrittenBytes();
    const calls = cpu.hostWrites();
    const bytes = await bytesPerCall(()=>{
        cpu.writeU32Data(0x20004, 1234);
        cpu.writeData(0x20008, block);
    });
    assert.ok(before >= 2 ** 32);
    assert.equal(cpu.hostWrittenBytes() - before, (cpu.hostWrites() - calls) * 4);
    assert.equal(cpu.readU32(0x20004), 1234);
    assert.equal(cpu.readU32(0x20008), 0x04030201);
    assert.ok(bytes < 16, `${bytes} bytes a pair of stores`);
});

test('the translator is told whether the browser keeps one code for a module\'s bytes, and of'
    + ' JavaScriptCore by name', t=>{
    const told = (/** @type {string} */ agent)=>{
        t.mock.getter(globalThis, 'navigator', ()=>({ userAgent: agent }));
        /** @type {any} */
        let config;
        host({ engine: { ...engine, createEngine(/** @type {any} */ env){
            config = env.config;
            return engine.createEngine(env);
        } } });
        t.mock.restoreAll();
        return [config.codeByBytes, config.engine];
    };
    assert.deepEqual(told('Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko)'
        + ' Chrome/140.0.0.0 Safari/537.36'), [true, undefined]);
    assert.deepEqual(told('Mozilla/5.0 (iPhone; CPU iPhone OS 18_5 like Mac OS X) AppleWebKit/605.1.15'
        + ' (KHTML, like Gecko) Version/18.5 Mobile/15E148 Safari/604.1'), [false, 'JavaScriptCore']);
    assert.deepEqual(told('Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'),
        [false, undefined]);
});

test('a program that runs untranslated for a while is told of, one translated is not', async()=>{
    // L: inc eax; jmp L
    const LOOP = Uint8Array.of(0x40, 0xeb, 0xfd);
    for (const translate of [false, true])
    {
        const h = host({ cork: { timings: true, translate } });
        h.writePhysical(0x20000, LOOP);
        h.writeReg32('eip', 0x20000);
        h.runSlice(1);
        h.cork().noteHot(0x20000, 0);
        await h.cork().translatePending();
        for (const began = performance.now(); performance.now() - began < 200;)
        {
            h.runSlice(100_000);
        }
        const { stretches } = /** @type {any} */ (h.corkDiagnostics());
        assert.equal(stretches.length, translate ? 0 : 1);
        assert.ok(translate || stretches[0].ms >= 100 && stretches[0].interpreted > 1000);
    }
});

test('a run with its calls made as transfers is refused: cork\'s own tests alone ask for it', ()=>{
    assert.throws(()=>host({ cork: { callReturn: false } }), /callReturn: false/);
});
