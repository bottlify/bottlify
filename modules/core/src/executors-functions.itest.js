/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * One translation for every executor of a process past its own:
 * their translations are made for the process's shared layout, the
 * same bytes on each, and kept in the store of the run's cache every one of
 * them reads. A routine made hot by a thread on one of them and then run by a
 * thread on another is not emitted there again: the second takes the first's
 * translation from the store.
 * (The process's own executor translates for a layout of its own, its state at
 * constant addresses.)
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[
    value & 0xff, (value >>> 8) & 0xff, (value >>> 16) & 0xff, (value >>> 24) & 0xff,
];

const WORKER_OFFSET = 0x100;
const ROUTINE_OFFSET = 0x140;
/** Left on each executor: the routine's own loop, hot first, gave way to the worker's round it,
 * which has the whole of it. */
const HOT = 1;
/** Times round the routine's loop. */
const LOOPS = 100_000;
/** The files the page makes to say the program may go on. */
const SECOND = 'C:\\second';
const END = 'C:\\end';
/** @param {string} text */
const ascii = text=>[...text].map(character=>character.charCodeAt(0)).concat(0);

/**
 * The main thread starts a worker held to the second executor, and once told
 * another held to the third; told again, it exits with what the routine answered.
 * Each worker runs the routine over and over on an executor of its own: a
 * translation enters service whenever it is ready, not within a count of rounds.
 */
function buildExecutable(){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'SetThreadAffinityMask', 'ResumeThread',
            'GetFileAttributesA', 'Sleep', 'ExitProcess'] },
        codeSize: ROUTINE_OFFSET + 0x40,
        data: { worker: [0, 0, 0, 0], answer: [0, 0, 0, 0], second: ascii(SECOND),
            end: ascii(END) },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            /** call ROUTINE from `from` @param {number} from */
            const callRoutine = from=>[0xe8, ...u32(ROUTINE_OFFSET - (from + 5))];
            /** A worker held to executor `index`, started. @param {number} index */
            const runOn = index=>[
                // CreateThread(NULL, 0, worker, NULL, CREATE_SUSPENDED, NULL)
                0x6a, 0x00, 0x6a, 0x04, 0x6a, 0x00, 0x68, ...u32(code(WORKER_OFFSET)),
                0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'), 0xa3, ...u32(at('worker')),
                0x6a, 1 << index, 0xff, 0x35, ...u32(at('worker')),
                ...call('SetThreadAffinityMask'),
                0xff, 0x35, ...u32(at('worker')), ...call('ResumeThread'),
            ];
            /** Asleep until the file is there. @param {string} name */
            const until = name=>[
                0x6a, 0x01, ...call('Sleep'), //         L: Sleep(1)
                0x68, ...u32(at(name)), ...call('GetFileAttributesA'),
                0x40, 0x74, 0xea, //                     inc eax; jz L
            ];
            const main = [...runOn(1), ...until('second'), ...runOn(2), ...until('end'),
                0xff, 0x35, ...u32(at('answer')), ...call('ExitProcess')]; // ExitProcess([answer])
            const worker = [...callRoutine(WORKER_OFFSET),
                0xa3, ...u32(at('answer')), //           mov [answer], eax
                0xeb, 0xf4]; //                          jmp worker
            const routine = [
                0xb9, ...u32(LOOPS), //                  mov ecx, LOOPS
                0x31, 0xc0, //                           xor eax, eax
                0x01, 0xc8, //                           L: add eax, ecx
                0xc1, 0xc0, 0x03, //                        rol eax, 3
                0x49, 0x75, 0xf8, //                        dec ecx; jnz L
                0x25, 0xff, 0x00, 0x00, 0x00, //         and eax, 0xff
                0xc3, //                                 ret
            ];
            if (main.length > WORKER_OFFSET)
            {
                throw new Error(`main is ${main.length} bytes`);
            }
            return [...main, ...new Array(WORKER_OFFSET - main.length).fill(0x90),
                ...worker, ...new Array(ROUTINE_OFFSET - WORKER_OFFSET - worker.length).fill(0x90),
                ...routine];
        },
    });
}

/** What the routine answers, as x86 computes it. */
function expected(){
    let eax = 0;
    for (let ecx = LOOPS; ecx > 0; ecx--)
    {
        eax = (eax + ecx) >>> 0;
        eax = ((eax << 3) | (eax >>> 29)) >>> 0;
    }
    return eax & 0xff;
}

test('a routine a thread made hot on one executor is taken from the run\'s cache on another',
    { timeout: 120_000 }, async()=>{
        // The cache of what was emitted is the JavaScript's: the Rust alone keeps none (A363).
        const app = /** @type {any} */ (await createApp({ executable: buildExecutable(),
            cpu: { cores: 3 }, cork: { config: { emitRust: false } } }));
        try
        {
            const ran = app.run({ timeoutMs: 90_000 });
            /** The executors' translators, by their last answer. */
            const translators = ()=>(app.debug.tables().find((/** @type {any} */ table)=>
                table.name === 'cpu')?.metrics?.executors ?? []).map(
                (/** @type {any} */ one)=>one?.cork);
            /** Until executor `index` runs all of it translated, `least` of its regions gone to a
             * larger one. @param {number} index @param {number} least */
            const translated = async(index, least)=>{
                // None still on its way from the cache.
                const there = (/** @type {any} */ one)=>one?.regions === HOT
                    && one.absorbed >= least
                    && one.cacheMisses + one.takenUnformed - one.absorbed === HOT;
                const until = performance.now() + 30_000;
                while (!there(translators()[index]) && performance.now() < until)
                {
                    await new Promise(resolve=>setTimeout(resolve, 20));
                }
            };
            await translated(0, 1);
            app.files.write(SECOND, new Uint8Array(1));
            await translated(1, 0);
            const [first, second] = translators();
            app.files.write(END, new Uint8Array(1));
            assert.equal(await ran >>> 0, expected());
            // Emitted on the first, taken on the second: one emission of each for the two.
            assert.deepEqual([first?.regions, second?.regions], [HOT, HOT],
                'each ran it translated');
            assert.deepEqual([first.takenUnformed, first.absorbed, first.moduleBytes > 0],
                [0, 1, true], 'the first emitted both');
            // Whether it met the routine's own loop first is the machine's to say.
            assert.deepEqual([second.takenUnformed - second.absorbed, second.moduleBytes], [HOT, 0],
                'the second formed and emitted nothing');
        }
        finally
        {
            await app.dispose();
        }
    });
