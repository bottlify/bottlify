/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that collects its own garbage, as a managed runtime does: threads on several executors
 * take blocks from one list, whose link lies in the free block itself, under a lock of a locked
 * instruction. Who finds the list empty stops the others, reads their registers and the word on top
 * of their stacks, and every block found in none of them is free again.
 *
 * Each thread fills its block with a number of its own, works, and looks whether it is all there.
 * A lock two threads hold, a stopped thread that runs on, registers of another moment or a store
 * seen late each give a block to two, and one finds the other's number in it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { assemble, buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value @returns {number[]} */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

const THREADS = 3;
/** So many that threads run beside one another between two collections. */
const BLOCKS = 512;
const ROUNDS = 200_000;
const BLOCK_WORDS = 8;
/** The exit codes: all well; a block with another's number; a thread whose registers were not
 * told. */
const WELL = 7;
const SHARED = 99;
const UNTOLD = 98;
/** CONTEXT_i386, its control and its general registers, and where it keeps those a
 * thread holds a block in: ebx, edx and ecx, and esp. */
const HOLDERS = [0xa4, 0xa8, 0xac];
const CONTEXT_WHOLE = 0x10003;
const CONTEXT_BYTES = 0x2d0;
const CONTEXT_ESP = 0xc4;
const WORKER_AT = 0x200;

/** How the lock is taken, each leaving zero flagged where it was free. */
const LOCKS = {
    // mov ecx, 1; xor eax, eax; lock cmpxchg [lock], ecx
    'lock cmpxchg': (/** @type {number} */ lock)=>[0xb9, ...u32(1), 0x31, 0xc0, 0xf0, 0x0f, 0xb1,
        0x0d, ...u32(lock)],
    // mov eax, 1; xchg [lock], eax; test eax, eax
    xchg: (/** @type {number} */ lock)=>[0xb8, ...u32(1), 0x87, 0x05, ...u32(lock), 0x85, 0xc0],
};

/**
 * @param {keyof typeof LOCKS} lock @param {boolean} [blind]  the collector looks at no register
 */
function program(lock, blind = false){
    return buildExe({
        imports: { 'KERNEL32.dll': ['CreateThread', 'ResumeThread', 'SuspendThread',
            'GetThreadContext', 'Sleep', 'ExitProcess'] },
        codeSize: 0x600,
        data: { lock: u32(0), free: u32(0), done: u32(0), bad: u32(0),
            handles: new Array(4 * THREADS).fill(0),
            contexts: new Array(CONTEXT_BYTES * THREADS).fill(0),
            blocks: new Array(4 * BLOCK_WORDS * BLOCKS).fill(0) },
        code: ({ iat, at, code })=>{
            /** @param {string} name */
            const call = name=>[0xff, 0x15, ...u32(iat(name))];
            const main = assemble([
                ...Array.from({ length: THREADS }, (_, k)=>[
                    // handles[k] = CreateThread(NULL, 0, worker, k, CREATE_SUSPENDED, NULL)
                    0x6a, 0x00, 0x6a, 0x04, 0x6a, k, 0x68, ...u32(code(WORKER_AT)),
                    0x6a, 0x00, 0x6a, 0x00, ...call('CreateThread'),
                    0xa3, ...u32(at('handles') + 4 * k),
                ]).flat(),
                ...Array.from({ length: THREADS }, (_, k)=>[
                    0xff, 0x35, ...u32(at('handles') + 4 * k), ...call('ResumeThread')]).flat(),
                { label: 'wait' },
                0x6a, 0x02, ...call('Sleep'),
                0x83, 0x3d, ...u32(at('bad')), 0x00, { jump: 'jnz', to: 'over' }, // cmp [bad], 0
                0x83, 0x3d, ...u32(at('done')), THREADS, { jump: 'jb', to: 'wait' },
                0xc7, 0x05, ...u32(at('bad')), ...u32(WELL),
                { label: 'over' },
                0xff, 0x35, ...u32(at('bad')), ...call('ExitProcess'),
            ]);
            const work1 = [0xb8, ...u32(100), 0x48, 0x75, 0xfd]; // mov eax, n; L: dec eax; jnz L
            const wordsOf = (/** @type {number} */ opcode, /** @type {any[]} */ ...after)=>
                Array.from({ length: BLOCK_WORDS }, (_, k)=>[opcode, 0x73, 4 * k, ...after]).flat();
            // push dword [handles + esi*4]
            const handle = [0xff, 0x34, 0xb5, ...u32(at('handles'))];
            // imul eax, esi, CONTEXT_BYTES; add eax, contexts
            const context = [0x69, 0xc6, ...u32(CONTEXT_BYTES), 0x05, ...u32(at('contexts'))];
            /** For every other thread, its number in esi. @param {string} name @param {any[]} body */
            const others = (name, body)=>[
                0x31, 0xf6, //                                    xor esi, esi
                { label: name },
                0x39, 0xee, { jump: 'jz', to: `${name} next` }, // cmp esi, ebp
                ...body,
                { label: `${name} next` },
                0x46, 0x83, 0xfe, THREADS, { jump: 'jb', to: name }, // inc esi; cmp esi, THREADS
            ];
            const unlock = [0xc7, 0x05, ...u32(at('lock')), ...u32(0)];
            const worker = assemble([
                0x8b, 0x6c, 0x24, 0x04, 0xbf, ...u32(ROUNDS), // mov ebp, [esp + 4]; mov edi, rounds
                0x31, 0xdb, //                                   xor ebx, ebx
                { label: 'take' },
                ...LOCKS[lock](at('lock')), { jump: 'jz', to: 'mine' },
                0xf3, 0x90, { jump: 'jmp', to: 'take' },
                { label: 'mine' },
                0x8b, 0x1d, ...u32(at('free')), //               mov ebx, [free]
                0x85, 0xdb, { jump: 'jz', to: 'collect' },
                0x8b, 0x03, 0xa3, ...u32(at('free')), //         mov eax, [ebx]; mov [free], eax
                ...unlock,
                0x89, 0xfe, 0xc1, 0xe6, 0x04, 0x09, 0xee, //     esi = edi << 4 | ebp
                ...wordsOf(0x89), //                             mov [ebx + k], esi
                0xf7, 0xc7, ...u32(1), { jump: 'jz', to: 'held' }, // test edi, 1
                0x53, 0x31, 0xdb, ...work1, 0x5b, //             push ebx; xor ebx, ebx; work; pop
                { jump: 'jmp', to: 'look' },
                { label: 'held' },
                0xf7, 0xc7, ...u32(2), { jump: 'jz', to: 'in edx' }, // test edi, 2
                0x89, 0xd9, 0x31, 0xdb, ...work1, 0x89, 0xcb, // mov ecx, ebx; work; mov ebx, ecx
                { jump: 'jmp', to: 'look' },
                { label: 'in edx' },
                0x89, 0xda, 0x31, 0xdb, ...work1, 0x89, 0xd3, // mov edx, ebx; work; mov ebx, edx
                { label: 'look' },
                ...wordsOf(0x39, { jump: 'jnz', to: 'shared' }), // cmp [ebx + k], esi
                0x31, 0xdb, 0x31, 0xc9, 0x31, 0xd2, //           xor ebx, ebx; ecx; edx
                0x4f, { jump: 'jnz', to: 'take' }, //            dec edi
                0xf0, 0xff, 0x05, ...u32(at('done')), //         lock inc dword [done]
                { label: 'idle' },
                0x6a, 0x0a, ...call('Sleep'), { jump: 'jmp', to: 'idle' },

                { label: 'collect' },
                ...others('stop', [
                    ...handle, ...call('SuspendThread'),
                    ...context, 0xc7, 0x00, ...u32(CONTEXT_WHOLE), // mov dword [eax], flags
                    0x50, ...handle, ...call('GetThreadContext'),
                    0x85, 0xc0, { jump: 'jz', to: 'untold' },
                ]),
                0xba, ...u32(at('blocks')), 0x31, 0xc9, //       mov edx, blocks; xor ecx, ecx
                { label: 'sweep' },
                ...others('root', [
                    ...context,
                    ...(blind ? [] : HOLDERS).flatMap(holder=>[ // cmp [the register's], edx
                        0x39, 0x90, ...u32(holder), { jump: 'jz', to: 'kept' }]),
                    0x8b, 0x80, ...u32(CONTEXT_ESP), //          mov eax, [esp's]
                    0x39, 0x10, { jump: 'jz', to: 'kept' }, //   cmp [eax], edx
                ]),
                0x89, 0x0a, 0x89, 0xd1, //                       mov [edx], ecx; mov ecx, edx
                { label: 'kept' },
                0x83, 0xc2, 4 * BLOCK_WORDS, //                  add edx, a block
                0x81, 0xfa, ...u32(at('blocks') + 4 * BLOCK_WORDS * BLOCKS),
                { jump: 'jb', to: 'sweep' },
                0x89, 0x0d, ...u32(at('free')), //               mov [free], ecx
                ...others('resume', [...handle, ...call('ResumeThread')]),
                ...unlock, { jump: 'jmp', to: 'take' },

                { label: 'shared' },
                0xc7, 0x05, ...u32(at('bad')), ...u32(SHARED), { jump: 'jmp', to: 'idle' },
                { label: 'untold' },
                0xc7, 0x05, ...u32(at('bad')), ...u32(UNTOLD), { jump: 'jmp', to: 'idle' },
            ]);
            assert.ok(main.length <= WORKER_AT, `main is ${main.length} bytes`);
            return [...main, ...new Array(WORKER_AT - main.length).fill(0xcc), ...worker];
        },
    });
}

/** @param {Uint8Array} executable @param {number} cores */
async function ends(executable, cores){
    const app = await createApp({ executable,
        cpu: { cores, eager: false, executorNeed: { openAfter: 0 } } });
    try
    {
        const code = (await app.run({ timeoutMs: 90_000 })) >>> 0;
        const metrics = (await app.diagnostics()).find((/** @type {any} */ table)=>
            table.name === 'kernel')?.metrics;
        return { code, atOnce: (metrics?.scheduler ?? metrics).mostAtOnce };
    }
    finally
    {
        await app.dispose();
    }
}

for (const cores of [1, 2, 4])
{
    for (const lock of /** @type {(keyof typeof LOCKS)[]} */ (Object.keys(LOCKS)))
    {
        test('no block a thread holds is given out by a collector that stopped it:'
            + ` ${lock}, ${cores} executor(s)`, { timeout: 120_000 }, async()=>{
            const { code, atOnce } = await ends(program(lock), cores);
            assert.notEqual(code, UNTOLD, 'a stopped thread\'s registers were not told');
            assert.notEqual(code, SHARED, 'a block held was given to another');
            assert.equal(code, WELL);
            cores > 1 && assert.ok(atOnce >= 2, 'threads ran at once');
        });
    }
}

test('a collector that looks at no register gives out a block held', { timeout: 120_000 },
    async()=>{
        assert.equal((await ends(program('xchg', true), 2)).code, SHARED);
    });
