/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of an executor keeping its thread past a slice:
 * while no ready thread waits for an executor, another executor runs its thread
 * slice after slice without a word to the process -- a word a slice cost as much
 * as the slice's own work, and 7-Zip's benchmark had the second of two
 * executors waiting on the process for over half its time.
 *
 * What it must not cost: a thread that sleeps on the process's own executor
 * wakes at its time, though the other executor says nothing until then; and a
 * thread suspended while it runs on another executor stops there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launched, tablesOfLaunched } from '../../../tools/fixtures/launched.mjs';
import { createApp } from './app.js';
import { EXECUTORS_WAIT_MS } from './layers/kernel/internal/threads.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

/** An executor for each thread ready with none free: these tests need them open, not by need.
 * @param {number} cores */
const atOnce = cores=>({ cores, eager: false, executorNeed: { openAfter: 0 } });
const WORKER_OFFSET = 0x200;
/** Cork's translators, in workers of their own. */
const TRANSLATOR = new URL('../../cork/src/runtime/translator.worker.js', import.meta.url).href;
/** CreateThread's flag: the thread made stopped, until ResumeThread. */
const CREATE_SUSPENDED = 4;

/**
 * A program of a main thread and a worker routine at `WORKER_OFFSET`.
 *
 * @param {string[]} imports  KERNEL32's, CreateThread among them, and USER32's named with it
 * @param {Record<string, number[]>} data
 * @param {(tools: { call: (name: string) => number[], at: (name: string) => number,
 *     start: (slot: string, flags?: number) => number[] }) => { main: number[],
 *     worker: number[] }} parts
 */
function buildProgram(imports, data, parts){
    return buildExe({
        imports: { 'KERNEL32.dll': imports.filter(name=>!name.startsWith('USER32!')),
            ...imports.some(name=>name.startsWith('USER32!')) ? { 'USER32.dll': imports
                .filter(name=>name.startsWith('USER32!')).map(name=>name.slice(7)) } : {} },
        codeSize: WORKER_OFFSET + 0x80,
        data,
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /**
             * CreateThread(NULL, 0, worker, NULL, flags, NULL), the handle to `slot`.
             * @param {string} slot @param {number} [flags]
             */
            const start = (slot, flags = 0)=>[
                0x6a, 0x00, 0x6a, flags, 0x6a, 0x00, 0x68, ...u32(code(WORKER_OFFSET)),
                0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'), 0xa3, ...u32(at(slot)),
            ];
            const { main, worker } = parts({ call, at, start });
            if (main.length > WORKER_OFFSET)
            {
                throw new Error(`the program's main is ${main.length} bytes`);
            }
            return [...main, ...new Array(WORKER_OFFSET - main.length).fill(0x90), ...worker];
        },
    });
}

/**
 * The exit code, and the scheduler's account.
 *
 * @param {Uint8Array} executable @param {number} cores
 */
async function run(executable, cores){
    const app = await createApp({ executable, cpu: { cores } });
    try
    {
        const code = await app.run({ timeoutMs: 60_000 });
        const tables = await app.diagnostics();
        const kernel = (Array.isArray(tables) ? tables : []).find(table=>table.name === 'kernel');
        return { code: code >>> 0,
            scheduler: kernel?.metrics?.scheduler ?? kernel?.metrics ?? null };
    }
    finally
    {
        await app.dispose();
    }
}

/** Times round a worker's loop: 60 million instructions, a thousand quanta and more. */
const LOOPS = 30_000_000;

test('two threads computing on two executors keep them, not handing their thread back a slice'
    + ' at a time -- the one whose own executor is taken running on the process\'s', async()=>{
    // The main thread counts as a thread of the process's executor, so both
    // workers call the other executor theirs: one runs there, the other here.
    const executable = buildProgram(['CreateThread', 'WaitForSingleObject', 'ExitProcess'],
        { first: [0, 0, 0, 0], second: [0, 0, 0, 0] }, ({ call, at, start })=>{
            /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
            const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
                ...call('WaitForSingleObject')];
            return {
                main: [...start('first'), ...start('second'), ...wait('first'), ...wait('second'),
                    0x6a, 0x07, ...call('ExitProcess')],
                worker: [
                    0xb9, ...u32(LOOPS), //            mov ecx, LOOPS
                    0x49, 0x75, 0xfd, //               L: dec ecx; jnz L
                    0x31, 0xc0, 0xc2, 0x04, 0x00, //   xor eax, eax; ret 4
                ],
            };
        });
    const { code, scheduler } = await run(executable, 2);
    assert.equal(code, 7);
    assert.ok(scheduler?.mostAtOnce >= 2, 'both workers at once');
    // A slice a quantum would be six hundred; kept, a few, as the thread on the
    // process's executor moves to its own once the first is done.
    assert.ok(scheduler?.executorSlices > 0 && scheduler.executorSlices < 60,
        `${scheduler?.executorSlices} slices on the other executor`);
});

test('three threads computing on two executors take turns there a turn long, not a slice',
    async()=>{
        // One more thread than the executors: the other executor's is wanted by
        // a waiting thread at every slice's end. It gives it up when it has held
        // it a turn (`HOLD_MS` in the executor worker), not after each quantum, which took a
        // round trip through the process every 50 us and left it idle for
        // almost half its time.
        const executable = buildProgram(['CreateThread', 'WaitForSingleObject', 'ExitProcess'],
            { first: [0, 0, 0, 0], second: [0, 0, 0, 0], third: [0, 0, 0, 0] },
            ({ call, at, start })=>{
                /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
                const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
                    ...call('WaitForSingleObject')];
                return {
                    main: [...start('first'), ...start('second'), ...start('third'),
                        ...wait('first'), ...wait('second'), ...wait('third'),
                        0x6a, 0x07, ...call('ExitProcess')],
                    worker: [
                        0xb9, ...u32(LOOPS * 2), //        mov ecx, 2 * LOOPS
                        0x49, 0x75, 0xfd, //               L: dec ecx; jnz L
                        0x31, 0xc0, 0xc2, 0x04, 0x00, //   xor eax, eax; ret 4
                    ],
                };
            });
        const app = await createApp({ executable, cpu: { cores: 2 } });
        try
        {
            const began = performance.now();
            assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 7);
            const ms = performance.now() - began;
            const tables = await app.diagnostics();
            const kernel = (Array.isArray(tables) ? tables : [])
                .find(table=>table.name === 'kernel');
            const scheduler = kernel?.metrics?.scheduler ?? kernel?.metrics;
            // A turn a millisecond is about one a millisecond; a quantum each, ten.
            assert.ok(scheduler?.executorSlices > 0 && scheduler.executorSlices < ms * 3,
                `${scheduler?.executorSlices} slices elsewhere in ${Math.round(ms)} ms`);
        }
        finally
        {
            await app.dispose();
        }
    });

test('a thread started while the first still ran, left alone when the first waits for it, comes'
    + ' to the process\'s own executor', async()=>{
    // Started while the main thread runs here, the worker goes to the other
    // executor; once the main thread waits, this one has nothing to run and
    // takes the worker over: its code is translated here for this executor's
    // own layout, and its calls into the host cross nothing.
    const executable = buildProgram(['CreateThread', 'WaitForSingleObject', 'ExitProcess'],
        { first: [0, 0, 0, 0] }, ({ call, at, start })=>({
            main: [...start('first'), 0x6a, 0xff, 0xff, 0x35, ...u32(at('first')),
                ...call('WaitForSingleObject'), 0x6a, 0x07, ...call('ExitProcess')],
            worker: [
                0xb9, ...u32(LOOPS * 5), //        mov ecx, 5 * LOOPS
                0x49, 0x75, 0xfd, //               L: dec ecx; jnz L
                0x31, 0xc0, 0xc2, 0x04, 0x00, //   xor eax, eax; ret 4
            ],
        }));
    const { code, scheduler } = await run(executable, 2);
    assert.equal(code, 7);
    const shared = JSON.parse(scheduler?.sharedTime ?? '{}');
    const here = shared.hereRetired ?? 0;
    const total = here + (shared.elsewhereRetired ?? 0);
    assert.ok(total >= LOOPS * 10, `${total} instructions`);
    // Three hundred million instructions: at most the one run elsewhere it was
    // placed in as it started, ended by this executor calling it back, and the
    // rest here -- not a chain of runs there. How far that run got before the
    // call back is the machine's to say: a busy one keeps this thread off its
    // core while the other runs on.
    const recalled = JSON.parse(scheduler?.recalls ?? '{}')['thread-2']?.recalled ?? 0;
    assert.ok(scheduler?.executorSlices <= 1 && recalled === scheduler?.executorSlices,
        `${scheduler?.executorSlices} runs on the other executor, ${recalled} called back;`
        + ` ${here} of ${total} instructions here`);
});

test('a program of one thread on a machine of four opens no executor past the process\'s own',
    async()=>{
        const executable = buildProgram(['ExitProcess'], {}, ({ call })=>({
            main: [
                0xb9, ...u32(LOOPS), //            mov ecx, LOOPS
                0x49, 0x75, 0xfd, //               L: dec ecx; jnz L
                0x6a, 0x07, ...call('ExitProcess'),
            ],
            worker: [],
        }));
        const app = await createApp({ executable, cpu: atOnce(4) });
        try
        {
            assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 7);
            const tables = await app.diagnostics();
            const cpu = (Array.isArray(tables) ? tables : []).find(table=>table.name === 'cpu');
            assert.deepEqual(cpu?.metrics?.executors, [], 'no worker opened for a thread alone');
        }
        finally
        {
            await app.dispose();
        }
    });

/**
 * The scheduler's and the processor's figures of a run, or empty ones before it has any.
 * @param {any} app
 */
const figuresOf = async app=>{
    const tables = await app.diagnostics();
    const byName = Object.fromEntries((Array.isArray(tables) ? tables : [])
        .map(table=>[table.name, table]));
    return { scheduler: byName.kernel?.metrics?.scheduler ?? byName.kernel?.metrics ?? {},
        cpu: byName.cpu?.metrics ?? {} };
};

/**
 * Looks at a running program until `seen` answers, or the test's own time runs out: how long a
 * machine takes to open an executor or to close one is its own, and no part of the rule.
 * @param {any} app @param {(figures: any) => boolean} seen @returns {Promise<any>}
 */
async function until(app, seen){
    for (const end = performance.now() + 50_000; ;)
    {
        const figures = await figuresOf(app);
        if (seen(figures) || performance.now() > end)
        {
            return figures;
        }
        await new Promise(resolve=>setTimeout(resolve, 20));
    }
}

test('two threads computing open the executor they want, and run at once on it', async()=>{
    const executable = buildProgram(['CreateThread', 'WaitForSingleObject', 'ExitProcess'],
        { first: [0, 0, 0, 0], second: [0, 0, 0, 0] }, ({ call, at, start })=>{
            /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
            const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
                ...call('WaitForSingleObject')];
            return {
                main: [...start('first'), ...start('second'), ...wait('first'), ...wait('second'),
                    0x6a, 0x07, ...call('ExitProcess')],
                worker: [
                    0x49, 0xeb, 0xfd, //               L: dec ecx; jmp L, until the test ends it
                ],
            };
        });
    const app = await createApp({ executable, cpu: atOnce(4) });
    try
    {
        app.run({ timeoutMs: 60_000 }).catch(()=>{});
        const { scheduler, cpu } = await until(app, one=>one.scheduler.mostAtOnce >= 2);
        // Opened as the ready threads wanted them: the main thread may still
        // have been ready beside the two as they started, never more.
        const opened = cpu.executors?.length ?? 0;
        assert.ok(opened >= 1 && opened <= 2, `${opened} executors opened of the 3 there are`);
        assert.ok(scheduler.mostAtOnce >= 2, 'the two ran at once once it opened');
    }
    finally
    {
        await app.dispose();
    }
});

test('a process in a worker of its own opens the executors its threads want, as a launcher\'s'
    + ' run with automatic cores does', async()=>{
    // Each thread pinned to a processor past the first: the run cannot end before
    // both opened, however slowly the machine opens a worker; one that cannot open
    // leaves its thread on the process's own executor, and the run ends with none.
    const executable = buildProgram(['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
        'WaitForSingleObject', 'ExitProcess'],
    { first: [0, 0, 0, 0], second: [0, 0, 0, 0] }, ({ call, at, start })=>{
        /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
        const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
            ...call('WaitForSingleObject')];
        /**
         * Made suspended, pinned to `processor`, and let go.
         * @param {string} slot @param {number} processor
         */
        const pinned = (slot, processor)=>[...start(slot, CREATE_SUSPENDED),
            0x6a, 1 << processor, 0xff, 0x35, ...u32(at(slot)), ...call('SetThreadAffinityMask'),
            0xff, 0x35, ...u32(at(slot)), ...call('ResumeThread')];
        return {
            main: [...pinned('first', 1), ...pinned('second', 2), ...wait('first'),
                ...wait('second'), 0x6a, 0x07, ...call('ExitProcess')],
            worker: [
                0xb9, ...u32(LOOPS), //            mov ecx, LOOPS
                0x49, 0x75, 0xfd, //               L: dec ecx; jnz L
                0x31, 0xc0, 0xc2, 0x04, 0x00, //   xor eax, eax; ret 4
            ],
        };
    });
    // The cores are what an unnamed count gives.
    const app = await createApp(launched({ executable, cpu: atOnce(3) }));
    const tables = tablesOfLaunched(app);
    try
    {
        assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 7);
        const cpu = tables('cpu');
        assert.equal(cpu?.executors, 2, 'executors open; did not open:'
            + ` ${cpu?.executorsUnopened}`);
    }
    finally
    {
        await app.dispose();
    }
});

test('no executor opens before the time a run gives them, asked for at the start or by its'
    + ' threads, and the report says when each opened', async()=>{
    const SPINS = 1_500_000_000;
    const spin = [0xb9, ...u32(SPINS), 0x49, 0x75, 0xfd]; // mov ecx, SPINS; L: dec ecx; jnz L
    const executable = buildProgram(['CreateThread', 'WaitForSingleObject', 'ExitProcess'],
        { first: [0, 0, 0, 0] }, ({ call, at, start })=>({
            main: [...start('first'), ...spin,
                0x6a, 0xff, 0xff, 0x35, ...u32(at('first')), ...call('WaitForSingleObject'),
                0x6a, 0x07, ...call('ExitProcess')],
            worker: [...spin, 0x31, 0xc0, 0xc2, 0x04, 0x00], // ...; xor eax, eax; ret 4
        }));
    const opened = async(/** @type {number} */ executorsAfterMs)=>{
        const app = await createApp({ executable, cpu: { cores: 2, eager: true,
            executorsAfterMs } });
        try
        {
            assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 7);
            return (await figuresOf(app)).cpu;
        }
        finally
        {
            await app.dispose();
        }
    };
    const never = await opened(1e9);
    assert.deepEqual(never.executorsOpened, []);
    assert.equal(never.executorsRanAtOnce, 0, 'both ran on the process\'s own');
    assert.equal(never.executorsUnopened?.length, 0, 'and none is said to have failed');
    const began = performance.now();
    const late = await opened(300);
    const [first] = late.executorsOpened;
    assert.equal(first?.index, 1);
    assert.ok(first.asked >= began + 300 && first.open >= first.asked, JSON.stringify(first));
    assert.equal(late.executorsRanAtOnce, 1, 'opened in the middle, for the two that computed');
});

test('an executor that runs no thread for its span is closed, and the thread that ran there runs'
    + ' again when it wakes, on it opened again, with its state as it left it', async()=>{
    // A thread pinned to the second processor sums 1..1000 into esi, waits on an
    // event the main thread sets once the test has seen the executor closed and
    // pressed a key, and adds the sum again: its registers must cross its
    // executor's close and reopening.
    const executable = buildProgram(['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
        'CreateEventA', 'SetEvent', 'Sleep', 'WaitForSingleObject', 'ExitProcess',
        'USER32!GetAsyncKeyState'],
    { first: [0, 0, 0, 0], event: [0, 0, 0, 0], result: [0, 0, 0, 0] }, ({ call, at, start })=>{
        /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
        const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
            ...call('WaitForSingleObject')];
        // K: Sleep(10); GetAsyncKeyState('A'); test ax, 8000h; jz K
        const key = [0x6a, 0x0a, ...call('Sleep'), 0x6a, 0x41, ...call('GetAsyncKeyState'),
            0x66, 0xa9, 0x00, 0x80];
        // mov ecx, 1000; L: add esi, ecx; dec ecx; jnz L
        const sum = [0xb9, ...u32(1000), 0x01, 0xce, 0x49, 0x75, 0xfb];
        return {
            main: [
                0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, ...call('CreateEventA'),
                0xa3, ...u32(at('event')),
                ...start('first', CREATE_SUSPENDED),
                0x6a, 0x02, 0xff, 0x35, ...u32(at('first')), ...call('SetThreadAffinityMask'),
                0xff, 0x35, ...u32(at('first')), ...call('ResumeThread'),
                ...key, 0x74, -(key.length + 2) & 0xff,
                0xff, 0x35, ...u32(at('event')), ...call('SetEvent'),
                ...wait('first'),
                0xff, 0x35, ...u32(at('result')), ...call('ExitProcess'),
            ],
            worker: [
                0x31, 0xf6, ...sum, //                 xor esi, esi; esi = 500500
                ...wait('event'),
                ...sum, //                             esi = 1001000
                0x89, 0x35, ...u32(at('result')), //   mov [result], esi
                0x31, 0xc0, 0xc2, 0x04, 0x00, //       xor eax, eax; ret 4
            ],
        };
    });
    const app = await createApp({ executable,
        cpu: { cores: 2, eager: false, executorNeed: { windowMs: 50, closeAfter: 4 } } });
    try
    {
        const ending = app.run({ timeoutMs: 60_000 });
        const seen = await until(app, one=>one.cpu.executorsClosed >= 1);
        assert.ok(seen.cpu.executorsClosed >= 1, 'closed while its thread waited');
        const before = seen.scheduler.executorSlices;
        assert.ok(before >= 1, 'the thread had run on it');
        const empty = await until(app, one=>one.cpu.executorRoom.bytes === 0);
        assert.deepEqual(empty.cpu.executorRoom, { bytes: 0, refused: 0 }, 'its pages given back');
        app.input.send({ kind: 'key', code: 'KeyA', down: true });
        assert.equal((await ending) >>> 0, 1001000);
        const { cpu, scheduler } = await figuresOf(app);
        assert.ok(scheduler.executorSlices > before, 'and ran again on it opened again');
        assert.equal(cpu.executorsLost?.length, 0);
        assert.equal(cpu.executorsUnopened?.length, 0);
    }
    finally
    {
        await app.dispose();
    }
});

test('a program that has committed all of its bottle goes on with no executor more, and its pinned'
    + ' thread runs on the process\'s', async()=>{
    // main: a thread stopped and pinned to the second processor; VirtualAlloc(1 MiB) until it is
    // refused; the thread let run and waited for. The thread sums 1..1000: the exit code.
    const executable = buildProgram(['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
        'VirtualAlloc', 'WaitForSingleObject', 'ExitProcess'],
    { first: [0, 0, 0, 0], result: [0, 0, 0, 0] }, ({ call, at, start })=>{
        const commit = [0x6a, 0x04, 0x68, ...u32(0x3000), 0x68, ...u32(0x100000), 0x6a, 0x00,
            ...call('VirtualAlloc'), 0x85, 0xc0];
        return {
            main: [
                ...start('first', CREATE_SUSPENDED),
                0x6a, 0x02, 0xff, 0x35, ...u32(at('first')), ...call('SetThreadAffinityMask'),
                ...commit, 0x75, -(commit.length + 2) & 0xff,
                0xff, 0x35, ...u32(at('first')), ...call('ResumeThread'),
                0x6a, 0xff, 0xff, 0x35, ...u32(at('first')), ...call('WaitForSingleObject'),
                0xff, 0x35, ...u32(at('result')), ...call('ExitProcess'),
            ],
            worker: [
                0x31, 0xf6, 0xb9, ...u32(1000), 0x01, 0xce, 0x49, 0x75, 0xfb,
                0x89, 0x35, ...u32(at('result')), //   mov [result], esi
                0x31, 0xc0, 0xc2, 0x04, 0x00, //       xor eax, eax; ret 4
            ],
        };
    });
    const app = await createApp({ executable, memorySize: 128 << 20, pageFile: false,
        cpu: { cores: 2, eager: false } });
    try
    {
        assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 500500);
        const { cpu, scheduler } = await figuresOf(app);
        assert.equal(cpu.executorRoom.bytes, 0);
        assert.ok(cpu.executorRoom.refused >= 1, 'one was asked for');
        assert.equal(scheduler.executorSlices, 0);
        assert.deepEqual([cpu.executorsLost, cpu.executorsUnopened], [[], []]);
    }
    finally
    {
        await app.dispose();
    }
});

test('a worker its main thread waits on each round, both computing as much between, runs on its'
    + ' own executor and is not kept on the process\'s', async t=>{
    // A frame and its render thread: the main thread sets `go`, computes,
    // waits for `done`; the worker waits for `go`, computes, sets `done`. Each
    // wait leaves the process's executor idle and calls the worker back from
    // its own; counted as the two taking turns, it came to be kept here, the
    // two running one after the other while the other executor idled.
    const ROUNDS = 150;
    const WORK = 1_000_000;
    const executable = buildProgram(
        ['CreateEventA', 'CreateThread', 'SetEvent', 'WaitForSingleObject', 'ExitProcess'],
        { go: [0, 0, 0, 0], done: [0, 0, 0, 0], first: [0, 0, 0, 0] }, ({ call, at, start })=>{
            /** CreateEventA(NULL, FALSE, FALSE, NULL), the handle to `slot`. @param {string} slot */
            const event = slot=>[0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00,
                ...call('CreateEventA'), 0xa3, ...u32(at(slot))];
            /** WaitForSingleObject([slot], INFINITE) @param {string} slot */
            const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
                ...call('WaitForSingleObject')];
            /** SetEvent([slot]) @param {string} slot */
            const set = slot=>[0xff, 0x35, ...u32(at(slot)), ...call('SetEvent')];
            // mov ecx, WORK; L: dec ecx; jnz L
            const compute = [0xb9, ...u32(WORK), 0x49, 0x75, 0xfd];
            const round = [...set('go'), ...compute, ...wait('done'), 0x4e]; // ...; dec esi
            const work = [...wait('go'), ...compute, ...set('done')];
            return {
                main: [...event('go'), ...event('done'), ...start('first'),
                    0xbe, ...u32(ROUNDS), //       mov esi, ROUNDS
                    ...round, 0x0f, 0x85, ...u32(-(round.length + 6) >>> 0), // jnz round
                    0x6a, 0x07, ...call('ExitProcess')],
                worker: [...work, 0xe9, ...u32(-(work.length + 5) >>> 0)], // jmp work
            };
        });
    const { code, scheduler } = await run(executable, 2);
    assert.equal(code, 7);
    const shared = JSON.parse(scheduler?.sharedTime ?? '{}');
    const elsewhere = shared.elsewhereRetired ?? 0;
    const total = (shared.hereRetired ?? 0) + elsewhere;
    assert.ok(total >= ROUNDS * WORK * 2, `${total} instructions`);
    // Whether the two ran at once is the machine's to say: on one busy with
    // other runs the other executor's thread gets less of a processor, does
    // less beside this one than it is called back after, and is rightly
    // counted as taking turns. So each call back is held to what the two sides
    // retired meanwhile (`COUPLED_WORK`), as measured, and the worker's share
    // elsewhere to what those counts allow: where they could not have raised
    // its coupling past `COUPLED` -- reckoned without the share's halving over
    // time and the runs that ended without a call back, which only lower it --
    // it was never kept here. Its work then ran there but for what its call
    // backs brought here, and those that counted as running beside had done
    // half a round's work there first: past a tenth of the run's instructions
    // even with as many taking turns as keep the coupling under a half (kept,
    // a hundredth; on its own executor, near a half).
    const recalled = String(scheduler?.recentRecalls ?? '').split(' | ').filter(Boolean)
        .map(record=>/^(\S+) (\d+)\/(\d+) (turns|beside)$/.exec(record) ?? [record]);
    let coupled = 0;
    let most = 0;
    for (const [record, name, there, beside, verdict] of recalled)
    {
        assert.equal(verdict, Number(beside) === 0 || Number(there) < Number(beside) / 2
            ? 'turns' : 'beside', `counted by what each side did: ${record}`);
        if (name !== 'main')
        {
            coupled = coupled * 0.75 + (verdict === 'turns' ? 0.25 : 0);
            most = Math.max(most, coupled);
        }
    }
    assert.ok(recalled.length < 1024, 'every call back in the record');
    t.diagnostic(`${elsewhere} of ${total} elsewhere; calls back ${scheduler?.recalls},`
        + ` coupled at most ${most.toFixed(3)}`);
    if (most <= 0.5)
    {
        assert.ok(elsewhere > total * 0.1, `never coupled past a half, yet ${elsewhere} of`
            + ` ${total} instructions on the other executor`);
    }
});

test('a stream of small jobs handed to a worker that sleeps between them: how long it stood woken'
    + ' is told', async t=>{
    // A game's main thread, 236 times a frame: ReleaseSemaphore, work of its own, and again; the
    // worker waits for the semaphore, does a tenth of a millisecond of work, and waits.
    const JOBS = 600;
    const WORK = 50_000;
    const executable = buildProgram(['CreateSemaphoreA', 'CreateThread', 'ReleaseSemaphore',
        'WaitForSingleObject', 'ExitProcess'],
    { jobs: [0, 0, 0, 0], first: [0, 0, 0, 0], did: [0, 0, 0, 0] }, ({ call, at, start })=>{
        /** L: dec ecx; jnz L, `turns` times. @param {number} turns */
        const work = turns=>[0xb9, ...u32(turns), 0x49, 0x75, 0xfd];
        // R: ReleaseSemaphore([jobs], 1, NULL); work; dec edi; jnz R
        const round = [0x6a, 0x00, 0x6a, 0x01, 0xff, 0x35, ...u32(at('jobs')),
            ...call('ReleaseSemaphore'), ...work(8 * WORK), 0x4f];
        // R: WaitForSingleObject([jobs], INFINITE); work; inc [did]; dec edi; jnz R
        const job = [0x6a, 0xff, 0xff, 0x35, ...u32(at('jobs')), ...call('WaitForSingleObject'),
            ...work(WORK), 0xff, 0x05, ...u32(at('did')), 0x4f];
        return {
            main: [
                // CreateSemaphoreA(NULL, 0, JOBS, NULL)
                0x6a, 0x00, 0x68, ...u32(JOBS), 0x6a, 0x00, 0x6a, 0x00,
                ...call('CreateSemaphoreA'), 0xa3, ...u32(at('jobs')),
                ...start('first'),
                0xbf, ...u32(JOBS), ...round, 0x0f, 0x85, ...u32(-(round.length + 6)),
                0x6a, 0xff, 0xff, 0x35, ...u32(at('first')), ...call('WaitForSingleObject'),
                0xff, 0x35, ...u32(at('did')), ...call('ExitProcess'),
            ],
            worker: [
                0xbf, ...u32(JOBS), ...job, 0x0f, 0x85, ...u32(-(job.length + 6)),
                0x31, 0xc0, 0xc2, 0x04, 0x00, //       xor eax, eax; ret 4
            ],
        };
    });
    const app = await createApp({ executable, cpu: { cores: 2, eager: true },
        cork: { config: { workerUrl: TRANSLATOR } } });
    try
    {
        assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, JOBS, 'every job done');
        const { scheduler } = await figuresOf(app);
        const { here, elsewhere, boundsUs } = scheduler.wakes;
        t.diagnostic(`given elsewhere ${elsewhere.count}, ${(elsewhere.ms * 1000 / elsewhere.count)
            .toFixed(0)} us each, ${JSON.stringify(elsewhere.under)} by ${boundsUs}; here ${
            here.count}`);
        assert.ok(elsewhere.count > 0, 'it slept between some of them');
        const [ran, , , , , , , , away] = JSON.parse(scheduler.threadTimes)['thread-2'] ?? [];
        assert.ok(away > 0 && away <= ran, `${away} of ${ran} instructions on the other executor`);
        for (const one of [here, elsewhere])
        {
            assert.equal(one.under.reduce((/** @type {number} */ a, /** @type {number} */ b)=>
                a + b, 0), one.count);
        }
    }
    finally
    {
        await app.dispose();
    }
});

test('a thread reads one time-stamp counter on every executor: never back, whichever it last'
    + ' ran on', async()=>{
    // The main thread is pinned to the process's executor and the worker to
    // the other; they take turns reading the counter, each comparing with the
    // last read of either. The other executor opens once the main thread has
    // run a while: counted from that executor's own opening, its counter was
    // behind by as long, every read there went back, and a game timing its
    // frames by it slept as long.
    const ROUNDS = 100;
    /** The exit code's highest byte: the program came to its own end. */
    const DONE = 0x5a;
    // lock inc [inside]; if that is not 1, inc [both]; rdtsc; if edx:eax is below [last],
    // inc [backward]; [last] = edx:eax; lock dec [inside]
    /** @param {(name: string) => number} at */
    const read = at=>[
        0xf0, 0xff, 0x05, ...u32(at('inside')), //         lock inc dword [inside]
        0x83, 0x3d, ...u32(at('inside')), 1, //            cmp dword [inside], 1
        0x74, 6, 0xff, 0x05, ...u32(at('both')), //        je alone; inc dword [both]
        0x0f, 0x31, //                                     rdtsc
        0x3b, 0x15, ...u32(at('last') + 4), //             cmp edx, [last+4]
        0x77, 16, //                                       ja keep
        0x72, 8, //                                        jb back
        0x3b, 0x05, ...u32(at('last')), //                 cmp eax, [last]
        0x73, 6, //                                        jae keep
        0xff, 0x05, ...u32(at('backward')), //             back: inc dword [backward]
        0xa3, ...u32(at('last')), //                       keep: mov [last], eax
        0x89, 0x15, ...u32(at('last') + 4), //             mov [last+4], edx
        0xf0, 0xff, 0x0d, ...u32(at('inside')), //         lock dec dword [inside]
    ];
    const executable = buildProgram(['CreateEventA', 'CreateThread', 'ResumeThread', 'SetEvent',
        'SetThreadAffinityMask', 'Sleep', 'WaitForSingleObject', 'ExitProcess'],
    { go: [0, 0, 0, 0], done: [0, 0, 0, 0], first: [0, 0, 0, 0], last: new Array(8).fill(0),
        backward: [0, 0, 0, 0], inside: [0, 0, 0, 0], both: [0, 0, 0, 0],
        unasked: [0, 0, 0, 0] }, ({ call, at, start })=>{
        /** CreateEventA(NULL, FALSE, FALSE, NULL), the handle to `slot`. @param {string} slot */
        const event = slot=>[0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00,
            ...call('CreateEventA'), 0xa3, ...u32(at(slot))];
        /** WaitForSingleObject([slot], INFINITE); test eax, eax; jz on; inc [unasked]
         * @param {string} slot */
        const wait = slot=>[0x6a, 0xff, 0xff, 0x35, ...u32(at(slot)),
            ...call('WaitForSingleObject'), 0x85, 0xc0, 0x74, 6, 0xff, 0x05, ...u32(at('unasked'))];
        /** SetEvent([slot]) @param {string} slot */
        const set = slot=>[0xff, 0x35, ...u32(at(slot)), ...call('SetEvent')];
        const round = [...read(at), ...set('go'), ...wait('done'), 0x4e]; // ...; dec esi
        const turn = [...wait('go'), ...read(at), ...set('done')];
        return {
            main: [
                0x6a, 0x01, 0x6a, 0xfe, ...call('SetThreadAffinityMask'), // (current, 1)
                0x68, ...u32(300), ...call('Sleep'), //  Sleep(300)
                ...event('go'), ...event('done'),
                ...start('first', 4), //             CREATE_SUSPENDED
                0x6a, 0x02, 0xff, 0x35, ...u32(at('first')), ...call('SetThreadAffinityMask'),
                0xff, 0x35, ...u32(at('first')), ...call('ResumeThread'),
                0xbe, ...u32(ROUNDS), //             mov esi, ROUNDS
                ...round, 0x0f, 0x85, ...u32(-(round.length + 6) >>> 0), // jnz round
                // A byte each, the highest a mark: eax = [unasked] << 16 | [both] << 8 | [backward]
                0xa1, ...u32(at('unasked')), 0xc1, 0xe0, 8, 0x03, 0x05, ...u32(at('both')),
                0xc1, 0xe0, 8, 0x03, 0x05, ...u32(at('backward')), 0x05, ...u32(DONE << 24),
                0x50, ...call('ExitProcess'),
            ],
            worker: [...turn, 0xe9, ...u32(-(turn.length + 5) >>> 0)], // jmp turn
        };
    });
    const app = await createApp({ executable, cpu: atOnce(2) });
    try
    {
        const code = (await app.run({ timeoutMs: 60_000 })) >>> 0;
        assert.equal(code >>> 24, DONE, `it ended by itself: 0x${code.toString(16)}`);
        // Two that read at once say nothing of the counter: a wait let one by without its signal.
        assert.deepEqual({ answeredOtherwise: code >>> 16 & 0xff, bothInside: code >>> 8 & 0xff,
            wentBack: code & 0xff }, { answeredOtherwise: 0, bothInside: 0, wentBack: 0 });
        const tables = await app.diagnostics();
        const kernel = (Array.isArray(tables) ? tables : []).find(table=>table.name === 'kernel');
        const shared = JSON.parse((kernel?.metrics?.scheduler ?? kernel?.metrics)
            ?.sharedTime ?? '{}');
        assert.ok(shared.elsewhereRetired > 0,
            `the worker ran on the other executor: ${JSON.stringify(shared)}`);
    }
    finally
    {
        await app.dispose();
    }
});

test('a thread on another executor polling an event spins in the guest and takes each signal'
    + ' once', async()=>{
    // The worker, pinned to the other executor, polls `go` until a poll takes
    // it, counts, and signals `ack`; the main thread computes and sets `go`,
    // ROUNDS times, each after the last `ack`. Every poll of `go`, the one
    // that takes it too, is answered by the worker's own guest code from the
    // event's word: only the SetEvent of `ack` the main thread waits on
    // crosses, about one a round, where every poll crossed and waited for the
    // process's executor to answer.
    const ROUNDS = 200;
    const executable = buildProgram(['CreateEventA', 'CreateThread', 'ResumeThread', 'SetEvent',
        'SetThreadAffinityMask', 'WaitForSingleObject', 'ExitProcess'],
    { go: [0, 0, 0, 0], ack: [0, 0, 0, 0], first: [0, 0, 0, 0], count: [0, 0, 0, 0] },
    ({ call, at, start })=>{
        /** CreateEventA(NULL, FALSE, FALSE, NULL), the handle to `slot`. @param {string} slot */
        const event = slot=>[0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00, 0x6a, 0x00,
            ...call('CreateEventA'), 0xa3, ...u32(at(slot))];
        /** WaitForSingleObject([slot], timeout) @param {string} slot @param {number} timeout */
        const wait = (slot, timeout)=>[0x68, ...u32(timeout), 0xff, 0x35, ...u32(at(slot)),
            ...call('WaitForSingleObject')];
        /** SetEvent([slot]) @param {string} slot */
        const set = slot=>[0xff, 0x35, ...u32(at(slot)), ...call('SetEvent')];
        // mov ecx, 200 000; L: dec ecx; jnz L -- the worker polls meanwhile
        const compute = [0xb9, ...u32(200_000), 0x49, 0x75, 0xfd];
        const round = [...compute, ...set('go'), ...wait('ack', 0xffffffff), 0x4e]; // dec esi
        const poll = [...wait('go', 0), 0x85, 0xc0]; // ...; test eax, eax
        const turn = [...poll, 0x75, -(poll.length + 2) & 0xff, // jnz poll
            0xff, 0x05, ...u32(at('count')), ...set('ack')]; //   inc dword [count]; SetEvent(ack)
        return {
            main: [
                0x6a, 0x01, 0x6a, 0xfe, ...call('SetThreadAffinityMask'), // (current, 1)
                ...event('go'), ...event('ack'),
                ...start('first', 4), //                 CREATE_SUSPENDED
                0x6a, 0x02, 0xff, 0x35, ...u32(at('first')), ...call('SetThreadAffinityMask'),
                0xff, 0x35, ...u32(at('first')), ...call('ResumeThread'),
                0xbe, ...u32(ROUNDS), //                 mov esi, ROUNDS
                ...round, 0x0f, 0x85, ...u32(-(round.length + 6) >>> 0), // jnz round
                0xff, 0x35, ...u32(at('count')), ...call('ExitProcess'),
            ],
            worker: [...turn, 0xe9, ...u32(-(turn.length + 5) >>> 0)], // jmp turn
        };
    });
    const { code, scheduler } = await run(executable, 2);
    assert.equal(code, ROUNDS, 'every signal taken once');
    const shared = JSON.parse(scheduler?.sharedTime ?? '{}');
    assert.ok(shared.elsewhereRetired > 0, 'the worker ran on the other executor');
    assert.ok(shared.crossings < ROUNDS * 2,
        `${shared.crossings} calls crossed from the other executor in ${ROUNDS} rounds`);
});

test('the process\'s first thread keeps the process\'s own executor when the executor a thread'
    + ' it started wants opens', async()=>{
    // The main thread calls into the host CALLS times while its worker spins
    // on a word it sets after; the worker's executor opens while both are
    // ready, and the worker, if asked about first, is still not the one given
    // this executor: the main thread's calls are answered where it runs, not
    // crossing from the other executor between this one's turns.
    const CALLS = 20_000;
    // Instructions between two calls: the main thread's run, a few hundred
    // milliseconds, is longer than an executor takes to open.
    const BETWEEN = 5_000;
    const executable = buildProgram(
        ['CreateThread', 'WaitForSingleObject', 'GetCurrentProcessId', 'ExitProcess'],
        { first: [0, 0, 0, 0], stop: [0, 0, 0, 0] }, ({ call, at, start })=>({
            main: [
                ...start('first'),
                0xbe, ...u32(CALLS), //            mov esi, CALLS
                ...call('GetCurrentProcessId'), // L: call [GetCurrentProcessId]
                0xb9, ...u32(BETWEEN), //          mov ecx, BETWEEN
                0x49, 0x75, 0xfd, //               M: dec ecx; jnz M
                0x4e, 0x75, 0xef, //               dec esi; jnz L
                0xc7, 0x05, ...u32(at('stop')), ...u32(1), // mov dword [stop], 1
                0x6a, 0xff, 0xff, 0x35, ...u32(at('first')), ...call('WaitForSingleObject'),
                0x6a, 0x07, ...call('ExitProcess'),
            ],
            worker: [
                0x83, 0x3d, ...u32(at('stop')), 0x00, // W: cmp dword [stop], 0
                0x74, 0xf7, //                     je W
                0x31, 0xc0, 0xc2, 0x04, 0x00, //   xor eax, eax; ret 4
            ],
        }));
    // Which thread is asked about first once the executor opens is the run
    // loop's turn order at that moment: without the first thread's home, one
    // run in three put it on the other executor (13592 crossings), so three.
    for (let attempt = 0; attempt < 3; attempt++)
    {
        const app = await createApp({ executable, cpu: atOnce(4) });
        try
        {
            assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 7);
            const tables = await app.diagnostics();
            const kernel = (Array.isArray(tables) ? tables : [])
                .find(table=>table.name === 'kernel');
            const shared = JSON.parse((kernel?.metrics?.scheduler ?? kernel?.metrics)
                ?.sharedTime ?? '{}');
            assert.ok(shared.crossings !== undefined,
                'the scheduler counts the others\' crossings');
            assert.ok(shared.crossings < CALLS / 10, `run ${attempt}: ${shared.crossings} of the`
                + ` main thread's ${CALLS} calls crossed from another executor`);
        }
        finally
        {
            await app.dispose();
        }
    }
});

test('a thread on another executor calling into the host is answered at the process\'s next back'
    + ' edge while the process\'s own thread only computes', async()=>{
    // The worker calls into the host CALLS times; the main thread spins on a
    // word the worker sets after, never calling. Each call is answered inside
    // the main thread's turn, which the other executor's ask interrupts
    // (`interruptProcess`): its turns stay long, not one a call -- where the
    // asks waited for the turn's end, a turn was a quantum, and each call
    // waited 0.57 ms for it. A thread calling into the host this often runs on
    // the process's executor when it may (`keptHere`): the worker is pinned to
    // the other one, as a program that pins it.
    const CALLS = 20_000;
    const executable = buildProgram(
        ['CreateThread', 'SetThreadAffinityMask', 'WaitForSingleObject', 'GetCurrentProcessId',
            'ExitProcess'],
        { first: [0, 0, 0, 0], done: [0, 0, 0, 0] }, ({ call, at, start })=>({
            main: [
                ...start('first'),
                0x6a, 0x02, 0xff, 0x35, ...u32(at('first')), // SetThreadAffinityMask(first, 2)
                ...call('SetThreadAffinityMask'),
                0x83, 0x3d, ...u32(at('done')), 0x00, // S: cmp dword [done], 0
                0x74, 0xf7, //                     je S
                0x6a, 0xff, 0xff, 0x35, ...u32(at('first')), ...call('WaitForSingleObject'),
                0x6a, 0x07, ...call('ExitProcess'),
            ],
            worker: [
                0xbe, ...u32(CALLS), //            mov esi, CALLS
                ...call('GetCurrentProcessId'), // L: call [GetCurrentProcessId]
                0x4e, 0x75, 0xf7, //               dec esi; jnz L
                0xc7, 0x05, ...u32(at('done')), ...u32(1), // mov dword [done], 1
                0x31, 0xc0, 0xc2, 0x04, 0x00, //   xor eax, eax; ret 4
            ],
        }));
    const app = await createApp({ executable, cpu: { cores: 2 } });
    try
    {
        assert.equal((await app.run({ timeoutMs: 60_000 })) >>> 0, 7);
        const tables = await app.diagnostics();
        const byName = Object.fromEntries((Array.isArray(tables) ? tables : [])
            .map(table=>[table.name, table]));
        const scheduler = byName.kernel?.metrics?.scheduler ?? byName.kernel?.metrics;
        const shared = JSON.parse(scheduler?.sharedTime ?? '{}');
        assert.ok(shared.crossings >= CALLS, `${shared.crossings} calls crossed from the worker`);
        assert.ok(byName.cpu?.metrics?.interrupts > 0, 'the process\'s slices were interrupted');
        // Most of them, not a share near all: how many meet the gap between two turns goes
        // with the machine's speed (4 to 10 in a hundred). With the asks left to the turn's
        // end, one of 20 002 was answered inside a turn.
        assert.ok(shared.crossingsInTurn * 2 > shared.crossings,
            `${shared.crossingsInTurn} of ${shared.crossings} crossings answered inside the`
            + ' process\'s own turns');
    }
    finally
    {
        await app.dispose();
    }
});

test('a thread sleeping on the process\'s executor wakes at its time while the other executor'
    + ' runs a thread that never calls into the host', async()=>{
    const SLEEPS = 5;
    const SLEEP_MS = 120; // A byte of the push that hands it over: 127 at most.
    const executable = buildProgram(['CreateThread', 'WaitForSingleObject', 'ExitProcess',
        'Sleep', 'GetTickCount'], {
        spinner: [0, 0, 0, 0], flag: [0, 0, 0, 0], count: [0, 0, 0, 0], began: [0, 0, 0, 0],
    }, ({ call, at, start })=>({
        main: [
            ...start('spinner'),
            ...call('GetTickCount'), 0xa3, ...u32(at('began')),
            ...Array.from({ length: SLEEPS }, ()=>[0x6a, SLEEP_MS, ...call('Sleep')]).flat(),
            ...call('GetTickCount'), 0x2b, 0x05, ...u32(at('began')), //  sub eax, [began]
            0x89, 0xc3, //                                                 mov ebx, eax
            0xc7, 0x05, ...u32(at('flag')), ...u32(1), //                 mov [flag], 1
            0x6a, 0xff, 0xff, 0x35, ...u32(at('spinner')), ...call('WaitForSingleObject'),
            0x53, ...call('ExitProcess'), //                               ExitProcess(ebx)
        ],
        worker: [
            0xff, 0x05, ...u32(at('count')), //                L: inc [count]
            0x83, 0x3d, ...u32(at('flag')), 0x00, //           cmp [flag], 0
            0x74, 0xf1, //                                     je L
            0x31, 0xc0, 0xc2, 0x04, 0x00, //                   xor eax, eax; ret 4
        ],
    }));
    // The process's thread comes back from the other executor each EXECUTORS_WAIT_MS at most,
    // though it hears no word of it: to its deadlines, and to the event loop. Whole waits, by
    // the scheduler's clock, however many sleeps Cellar makes of each: 3.4 ms each, 6.4 with the
    // processors taken, and 48 and more where one lasted to its deadline.
    const { code, scheduler } = await run(executable, 2);
    assert.ok(code >= SLEEPS * SLEEP_MS, `${SLEEPS} sleeps of ${SLEEP_MS} ms took ${code} ms`);
    const { waits, waitMs } = JSON.parse(scheduler.sharedTime);
    assert.ok(waits >= SLEEPS, `it waited ${waits} times in ${SLEEPS} sleeps`);
    assert.ok(waitMs / waits < EXECUTORS_WAIT_MS * 5, `the process waited for the other executor ${
        waits} times, ${(waitMs / waits).toFixed(1)} ms each`);
});

/** CONTEXT_i386 | CONTEXT_CONTROL: eip, esp and the flags. */
const CONTEXT_CONTROL = 0x10001;

for (const cores of [1, 2])
{
    test(`a thread suspended while it runs stops, on ${cores} executor${cores > 1 ? 's' : ''}`,
        async()=>{
            // SuspendThread stops a thread on another processor a little
            // later, as on Windows; reading its context waits for the stop.
            const executable = buildProgram(['CreateThread', 'SuspendThread', 'ExitProcess',
                'Sleep', 'GetThreadContext'], { runner: [0, 0, 0, 0], count: [0, 0, 0, 0],
                seen: [0, 0, 0, 0],
                context: [...u32(CONTEXT_CONTROL), ...new Array(0x2c8).fill(0)] },
            ({ call, at, start })=>({
                main: [
                    ...start('runner'),
                    0x6a, 0x64, ...call('Sleep'), //                         Sleep(100)
                    0xff, 0x35, ...u32(at('runner')), ...call('SuspendThread'),
                    0x68, ...u32(at('context')), 0xff, 0x35, ...u32(at('runner')),
                    ...call('GetThreadContext'), //       GetThreadContext(runner, &context)
                    0xa1, ...u32(at('count')), 0xa3, ...u32(at('seen')), // seen = count
                    0x6a, 0x3c, ...call('Sleep'), //                         Sleep(60)
                    0xa1, ...u32(at('count')), 0x2b, 0x05, ...u32(at('seen')),
                    0x50, ...call('ExitProcess'), //               ExitProcess(count - seen)
                ],
                worker: [
                    0xff, 0x05, ...u32(at('count')), //            L: inc [count]
                    0xeb, 0xf8, //                                 jmp L
                ],
            }));
            const { code } = await run(executable, cores);
            assert.equal(code, 0, `${code} increments after the thread was suspended`);
        });
}

test('a process that pins itself to the second processor and sleeps runs on there once its'
    + ' executor opens', async()=>{
    // A program measuring each processor in turn (Crysis's CPU detection)
    // narrows the process to one and sleeps. With executors opened as they
    // are wanted, the sleeper woke before the second had opened and the turn
    // read as a machine with nothing left to run.
    const executable = buildProgram(['SetProcessAffinityMask', 'Sleep', 'ExitProcess'], {},
        ({ call })=>({
            main: [
                0x6a, 0x02, 0x6a, 0xff, ...call('SetProcessAffinityMask'), // (-1, 2)
                0x6a, 0x64, ...call('Sleep'), //                             Sleep(100)
                0x6a, 0x07, ...call('ExitProcess'),
            ],
            worker: [0xc3],
        }));
    const app = await createApp({ executable, cpu: atOnce(2) });
    try
    {
        assert.equal(await app.run({ timeoutMs: 60_000 }), 7);
    }
    finally
    {
        await app.dispose();
    }
});

test('a launcher whose executors fail under its threads starts its game, in a worker, and exits,'
    + ' the run unbroken', { timeout: 120000 }, async t=>{
    // Each executor's worker fails at its first slice asked while it sleeps between
    // slices, and closes its side of the link (`executor-failed.fixture.js`): the
    // next pump of the process's side threw Fenced into the launcher's run, and the
    // whole run stopped. Two threads pinned past the first processor sleep 20 ms a
    // round; the launcher waits for 40 rounds - every executor slept and failed by
    // then - starts the game and exits.
    const launcher = buildProgram(['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
        'Sleep', 'CreateProcessA', 'ExitProcess'],
    { first: [0, 0, 0, 0], second: [0, 0, 0, 0], rounds: [0, 0, 0, 0],
        command: [...Buffer.from('C:\\game.exe'), 0],
        startup: [...u32(68), ...new Array(64).fill(0)], info: new Array(16).fill(0) },
    ({ call, at, start })=>{
        /**
         * Made suspended, pinned to `processor`, and let go.
         * @param {string} slot @param {number} processor
         */
        const pinned = (slot, processor)=>[...start(slot, CREATE_SUSPENDED),
            0x6a, 1 << processor, 0xff, 0x35, ...u32(at(slot)), ...call('SetThreadAffinityMask'),
            0xff, 0x35, ...u32(at(slot)), ...call('ResumeThread')];
        return {
            main: [...pinned('first', 1), ...pinned('second', 2),
                // L: Sleep(1); cmp dword [rounds], 40; jb L
                0x6a, 0x01, ...call('Sleep'), 0x83, 0x3d, ...u32(at('rounds')), 40,
                0x72, 0xef,
                // CreateProcessA(NULL, "C:\\game.exe", ...); ExitProcess(0)
                0x68, ...u32(at('info')), 0x68, ...u32(at('startup')),
                0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0, 0x6a, 0,
                0x68, ...u32(at('command')), 0x6a, 0, ...call('CreateProcessA'),
                0x6a, 0, ...call('ExitProcess')],
            // L: lock inc dword [rounds]; Sleep(20); jmp L
            worker: [0xf0, 0xff, 0x05, ...u32(at('rounds')), 0x6a, 20, ...call('Sleep'),
                0xeb, 0xef],
        };
    });
    // Sleep(300); ExitProcess(9)
    const game = buildExe({
        imports: { 'KERNEL32.dll': ['Sleep', 'ExitProcess'] },
        code: ({ iat })=>[0x68, ...u32(300), 0xff, 0x15, ...u32(iat('Sleep')),
            0x6a, 9, 0xff, 0x15, ...u32(iat('ExitProcess'))],
    });
    const app = await createApp({ executable: launcher, imagePath: 'C:\\launcher.exe',
        // Their threads' sleeps are the process's, or no executor sleeps between slices.
        cpu: { ...atOnce(3), posts: false, executorWorker: new URL(
            './layers/cpu/internal/executor-failed.fixture.js', import.meta.url).href },
        concurrency: 2,
        storage: { load: async()=>({ files: [{ path: 'C:\\game.exe', bytes: game }] }) } });
    t.after(()=>app.dispose());
    /** @type {string[]} */
    const errors = [];
    app.on('error', (/** @type {any} */ event)=>errors.push(`${event?.reason}:`
        + ` ${event?.error?.message ?? event?.error}`));
    /** @type {string[]} */
    const losses = [];
    app.on('loss', (/** @type {any} */ event)=>losses.push(String(event?.detail ?? '')));
    const code = await app.run({ timeoutMs: 90_000 });
    assert.deepEqual(errors, []);
    assert.equal(code, 9, 'the run\'s code is the game\'s');
    // Said lost with why: at once, or after it where its link was found closed first.
    const why = /executor (\d)(?:'s worker went \(| failed: )Error: broken in its sleep/;
    const said = new Set(losses.map(detail=>why.exec(detail)?.[1]).filter(Boolean));
    assert.deepEqual([...said].sort(), ['1', '2'], `both executors said lost: ${losses}`);
});
