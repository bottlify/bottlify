/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the machine's memory (`machineMemory`, the run's account): a run
 * whose processes would together hold more than the machine has never holds
 * more. A parent starts children four at a time, each asking its heap for
 * 100 MiB (`machine-memory.fixture.js`). The run ends, every child either has its
 * block or is told there is none (as on a machine out of memory, at its block or
 * at its start), and the most the run held is within the machine's memory.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Worker } from 'node:worker_threads';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';
import { PAGE_BYTES, linkBytes } from '@bottlify/cellar';
import { CACHE_CALLS } from './process/run-cache.js';
import { MEMORY_SIZE, runParent } from './machine-memory.fixture.js';
import { fakeOpfs } from './layers/filesystem/internal/opfs.fixture.js';
import { PIECE_SIZE } from './layers/filesystem/internal/memory-store.js';
import { testAccount } from './layers/cpu/testing.fixture.js';
import { bigLibrary } from '../../../tools/fixtures/big-library.mjs';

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

/** The parent, four children at once, twice, and its child. */
const IMAGES = { parent: parentOf(4, 2), child };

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
        bytes += Number(descriptor.initial) * 65536;
        return new Made(descriptor);
    });
    WebAssembly.Memory.prototype = Made.prototype;
    Made.prototype.grow = function(/** @type {number} */ pages){
        bytes += Number(pages) * 65536;
        return grow.call(this, pages);
    };
    t.after(()=>{
        WebAssembly.Memory = Made;
        Made.prototype.grow = grow;
    });
    return ()=>bytes;
}

/**
 * `runParent(how, images)` on a thread of its own: its answer, or a failure where it gave none in
 * `ms` (the worker ended then) - a wait nothing ends holds its thread, not the test file.
 *
 * @param {import('./machine-memory.fixture.js').ParentRun} how @param {number} ms
 * @param {typeof IMAGES} [images]
 * @returns {Promise<Awaited<ReturnType<typeof runParent>>>}
 */
const runParentOnItsOwnThread = (how, ms, images = IMAGES)=>new Promise((resolve, reject)=>{
    const url = JSON.stringify(new URL('./machine-memory.fixture.js', import.meta.url).href);
    const worker = new Worker(`const threads = require('node:worker_threads');
        import(${url}).then(fixture=>fixture.runParent(threads.workerData.how,
            threads.workerData.images)).then(answer=>threads.parentPort.postMessage(answer))`,
    { eval: true, workerData: { how, images } });
    const timer = setTimeout(()=>{
        void worker.terminate();
        reject(new Error(`the run did not end in ${ms} ms: a wait nothing ends`));
    }, ms);
    worker.once('message', answer=>{
        clearTimeout(timer);
        void worker.terminate();
        resolve(answer);
    });
    worker.once('error', error=>{
        clearTimeout(timer);
        reject(error);
    });
});

test('four children at once, twice, each have their block in frames of the run\'s memory, and'
    + ' make no memory of their own', { timeout: 600_000 }, async t=>{
    const made = countMemories(t);
    // Four blocks of 100 MiB, each child's range and images beside them: a bottle of 1 GiB.
    const { codes } = await runParent({ memorySize: 2 * MEMORY_SIZE }, IMAGES);
    assert.deepEqual(codes, new Array(8).fill(0), 'every child had its block');
    assert.ok(made() <= 2 * MEMORY_SIZE + 2 * MiB, `${made() / MiB} MiB made and grown: the`
            + ' run\'s memory alone');
});

/**
 * The executors, the workers, and how many children of four hold their blocks at once: with
 * three executors a process holds more, and two fit; else the first is gone as the last starts.
 */
const CASES = /** @type {[number, 1 | 2, number][]} */ ([[1, 1, 3], [3, 1, 2], [1, 2, 3]])
    .map(([cores, concurrency, atOnce])=>({ cores, concurrency, atOnce }));
for (const { cores, concurrency, atOnce } of CASES)
{
    const executors = `${cores} executor${cores > 1 ? 's' : ''}`;
    test('a run never holds more than the machine\'s memory, its guests counted by their frames'
        + ` (${executors}${concurrency > 1 ? ', each child in a worker of its own' : ''})`,
    { timeout: 600_000 }, async()=>{
        // An account of 1.25 GiB over a bottle of 512 MiB and its page file: four blocks
        // at once fill its RAM, and a child whose block finds no page waited for one for
        // ever, the spaces that held the pages its own thread's or asleep.
        const how = { account: { machineMemory: 1280 * MiB }, cores, concurrency, pageFile: true };
        const { codes, machine: report, tab } = /** @type {any} */ (
            await runParentOnItsOwnThread(how, 120_000));
        assert.equal(codes.length, 8, 'every child ran');
        assert.ok(codes.every(told), `codes ${codes}`);
        assert.ok(codes.includes(0), 'a child had its block');
        const limit = /** @type {number} */ (report.limit);
        assert.ok(report.usedPeak <= limit, `peak ${report.usedPeak / MiB} MiB of ${limit / MiB}`);
        // What a process holds beside its block, measured: a parent and its one child.
        const one = /** @type {any} */ (await runParentOnItsOwnThread(how, 120_000,
            { parent: parentOf(1, 1), child }));
        assert.deepEqual(one.codes, [0]);
        const process = (one.machine.kinds.guest.bytesPeak - BLOCK) / 2;
        const guests = atOnce * BLOCK + (atOnce + 1) * process;
        const counted = report.kinds.guest.bytesPeak;
        assert.ok(process > 0 && counted >= guests - MiB, `the budget counted the guests:`
            + ` ${counted / MiB} MiB of ${guests / MiB}`);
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
 * A machine with room for one or two children's blocks of four: the rest are refused
 * their block, or their start where it has no room for a child's own range.
 */
const MACHINE = 341 * MiB;
test('a run made with machineMemory reports it, and a block past it is refused, not a fault',
    { timeout: 300_000 }, async()=>{
        const limit = MACHINE;
        const { codes, cpu } = await runParent({ machineMemory: limit }, IMAGES);
        assert.equal(codes.length, 8, 'every child ran');
        assert.ok(codes.some(code=>code === 1 || code === NO_MEMORY),
            `a child was told there is no memory: ${codes}`);
        assert.ok(codes.includes(0), `a child had its block: ${codes}`);
        const machine = cpu?.machineMemory;
        assert.ok(machine && machine.limit === limit, JSON.stringify(machine));
        assert.ok(machine.usedPeak <= machine.limit);
    });

// A Windows commits no more than its RAM and page file hold. A bottle of 512 MiB with no disk
// for a page file promised a machine of 1.25 GiB the pages its RAM did not have.
// Five blocks of 100 MiB at once have no room there, whatever a process takes beside its own.
test('a machine\'s memory past the RAM and page file is the commit limit, said; the children'
    + ' past it are refused their block', { timeout: 300_000 }, async()=>{
    const { codes, said, cpu } = /** @type {any} */ (await runParentOnItsOwnThread(
        { machineMemory: 1280 * MiB }, 120_000, { parent: parentOf(5, 1), child }));
    assert.equal(cpu.machineMemory.limit, MEMORY_SIZE, 'no page file: the RAM alone');
    assert.ok(said.some((/** @type {string} */ line)=>/^machineMemory: machineMemory of 1280 MiB is past the commit limit, the RAM and page file of 512 MiB/
        .test(line)), `said: ${said}`);
    assert.equal(codes.length, 5, 'every child ran');
    assert.ok(codes.every(told), `codes ${codes}`);
    assert.ok(codes.includes(0), `a child had its block: ${codes}`);
    assert.ok(codes.some((/** @type {number} */ code)=>code !== 0), `a child was refused: ${codes}`);
    assert.ok(cpu.machineMemory.usedPeak <= MEMORY_SIZE);
});

test('an account of the caller\'s that promises more than the RAM and page file is refused',
    { timeout: 60_000 }, async()=>{
        await assert.rejects(createApp({ executable: IMAGES.child, memorySize: 64 * MiB,
            memoryBudget: testAccount({ machineMemory: 1280 * MiB }) }),
        /a machine's account of 1280 MiB over a run whose RAM and page file hold 64 MiB/);
        await assert.rejects(createApp({ executable: IMAGES.child, memorySize: 64 * MiB,
            memoryBudget: testAccount() }), /a machine's account of no limit/);
    });

// The program, its process's range and the run's cache beside them, in 240 MiB: no room
// for a 300 MiB library, refused as it is mapped and by its name. An image's frames are its
// file's until written, charged to the commit limit, not the RAM: a smaller one loads.
for (const { megabytes, refused } of [
    { megabytes: 300, refused: /cannot hold C:\\App\\big\.dll/ },
])
{
    test(`a library of ${megabytes} MiB the machine's memory has no room for fails to load,`
    + ' twice alike, and the program goes on', { timeout: 120_000 }, async()=>{
        // A setup's custom action loaded a temporary DLL with the machine full:
        // the refusal was thrown, and the setup ended at -1 with its work half done.
        const program = buildExe({
            imports: { 'KERNEL32.dll': ['LoadLibraryA', 'GetLastError', 'ExitProcess'] },
            data: { name: ascii('C:\\App\\big.dll') },
            codeSize: 0x40,
            code: ({ iat, at })=>[
                0x68, ...u32(at('name')), 0xff, 0x15, ...u32(iat('LoadLibraryA')),
                0x68, ...u32(at('name')), 0xff, 0x15, ...u32(iat('LoadLibraryA')),
                0x85, 0xc0, 0x74, 0x08, //            jz failed
                0x6a, 0, 0xff, 0x15, ...u32(iat('ExitProcess')), //  loaded: exit 0
                0xff, 0x15, ...u32(iat('GetLastError')), // failed:
                0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
            ],
        });
        const app = await createApp({ executable: program, imagePath: 'C:\\App\\program.exe',
            memorySize: 1024 * MiB, machineMemory: 240 * MiB, cpu: { cores: 1 },
            storage: { load: async()=>({ files: [{ path: 'C:\\App\\big.dll',
                bytes: bigLibrary(megabytes) }] }) } });
        try
        {
            /** @type {any[]} */
            const missing = [];
            for (const event of ['library-missing', 'libraries-missing'])
            {
                app.on(event, (/** @type {any} */ said)=>missing.push(said));
            }
            assert.equal(await app.run({ timeoutMs: 60_000 }) >>> 0, 8,
                'LoadLibrary answered NULL with ERROR_NOT_ENOUGH_MEMORY');
            assert.match(String(missing[0]?.reason), refused, 'and said why');
        }
        finally
        {
            await app.dispose();
        }
    });
}

test("a guest growing past the machine's memory has the run's cache let cold bodies go first, "
    + 'then its allocation answers NULL and the journal says a loss',
{ timeout: 120_000 }, async()=>{
    await checkColdBodies(1);
});

test('a guest in a space reclaims cold cache pages only if that admits another block, and no more'
    + ' of them than it needs', { timeout: 120_000 }, async()=>{
    // A MiB less than the block needs with every piece gone, then a MiB more, and half of them.
    await checkColdBodies(-1);
    await checkColdBodies(1);
    await checkColdBodies(4);
});

/** The blocks the program of `runColdBodies` takes, and the file whose pieces are in the cache. */
const COLD_STEP = 16 * MiB;
const COLD_DATA = 8 * MiB;
/** The block that fits only once the file's pieces leave. */
const COLD_BLOCKS = 17;

/** What a run of `runColdBodies` holds beside its blocks: asked once. @type {Promise<number> | null} */
let coldFixed = null;
/**
 * A machine in which block `blocks` fits only once the file's pieces leave the cache, with
 * `spare` MiB over: what a run holds beside its blocks is measured, as it changes with every
 * change of what a process starts with.
 *
 * @param {number} blocks @param {number} spare
 */
const machineWith = async(blocks, spare)=>{
    coldFixed ??= runColdBodies(256 * MiB).then(({ blocks: had, cache })=>{
        const { guest, cache: pieces, keeper } = cache.account.kinds;
        assert.ok(pieces.bytesPeak >= COLD_DATA, 'the file\'s pieces were in the cache');
        return guest.bytesPeak - had * COLD_STEP + pieces.bytesPeak + keeper.bytesPeak;
    });
    return await coldFixed + blocks * COLD_STEP - COLD_DATA + spare * MiB;
};

/**
 * A program over a machine of `machineMemory` that has a file's pieces in the run's cache and
 * then takes blocks until one is refused: how many it had, and the run's figures at its end.
 *
 * @param {number} machineMemory
 */
async function runColdBodies(machineMemory){
    const STEP = COLD_STEP;
    const DATA = COLD_DATA;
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
    const app = await createApp({ executable: program, imagePath: 'C:\\App\\program.exe',
        memorySize: 1024 * MiB, machineMemory, cpu: { cores: 1 },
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
        const cpu = app.diagnostics().find((/** @type {any} */ layer)=>layer.name === 'cpu');
        const cache = /** @type {any} */ (app.runCache());
        return { blocks, losses, cpu, cache, report: await app.report() };
    }
    finally
    {
        await app.dispose();
    }
}

/**
 * The run of `runColdBodies` checked, in a machine of `spare` MiB more than the last block needs
 * with every piece of the file gone: it had that block and only the pieces it needed left the
 * cache, or, short of it, it had one fewer and they all stayed.
 *
 * @param {number} spare
 */
async function checkColdBodies(spare){
    const reclaims = spare >= 0;
    const expected = reclaims ? COLD_BLOCKS : COLD_BLOCKS - 1;
    const machineMemory = await machineWith(COLD_BLOCKS, spare);
    const { blocks, losses, cpu, cache, report } = await runColdBodies(machineMemory);
    assert.equal(blocks, expected, `blocks in ${machineMemory / MiB} MiB`);
    assert.equal(cpu.metrics.guestMemory.inRun, true);
    assert.ok(cache.roomAsked >= 1);
    assert.ok(cache.account.usedPeak <= machineMemory);
    if (reclaims)
    {
        assert.ok(cache.roomMade >= 1, 'the cache made room first');
        assert.ok(cache.cooled >= 1, 'the file pieces went to the run folder');
        const needed = (COLD_DATA - spare * MiB) / PIECE_SIZE;
        assert.ok(cache.cooled <= needed, `${cache.cooled} pieces left for ${needed} of room`);
    }
    else
    {
        assert.equal(cache.roomMade, 0);
        assert.ok(cache.roomRefused >= 1);
        assert.equal(cache.segmentsLetGo, 0);
        assert.equal(cache.cooled, 0, 'no disk write for a request that cannot fit');
    }
    assert.ok(cache.account.refused >= 1, 'then the account refused the guest');
    const said = losses.filter(loss=>loss.api === 'cpu' && /no room for \d+ bytes of guest/
        .test(loss.detail));
    assert.ok(said.length >= 1,
        `the refusal is a loss in the journal: ${JSON.stringify(losses)}`);
    const zones = report.diagnostics.find((/** @type {any} */ table)=>table.name === 'zones');
    assert.equal(zones.metrics.limit, machineMemory);
    assert.ok(zones.metrics.account.used <= machineMemory);
}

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

test('a guest may take the machine\'s memory less the run\'s cache, whatever the engine and'
    + ' the translator hold', { timeout: 120_000 }, async()=>{
    // The machine is the guest's memory alone (the owner's ruling of
    // 2026-12-03): the engine's parts and the translator's modules are the
    // tab's, and a 2 GiB machine whose program was refused its heap at 300
    // MiB held 1.8 GB of them.
    const machineMemory = 384 * MiB;
    const app = await createApp({ executable: heapFiller, imagePath: 'C:\\App\\program.exe',
        memorySize: 1024 * MiB, machineMemory, cpu: { cores: 1 } });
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

// Hold the free pages while the child starts, then return them to the parent.
for (const [phase, flat] of /** @type {[string, boolean][]} */ ([['local', false],
    ['attach', false], ['worker', false], ['worker', true]]))
{
    test(`a child whose start finds no pages reports STATUS_NO_MEMORY (${phase}`
        + `${flat ? ', its parent in one run' : ''})`,
    { timeout: 120_000 }, async t=>{
        const concurrency = phase === 'local' ? 1 : 2;
        /** @type {any} */
        let run = null;
        /** @type {number[]} */
        const held = [];
        const app = await createApp({ executable: parentOf(1, 1),
            imagePath: 'C:\\App\\parent.exe', memorySize: (flat ? 1024 : 128) * MiB,
            cork: { config: { flatSpace: flat } },
            concurrency, cpu: { cores: 1 }, cache: { budget: 32 * MiB },
            onRunMemory: (/** @type {any} */ memory)=>{
                run = memory;
            },
            storage: { load: async()=>({ files: [{ path: 'C:\\App\\child.exe',
                bytes: child }] }) } });
        try
        {
            /** @type {number[]} */
            const codes = [];
            /** @type {string[]} */
            const errors = [];
            app.on('error', (/** @type {any} */ event)=>errors.push(String(event.error)));
            const attach = t.mock.method(run, 'attach');
            const beginning = concurrency === 1 ? 'process-child' : 'process-started';
            app.on(beginning, (/** @type {any} */ event)=>{
                if (!/child[.]exe$/i.test(event.image))
                {
                    return;
                }
                for (let page = run.pages.take(); page !== null; page = run.pages.take())
                {
                    held.push(page.page);
                }
                if (phase === 'worker')
                {
                    // Leave just enough for the link to the new worker, a run of pages: the
                    // last ones taken need not be neighbours.
                    const count = Math.ceil(linkBytes(CACHE_CALLS) / PAGE_BYTES);
                    held.sort((a, b)=>a - b).splice(-count).forEach(page=>run.pages.give(page));
                }
            });
            app.on('process-resumed', (/** @type {any} */ event)=>{
                codes.push(event.code >>> 0);
                held.splice(0).forEach(page=>run.pages.give(page));
            });
            assert.equal(await app.run({ timeoutMs: 60_000 }), 0);
            assert.ok(held.length === 0 && codes.length === 1, `${codes}`);
            assert.equal(codes[0], NO_MEMORY, `the child's code: ${codes[0]}, ${errors}`);
            assert.deepEqual(errors, []);
            if (phase === 'worker')
            {
                assert.ok(await attach.mock.calls.at(-1)?.result, 'the child joined');
            }
        }
        finally
        {
            held.splice(0).forEach(page=>run.pages.give(page));
            await app.dispose();
        }
    });
}
