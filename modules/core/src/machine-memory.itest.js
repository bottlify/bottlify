/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the machine's memory (`machineMemory`, the run's account): a run
 * whose processes would together hold more than the machine has never holds
 * more. A parent starts children four at a time, each asking its heap for
 * 100 MiB, which grows its memory to 512 MiB: four at once are 2 GiB past the
 * parent's, and a machine of 1.25 GiB has room for two. The run ends, every
 * child either has its block or is told there is none (as on a machine out of
 * memory, at its block or at its start), and the most the run held is within
 * the machine's memory; the same
 * run without one holds past it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { openAccount } from '@bottlify/cellar';
import { createRunAccount } from './layers/cache/account.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {string} text */
const ascii = text=>[...text].map(character=>character.charCodeAt(0)).concat(0);

const MiB = 1 << 20;
/** What a process the machine had no room to start ends with (STATUS_NO_MEMORY). */
const NO_MEMORY = 0xc0000017;
/** A child that had its block, was refused it, or found no room to start. */
const told = (/** @type {number} */ code)=>code === 0 || code === 1 || code === NO_MEMORY;
const BLOCK = 100 * MiB;
const MEMORY_SIZE = 512 * MiB;

/** A child that takes a heap block of `BLOCK`, writes its last byte, sleeps, and exits 0; 1 where there was none. */
const child = buildExe({
    imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'Sleep', 'ExitProcess'] },
    codeSize: 0x60,
    code: ({ iat })=>[
        0xff, 0x15, ...u32(iat('GetProcessHeap')),
        0x68, ...u32(BLOCK), 0x6a, 0, 0x50, 0xff, 0x15, ...u32(iat('HeapAlloc')),
        0x85, 0xc0, 0x74, 26,
        0xc6, 0x80, ...u32(BLOCK - 1), 1,
        0x68, ...u32(300), 0xff, 0x15, ...u32(iat('Sleep')),
        0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')),
        0x6a, 1, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/**
 * A parent that starts `at` children at once and waits for them, `rounds` times.
 *
 * @param {number} at
 * @param {number} rounds
 */
function parentOf(at, rounds){
    const infos = Array.from({ length: at }, (_, index)=>`info${index}`);
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateProcessA', 'WaitForSingleObject', 'ExitProcess'] },
        data: {
            child: ascii('C:\\App\\child.exe'),
            startup: [...u32(68), ...new Array(64).fill(0)],
            ...Object.fromEntries(infos.map(info=>[info, new Array(16).fill(0)])),
        },
        codeSize: 0x200,
        code: ({ iat, at: address })=>{
            const round = [
                ...infos.flatMap(info=>[
                    0x68, ...u32(address(info)), 0x68, ...u32(address('startup')),
                    0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
                    0x68, ...u32(address('child')), 0x6a, 0,
                    0xff, 0x15, ...u32(iat('CreateProcessA'))]),
                ...infos.flatMap(info=>[0x6a, 0xff, 0xff, 0x35, ...u32(address(info)),
                    0xff, 0x15, ...u32(iat('WaitForSingleObject'))]),
            ];
            return [...Array.from({ length: rounds }, ()=>round).flat(),
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))];
        },
    });
}

/**
 * Every byte of WebAssembly.Memory made or grown while `run` goes on, summed:
 * what a run without a machine's memory takes from the browser, memories
 * taken again by the next process counted once.
 *
 * @param {import('node:test').TestContext} t
 */
function countMemories(t){
    const Made = WebAssembly.Memory;
    const grow = Made.prototype.grow;
    let bytes = 0;
    WebAssembly.Memory = /** @type {any} */ (function(/** @type {any} */ descriptor){
        bytes += descriptor.initial * 65536;
        return new Made(descriptor);
    });
    WebAssembly.Memory.prototype = Made.prototype;
    Made.prototype.grow = function(/** @type {number} */ pages){
        bytes += pages * 65536;
        return grow.call(this, pages);
    };
    t.after(()=>{
        WebAssembly.Memory = Made;
        Made.prototype.grow = grow;
    });
    return ()=>bytes;
}

/**
 * Runs the parent, and answers each child's exit code.
 *
 * @param {{ budget?: import('./layers/cache/account.js').RunAccounts, machineMemory?: number,
 *     cores?: number, concurrency?: 1 | 2, guestCharge?: 'length' | 'given',
 *     machineWaitMs?: number }} how
 */
async function runParent(how){
    const { budget, machineMemory, cores = 1, concurrency = 1, guestCharge,
        machineWaitMs = 5000 } = how;
    const app = await createApp({
        executable: parentOf(4, 2),
        imagePath: 'C:\\App\\parent.exe',
        memorySize: MEMORY_SIZE,
        // A child the machine has no room for fails to start after this, not ten minutes.
        machineWaitMs,
        // The growing memory's account: a process in a space counted by its frames, not
        // its RAM's length, is `roadmap/mmu.md` B3, open with the owner.
        cpu: { cores, space: false, ...guestCharge ? { guestCharge } : {} },
        concurrency,
        ...budget ? { memoryBudget: budget } : {},
        ...machineMemory ? { machineMemory } : {},
        storage: { load: async()=>({ files: [{ path: 'C:\\App\\child.exe', bytes: child }] }) },
    });
    try
    {
        /** @type {number[]} */
        const codes = [];
        app.on('process-resumed', (/** @type {any} */ event)=>codes.push(event.code >>> 0));
        assert.equal(await app.run({ timeoutMs: 300_000 }), 0, 'the parent ran to its end');
        return { codes, diagnostics: app.diagnostics() };
    }
    finally
    {
        await app.dispose();
    }
}

test('without a machine\'s memory, four children at once hold past what a machine of 1.25 GiB has',
    { timeout: 600_000 }, async t=>{
        const made = countMemories(t);
        const { codes } = await runParent({});
        assert.deepEqual(codes, new Array(8).fill(0), 'every child had its block');
        assert.ok(made() > 1280 * MiB, `${made() / MiB} MiB made and grown`);
    });

/** How guests are counted, each run both ways. @type {('length' | 'given')[]} */
const CHARGES = ['length', 'given'];
const CASES = CHARGES.flatMap(guestCharge=>/** @type {[number, 1 | 2][]} */ (
    [[1, 1], [3, 1], [1, 2]]).map(([cores, concurrency])=>({ guestCharge, cores, concurrency })));
for (const { guestCharge, cores, concurrency } of CASES)
{
    const executors = `${cores} executor${cores > 1 ? 's' : ''}`;
    test(`a run never holds more than the machine's memory, guests counted by ${guestCharge}`
        + ` (${executors}${concurrency > 1 ? ', each child in a worker of its own' : ''})`,
    { timeout: 600_000 }, async()=>{
        const budget = createRunAccount({ machineMemory: 1280 * MiB });
        const { codes } = await runParent({ budget, cores, concurrency, guestCharge });
        const report = openAccount(budget.machine).figures();
        const tab = openAccount(budget.tab).figures();
        assert.equal(codes.length, 8, 'every child ran');
        assert.ok(codes.every(told), `codes ${codes}`);
        assert.ok(codes.includes(0), 'a child had its block');
        const limit = /** @type {number} */ (report.limit);
        assert.ok(report.usedPeak <= limit, `peak ${report.usedPeak / MiB} MiB of ${limit / MiB}`);
        assert.ok(report.usedPeak > (guestCharge === 'length' ? 512 : 400) * MiB,
            `the budget counted the guests: ${report.usedPeak / MiB} MiB`);
        // What is kept with the run is its keepers': the cache's segments and
        // their own records and index beside them.
        assert.deepEqual([report.holders, tab.holders], [{}, {}],
            `the processes gave back all they held: ${JSON.stringify([report.kinds, tab.kinds])}`);
        assert.equal(report.kinds.guest.bytes, 0);
        assert.equal(report.used, report.kinds.cache.bytes + report.kinds.keeper.bytes);
        // The translations the run keeps for its processes are the run's own.
        assert.equal(tab.used, tab.kinds.translation.bytes);
    });
}

/**
 * The machine each way of counting is run on: by length a child's memory is
 * its whole 512 MiB, and none has room to start; by what it is given, one
 * child of four has room for its block and the rest are refused theirs. At
 * 640 MiB four children by what they were given all but fitted, and whether
 * one was refused hung on when the round before let its memory go; at 384 MiB
 * they fitted once a process wrote only the system modules it loads (A280).
 * The run's cache is a kind of the same account, its sound output's table and
 * a segment held from the start: the machine is larger by that than one that
 * counted the guests and the engine alone (320 MiB then). The compiled
 * modules' cap is no longer taken at the start (a 32nd of the machine, 11 MiB
 * of 352): smaller by that.
 */
const MACHINE = { length: 640 * MiB, given: 341 * MiB };
for (const guestCharge of CHARGES)
{
    test(`a run made with machineMemory reports it, and a block past it is refused, not a fault`
    + ` (guests counted by ${guestCharge})`,
    { timeout: 300_000 }, async()=>{
        const limit = MACHINE[guestCharge];
        const { codes, diagnostics } = await runParent({ machineMemory: limit, guestCharge,
            // Each child of a round waits for the one before it to end.
            ...guestCharge === 'given' ? { machineWaitMs: 60_000 } : {} });
        assert.equal(codes.length, 8, 'every child ran');
        assert.ok(codes.some(code=>code === 1 || code === NO_MEMORY),
            `a child was told there is no memory: ${codes}`);
        if (guestCharge === 'given')
        {
            // The second round starts in the memories of the first, which the
            // machine counts as given: kept for the children that took them,
            // they held the room those children waited for, and none started.
            assert.ok(codes.every(code=>code === 0 || code === 1),
                `every child started, and had its block or was refused it: ${codes}`);
        }
        const cpu = diagnostics.find((/** @type {any} */ table)=>table.name === 'cpu');
        const machine = cpu?.metrics?.machineMemory;
        assert.ok(machine && machine.limit === limit, JSON.stringify(machine));
        assert.ok(machine.usedPeak <= machine.limit);
        // A bound on the machine's memory nudges no collector V8 runs: it sizes
        // its young generation by what it allocates, and an untouched buffer of
        // a quarter of the guest's memory every 20 ms only forces full
        // collections (api.md: on by default where JavaScriptCore runs alone).
        assert.equal(cpu.metrics.gcNudges, null, 'no nudge on V8');
    });
}

/**
 * A library of `megabytes` mapped: a small image whose last section is that
 * large in memory, as a big DLL's data is, and nothing on disk; relocatable,
 * so it is placed wherever the library space has room.
 *
 * @param {number} megabytes
 */
function bigLibrary(megabytes){
    const bytes = buildExe({ dll: true, imageBase: 0x10000000, dynamicBase: true,
        data: { self: u32(0x10000000) }, relocations: { self: [0] },
        imports: { 'KERNEL32.dll': ['GetCurrentThreadId'] },
        code: ()=>[0xb8, ...u32(1), 0xc2, 0x0c, 0x00] }).slice();
    const view = new DataView(bytes.buffer);
    const coff = view.getUint32(0x3c, true) + 4;
    const sections = view.getUint16(coff + 2, true);
    const optional = coff + 20;
    const table = optional + view.getUint16(coff + 16, true);
    const last = table + (sections - 1) * 40;
    const alignment = view.getUint32(optional + 32, true);
    const size = megabytes * MiB;
    view.setUint32(last + 8, size, true);
    const end = view.getUint32(last + 12, true) + size;
    view.setUint32(optional + 56, Math.ceil(end / alignment) * alignment, true);
    return bytes;
}

test('a library the machine\'s memory has no room for fails to load, and the program goes on',
    { timeout: 120_000 }, async()=>{
        // A setup's custom action loaded a temporary DLL with the machine full:
        // the refusal was thrown, and the setup ended at -1 with its work half done.
        const program = buildExe({
            imports: { 'KERNEL32.dll': ['LoadLibraryA', 'GetLastError', 'ExitProcess'] },
            data: { name: ascii('C:\\App\\big.dll') },
            codeSize: 0x40,
            code: ({ iat, at })=>[
                0x68, ...u32(at('name')), 0xff, 0x15, ...u32(iat('LoadLibraryA')),
                0x85, 0xc0, 0x74, 0x08, //            jz failed
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')), //  loaded: exit 0
                0xff, 0x15, ...u32(iat('GetLastError')), // failed:
                0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ],
        });
        const app = await createApp({ executable: program, imagePath: 'C:\\App\\program.exe',
            // The program and the engine, and the run's cache beside them (its sound
            // output's table and a segment, 36 MiB): room for the library's span,
            // not for its image as well.
            memorySize: 1024 * MiB, machineMemory: 240 * MiB, machineWaitMs: 3000,
            // The growing memory's account (`runParent`), B3 open with the owner.
            cpu: { cores: 1, space: false },
            storage: { load: async()=>({ files: [{ path: 'C:\\App\\big.dll',
                bytes: bigLibrary(120) }] }) } });
        try
        {
            /** @type {any[]} */
            const missing = [];
            app.on('library-missing', (/** @type {any} */ event)=>missing.push(event));
            assert.equal(await app.run({ timeoutMs: 60_000 }) >>> 0, 8,
                'LoadLibrary answered NULL with ERROR_NOT_ENOUGH_MEMORY');
            assert.match(String(missing.at(-1)?.reason), /no room/, 'and said why');
        }
        finally
        {
            await app.dispose();
        }
    });

test('a guest growing past the machine\'s memory has the run\'s cache let cold bodies go first, '
    + 'then its allocation answers NULL and the journal says a loss',
{ timeout: 120_000 }, async()=>{
    const STEP = 16 * MiB;
    const DATA = 8 * MiB;
    // A file of 8 MiB, its pieces the run's cache's (the page file's, in a segment of
    // their own), read twice; then HeapAlloc(heap, 0, 16 MiB) until NULL, a byte
    // written in each block; exit with how many it had.
    const readOnce = ({ iat = /** @type {(name: string) => number} */ (()=>0),
        at = /** @type {(name: string) => number} */ (()=>0) })=>[
        0x6a, 0, 0x68, ...u32(at('read')), 0x68, ...u32(DATA), 0x55, 0x57,
        0xff, 0x15, ...u32(iat('ReadFile')),
        0x6a, 0, 0x6a, 0, 0x6a, 0, 0x57, 0xff, 0x15, ...u32(iat('SetFilePointer'))];
    const program = buildExe({
        imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'CreateFileA', 'ReadFile',
            'SetFilePointer', 'ExitProcess'] },
        data: { name: ascii('C:\\App\\data.bin'), read: u32(0) },
        codeSize: 0x100,
        code: ({ iat, at })=>[
            0xff, 0x15, ...u32(iat('GetProcessHeap')), 0x89, 0xc6,
            0x6a, 0, 0x6a, 0, 0x6a, 3, 0x6a, 0, 0x6a, 1, 0x68, ...u32(0x80000000),
            0x68, ...u32(at('name')), 0xff, 0x15, ...u32(iat('CreateFileA')), 0x89, 0xc7,
            0x68, ...u32(DATA), 0x6a, 0, 0x56, 0xff, 0x15, ...u32(iat('HeapAlloc')), 0x89, 0xc5,
            ...readOnce({ iat, at }), ...readOnce({ iat, at }),
            0x31, 0xdb,
            0x68, ...u32(STEP), 0x6a, 0, 0x56, 0xff, 0x15, ...u32(iat('HeapAlloc')),
            0x85, 0xc0, 0x74, 0x06, 0xc6, 0x00, 0x01, 0x43, 0xeb, 0xe8,
            0x53, 0xff, 0x15, ...u32(iat('ExitProcess')),
        ],
    });
    // The guest's blocks, the program and the cache's 36 MiB, the last block short
    // of no more than the file's pieces the cache can let go (the machine is the
    // guest's alone, A243): 318 and 322 MiB both are.
    const machineMemory = 320 * MiB;
    const app = await createApp({ executable: program, imagePath: 'C:\\App\\program.exe',
        memorySize: 1024 * MiB, machineMemory, cpu: { cores: 1, guestCharge: 'given' },
        // The run's folder, where the cache's only copies go for room.
        pageFile: { root: fakeOpfs().root },
        storage: { load: async()=>({ files: [{ path: 'C:\\App\\data.bin',
            bytes: new Uint8Array(DATA).fill(7) }] }) } });
    try
    {
        /** @type {any[]} */
        const losses = [];
        app.on('loss', (/** @type {any} */ event)=>losses.push(event));
        const blocks = await app.run({ timeoutMs: 60_000 });
        assert.ok(blocks >= 1 && blocks < machineMemory / STEP, `${blocks} blocks`);
        const cache = /** @type {any} */ (app.runCache());
        assert.ok(cache.roomAsked >= 1 && cache.roomMade >= 1, `the cache made room first: ${
            JSON.stringify({ asked: cache.roomAsked, made: cache.roomMade,
                refused: cache.roomRefused, letGo: cache.segmentsLetGo, cooled: cache.cooled })}`);
        assert.ok(cache.segmentsLetGo >= 1, 'its segments let go for the guest');
        assert.ok(cache.cooled >= 1, 'the file\'s pieces went to the run\'s folder for it');
        assert.ok(cache.account.refused >= 1, 'then the account refused the guest');
        const said = losses.filter(loss=>loss.api === 'cpu' && /no room for \d+ bytes of guest/
            .test(loss.detail));
        assert.ok(said.length >= 1,
            `the refusal is a loss in the journal: ${JSON.stringify(losses)}`);
        const report = await app.report();
        const zones = report.diagnostics.find((/** @type {any} */ table)=>table.name === 'zones');
        assert.equal(zones.metrics.limit, machineMemory);
        assert.ok(zones.metrics.account.used <= machineMemory);
    }
    finally
    {
        await app.dispose();
    }
});

/**
 * A program that takes heap blocks of `STEP` until one is refused, a byte
 * written in each, and exits with how many it had.
 */
const STEP = 16 * MiB;
const heapFiller = buildExe({
    imports: { 'KERNEL32.dll': ['GetProcessHeap', 'HeapAlloc', 'ExitProcess'] },
    codeSize: 0x40,
    code: ({ iat })=>[
        0xff, 0x15, ...u32(iat('GetProcessHeap')), 0x89, 0xc6,
        0x31, 0xdb,
        0x68, ...u32(STEP), 0x6a, 0, 0x56, 0xff, 0x15, ...u32(iat('HeapAlloc')),
        0x85, 0xc0, 0x74, 0x06, 0xc6, 0x00, 0x01, 0x43, 0xeb, 0xe8,
        0x53, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

for (const guestCharge of CHARGES)
{
    test(`a guest may take the machine's memory less the run's cache, whatever the engine and`
        + ` the translator hold (guests counted by ${guestCharge})`,
    { timeout: 120_000 }, async()=>{
        // The machine is the guest's memory alone (the owner's ruling of
        // 2026-12-03): the engine's parts and the translator's modules are the
        // tab's, and a 2 GiB machine whose program was refused its heap at 300
        // MiB held 1.8 GB of them. By length the memory grows in powers of two:
        // a machine of 512 MiB and the cache for one that is 512 MiB long.
        const machineMemory = (guestCharge === 'length' ? 544 : 384) * MiB;
        const app = await createApp({ executable: heapFiller, imagePath: 'C:\\App\\program.exe',
            memorySize: 1024 * MiB, machineMemory,
            cpu: { cores: 1, guestCharge, space: false } });
        try
        {
            const blocks = await app.run({ timeoutMs: 60_000 });
            const cpu = app.diagnostics().find((/** @type {any} */ table)=>table.name === 'cpu');
            const machine = cpu.metrics.machineMemory;
            const tab = cpu.metrics.tabMemory;
            // The guest took all of it but the cache and the block it was refused:
            // by its memory's length (the space below its heap among it), or by
            // what it was given (its blocks, images, stack and heap's pages).
            const cache = machine.kinds.cache.bytes + (machine.kinds.keeper?.bytes ?? 0);
            assert.ok(blocks >= 1, `${blocks} blocks`);
            assert.ok(machine.kinds.guest.bytesPeak >= machineMemory - cache - 2 * STEP,
                `the guest held ${machine.kinds.guest.bytesPeak / MiB} MiB at most of a machine`
                + ` of ${machineMemory / MiB}, the cache ${cache / MiB}, ${blocks} blocks:`
                + ` ${JSON.stringify(machine.kinds)}`);
            assert.ok(machine.usedPeak <= machineMemory);
            assert.deepEqual(Object.keys(machine.kinds).sort(), ['cache', 'guest', 'keeper']);
            assert.ok(tab.kinds.engine.bytes > 0, 'the engine\'s parts are counted, on the tab');
            assert.equal(tab.limit, null, 'the tab has no limit unless one is named');
        }
        finally
        {
            await app.dispose();
        }
    });
}

test('the compiled modules a run keeps are paid as they are kept, not their cap at the start',
    { timeout: 60_000 }, async()=>{
        // The cap (a 32nd of the tab) was taken from the translation kind when
        // the run began and every module kept was charged again: 16 MiB of a
        // 512 MiB tab held for nothing in a run of one process.
        const executable = buildExe({ imports: { 'KERNEL32.dll': ['ExitProcess'] },
            codeSize: 0x10, code: ({ iat })=>[0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess'))] });
        const app = await createApp({ executable, tabMemory: 512 * MiB });
        try
        {
            const account = ()=>app.diagnostics().find((/** @type {any} */ table)=>
                table.name === 'cpu').metrics.tabMemory;
            assert.equal(account().kinds.translation.bytes, 0, 'nothing compiled, nothing kept');
            assert.equal(await app.run({ timeoutMs: 30_000 }), 0);
        }
        finally
        {
            await app.dispose();
        }
    });
