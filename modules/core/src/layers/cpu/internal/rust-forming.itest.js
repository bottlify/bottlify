/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Seeded programs in a space of the run's memory, their regions formed and emitted by the Rust on
 * translators (`emitRust`), leave what the interpreter leaves.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createMemory } from '@bottlify/cellar';
import { watchMessages } from '../../../../../cork/src/testing/worker-messages.fixture.js';
import { createCorkHost } from './cork-host.js';
import { testAccount } from '../testing.fixture.js';
import * as engine from '../../../../../cork/src/index.js';
import { ifRoom } from '../../../../../cork/src/testing/memory64.js';
import { CODE, DATA, functionProgram } from '../../../../../cork/src/testing/function-programs.js';

const IMAGE = 0x100000, STACK = 0x300000, TURNS = 40;
const NAMES = { 32: ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'],
    64: ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12',
        'r13', 'r14', 'r15'] };
/** The emitters this thread compiled for its runs, by whether a memory64's. */
const compiled = { narrow: 0, wide: 0 };
const { compile } = WebAssembly;
WebAssembly.compile = async(/** @type {BufferSource} */ bytes)=>{
    const module = await compile(bytes);
    const names = WebAssembly.Module.exports(module).map(({ name })=>name);
    names.includes('form_region') && compiled[names.includes('wide') ? 'wide' : 'narrow']++;
    return module;
};
/** pushfd; pop esi; hlt, of either width */
const END = [0x9c, 0x5e, 0xf4];

/** @param {number} seed @param {Record<string, unknown>} cork
 * @param {{ code: ArrayLike<number>, data: ArrayLike<number> }} [program]
 * @param {number} [most]  it goes on till a turn interprets no more instructions than so many,
 * some hundreds of turns at most @param {32 | 64} [bits]
 * @param {number} [hot]  the bytes the run's memory may have, past 4 GiB a memory64 */
async function leaves(seed, cork, program = undefined, most = Infinity, bits = 32,
    hot = 2 ** 28)
{
    const run = await createMemory({ memory: { hot } });
    const host = /** @type {any} */ (createCorkHost({ memoryBudget: testAccount(), engine,
        memorySize: 2 ** 28, space: 2 ** (bits === 32 ? 31 : 33), run, trapPort: 0xb077,
        entryVector: 0x7000, initialStack: STACK, bits,
        cork: { sliceMs: Infinity, hotThreshold: 2, hashSlots: 1 << 12, ...cork } }));
    try
    {
        const { code, data } = program ?? functionProgram(seed, bits, IMAGE, END);
        const names = NAMES[bits];
        for (const at of [0, IMAGE, STACK - 0x10000, STACK])
        {
            assert.ok(host.back(at, at + 0x10000));
        }
        host.writePhysical(IMAGE + CODE, Uint8Array.from(code));
        host.writePhysical(IMAGE + DATA, Uint8Array.from(data));
        // Until then what runs hot is formed here.
        while (cork.emitRust !== undefined && host.corkDiagnostics().translatorsReady === 0)
        {
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        /** @type {unknown[]} */
        const seen = [];
        let interpreted = Infinity;
        for (let turn = 0; turn < TURNS || turn < 600 && interpreted > most; turn++)
        {
            const before = host.interpretedSteps();
            names.forEach((name, k)=>{
                const value = k === 4 ? STACK : seed * 7919 + k;
                bits === 32 ? host.writeReg32(name, value) : host.writeReg64(name, BigInt(value));
            });
            bits === 32 ? host.writeReg32('eip', IMAGE + CODE)
                : host.writeReg64('rip', BigInt(IMAGE + CODE));
            host.wake();
            for (let slices = 0; !host.halted(); slices++)
            {
                assert.ok(slices < 100_000, 'it ends');
                host.runSlice(20_000);
            }
            interpreted = host.interpretedSteps() - before;
            await host.cork()?.translatePending();
            await new Promise(resolve=>setTimeout(resolve, 2));
            turn < TURNS && seen.push(names.map(name=>(bits === 32
                ? host.readReg32(name) >>> 0 : host.readReg64(name))),
            Buffer.from(host.readPhysical(IMAGE + DATA, 0x1000)).toString('hex'));
        }
        // What is compiled ahead is by a worker opened for it.
        for (let looks = 0; looks < 2000 && Number(cork.firstCallBytes) === 1
            && !(host.corkDiagnostics?.()?.compiledAhead > 0); looks++)
        {
            await host.cork().translatePending();
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        // A worker with a batch out lies where that needs it to.
        const roomsNow = ()=>host.corkDiagnostics?.()?.rustRooms ?? [];
        for (let looks = most < Infinity ? 0 : 2000; looks < 2000
            && roomsNow().some((/** @type {number} */ bytes)=>bytes > 1 << 20); looks++)
        {
            await host.cork().translatePending();
            await new Promise(resolve=>setTimeout(resolve, 5));
        }
        return { seen, emitters: host.corkDiagnostics?.()?.emitters,
            compiledAhead: host.corkDiagnostics?.()?.compiledAhead,
            regions: host.corkDiagnostics?.()?.regions, interpreted,
            rooms: roomsNow() };
    }
    finally
    {
        await host.cork()?.flush();
    }
}

for (const emitRust of [true, 'alone'])
{
    test(`no message of a translator carries shared memory (${emitRust})`, async()=>{
        const messages = watchMessages();
        try
        {
            await leaves(1, { worker: true, emitRust, relinkAfter: 4, relinkQuiet: 0 });
        }
        finally
        {
            messages.stop();
        }
        assert.ok(messages.counts.asked > 2 && messages.counts.answered > 2);
        assert.deepEqual([...messages.carried], []);
    });
}

const ASKED = /** @type {[number, boolean | string][]} */ ([[1, true], [2, true], [3, true],
    [4, true], [1, 'alone'], [2, 'alone'], [5, 'alone']]);
for (const { seed, emitRust, bits } of /** @type {const} */ ([32, 64]).flatMap(width=>
    ASKED.map(([one, how])=>({ seed: one, emitRust: how, bits: width }))))
{
    test(`a program the Rust forms does as interpreted (seed ${seed}, ${emitRust}, ${bits} bits)`,
        async t=>{
            const model = await leaves(seed, { translate: false, wasmInterpreter: false },
                undefined, Infinity, bits);
            const { seen, emitters } = await leaves(seed, { worker: true, emitRust }, undefined,
                Infinity, bits);
            assert.deepEqual(seen, model.seen);
            t.diagnostic(JSON.stringify(emitters));
            assert.ok(emitters.formed.regions >= 10, 'the Rust formed them');
            assert.ok(emitRust !== 'alone' || emitters.left.regions === 0, 'none is left out');
            assert.deepEqual(Object.keys(emitters.why).filter(why=>why.startsWith('forming')), []);
        });
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`what the Rust alone made is compiled ahead where its bodies are long, ${bits} bits`,
        async()=>{
            // Every body is, then none: what each is long is told by the Rust (`bodies`).
            const model = await leaves(1, { translate: false, wasmInterpreter: false },
                undefined, Infinity, bits);
            for (const firstCallBytes of [1, Infinity])
            {
                const { seen, compiledAhead, emitters } = await leaves(1, { worker: true,
                    emitRust: 'alone', firstCallBytes }, undefined, Infinity, bits);
                assert.deepEqual(seen, model.seen);
                assert.ok(emitters.taken.regions > 0);
                assert.equal(compiledAhead > 0, firstCallBytes === 1, `${compiledAhead} ahead`);
            }
        });
}

test('no run without a memory64 asked for its build of the emitter', ()=>{
    assert.equal(compiled.wide, 0);
    // One for all the workers; none where the pass by the Rust had it before this file began.
    assert.ok(compiled.narrow <= 1, `${compiled.narrow}`);
});

for (const [bits, seed] of /** @type {[32 | 64, number][]} */ ([[64, 1], [64, 2], [64, 5], [32, 1]]))
{
    test(`by the Rust alone in a memory64, whose build it is then, as interpreted (seed ${seed}, `
        + `${bits} bits)`, ifRoom(async t=>{
        const program = functionProgram(seed, bits, IMAGE, END);
        const model = await leaves(seed, { translate: false, wasmInterpreter: false }, program,
            Infinity, bits);
        const { seen, emitters } = await leaves(seed, { worker: true, emitRust: 'alone' }, program,
            Infinity, bits, 6 * 2 ** 30);
        assert.deepEqual(seen, model.seen);
        t.diagnostic(JSON.stringify(emitters));
        // Fewer are emitted: one another of its batch has whole is not.
        assert.ok(emitters.formed.regions >= 10 && emitters.taken.regions > 0
            && emitters.left.regions === 0, 'the Rust made them');
        assert.deepEqual(emitters.why, {});
    }));
}

test('a batch and its answer are a number each on the threads\' messages, all else in the run',
    async()=>{
        /** What went each way once the translator was ready: the worker that compiles functions
         * ahead is another, handed modules. @type {any[][]} */
        const [asked, answered] = [[], []];
        const { postMessage, emit } = Worker.prototype;
        /** @type {Worker | null} */
        let translator = null;
        Worker.prototype.postMessage = function(/** @type {any} */ data,
            /** @type {any[]} */ ...rest)
        {
            this === translator && asked.push(data);
            return postMessage.call(this, data, ...rest);
        };
        Worker.prototype.emit = function(/** @type {any} */ event,
            /** @type {any[]} */ ...rest)
        {
            if (event === 'message')
            {
                this === translator && answered.push(rest[0]);
                translator ??= rest[0]?.ready ? this : null;
            }
            return emit.call(this, event, ...rest);
        };
        try
        {
            const { regions } = await leaves(1, { worker: true, emitRust: 'alone' });
            assert.ok(regions > 0, 'translated');
        }
        finally
        {
            Object.assign(Worker.prototype, { postMessage, emit });
        }
        assert.ok(asked.length > 0 && answered.length >= asked.length, `${asked.length} asked`);
        // An emitter short of room asks for more in the midst of a batch.
        const batches = [...asked, ...answered].filter(data=>data?.lack === undefined);
        assert.deepEqual(batches.filter(data=>typeof data !== 'number'), []);
    });

test('a run of one value stored in a memory64, a word at a time, as interpreted', ifRoom(async()=>{
    const le = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >> by & 0xff);
    // `mov ecx, n; mov edi, at; std or cld; rep stos; cld` of eax, not one byte repeated.
    const fills = [[100, 0x10, 0xfc, 0xab], [100, 0x700, 0xfd, 0xab],
        [300, 0x803, 0xfc, 0x66, 0xab], [11, 0xf0, 0xfc, 0xab]]
        .flatMap(([count, at, way, ...stos])=>[0xb9, ...le(count), 0xbf,
            ...le(IMAGE + DATA + at), way, 0xf3, ...stos, 0xfc]);
    // mov ebx, 9; the fills; dec ebx; jnz back to them
    const program = { code: [0xbb, ...le(9), ...fills, 0x4b, 0x0f, 0x85,
        ...le(-fills.length - 7), ...END], data: new Uint8Array(0x1000) };
    const model = await leaves(3, { translate: false, wasmInterpreter: false }, program);
    for (const emitRust of [false, 'alone'])
    {
        // A module the engine refuses throws here (`onLoss`).
        const { seen, emitters, regions } = await leaves(3, { worker: true, emitRust }, program,
            // On till it is translated, however busy the machine.
            100, 32, 6 * 2 ** 30);
        assert.deepEqual(seen, model.seen);
        assert.ok(regions > 0, 'translated');
        emitRust && assert.ok(emitters.taken.regions > 0 && emitters.left.regions === 0);
    }
}));

test('a region past the room a worker has at first is emitted once it has more', async()=>{
    // mov ebx, DATA; mov ecx, 40; add [ebx + n], eax, 2,600 times; dec ecx; jnz.
    const word = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >>> by & 0xff);
    const body = Array.from({ length: 2600 }, (_, k)=>[0x01, 0x43, k * 4 & 0x7c]).flat();
    const program = { data: [], code: [0xbb, ...word(IMAGE + DATA), 0xb9, ...word(40), ...body,
        0x49, 0x0f, 0x85, ...word(-(body.length + 7)), ...END] };
    const model = await leaves(1, { translate: false, wasmInterpreter: false }, program);
    const { seen, emitters } = await leaves(1, { worker: true, emitRust: 'alone' }, program);
    assert.deepEqual(seen, model.seen);
    assert.ok(emitters.grown > 0, JSON.stringify(emitters));
    assert.ok(emitters.taken.bytes > body.length, `then taken: ${JSON.stringify(emitters)}`);
});

test('regions past the room their workers have are all taken in the end, on three', async()=>{
    // Each: mov ecx, 3; then push eax; pop eax, 8,100 of the two; dec ecx; jnz - as many
    // instructions as a region has, more than four times what the room at first does for.
    const word = (/** @type {number} */ value)=>[0, 8, 16, 24].map(by=>value >>> by & 0xff);
    const body = Array.from({ length: 8100 }, (_, k)=>(k % 2 === 0 ? 0x50 : 0x58));
    const loop = [0xb9, ...word(3), ...body, 0x49, 0x0f, 0x85, ...word(-(body.length + 7))];
    const program = { data: [], code: [...loop, ...loop, ...loop, ...END] };
    /** @type {string[]} */
    const losses = [];
    const model = await leaves(1, { translate: false, wasmInterpreter: false }, program);
    const { seen, emitters, interpreted, rooms } = await leaves(1, { worker: true, translators: 3,
        emitRust: 'alone', onLoss: (/** @type {string} */ loss)=>losses.push(loss) }, program,
    2 * loop.length);
    assert.deepEqual(seen, model.seen);
    assert.deepEqual(losses, [], 'none left to the interpreter');
    // Two passes of the nine at most: a loop met by falling into it is interpreted once round, and
    // three of one with no code. Its head may have no entry, a region entered further on having it.
    assert.ok(interpreted <= 2 * loop.length, `${interpreted}: ${JSON.stringify(emitters)}`);
    // What one took of the program's memory for such a region it gave back.
    assert.deepEqual(rooms.filter((/** @type {number} */ bytes)=>bytes !== 1 << 20), []);
});
