/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that collects its own garbage, as a managed runtime does: threads on several executors
 * take blocks from one list, whose link lies in the free block itself, under a lock of a locked
 * instruction. Who finds the list empty stops the others, reads all their registers and the word on
 * top of their stacks, and every block found in none of them is free again.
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
// Long enough for the other executors to open within it: at 100,000 it was over in half a second.
const ROUNDS = 800_000;
/** Turns of a loop a block is held for. */
const WORK = 100;
const BLOCK_WORDS = 8;
/** The exit codes: all well; a block with another's number; a thread whose registers were not
 * told. */
const WELL = 7;
const SHARED = 99;
const UNTOLD = 98;
/**
 * What differs by width: a CONTEXT's bytes and where its flags lie, which ask for its control and
 * general registers; where those begin and how many there are, and where the stack pointer is; and
 * the registers a thread holds a block in, by their numbers.
 */
const WIDTHS = {
    32: { bytes: 0x2d0, flagsAt: 0, flags: 0x10003, from: 0x9c, count: 7, stackAt: 0xc4,
        holders: [0, 1, 2, 3, 5, 6, 7] },
    64: { bytes: 0x4d0, flagsAt: 0x30, flags: 0x100003, from: 0x78, count: 16, stackAt: 0x98,
        holders: [0, 1, 2, 3, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15] },
};
const WORKER_AT = 0x200;
/** What a worker goes on with is in these: its number, its block's own number and its count. */
const IN_USE = [5, 6, 7];

/** How the lock is taken, each leaving zero flagged where it was free. */
const LOCKS = {
    // mov ecx, 1; xor eax, eax; lock cmpxchg [lock], ecx
    'lock cmpxchg': (/** @type {number[]} */ lock)=>[0xb9, ...u32(1), 0x31, 0xc0, 0xf0, 0x0f,
        0xb1, lock[0] | 8, ...lock.slice(1)],
    // mov eax, 1; xchg [lock], eax; test eax, eax
    xchg: (/** @type {number[]} */ lock)=>[0xb8, ...u32(1), 0x87, ...lock, 0x85, 0xc0],
};

/**
 * @param {32 | 64} bits @param {keyof typeof LOCKS} lock
 * @param {boolean} [blind]  the collector looks at no register
 */
function program(bits, lock, blind = false){
    const long = bits === 64;
    const P = bits / 8;
    const W = long ? [0x48] : [];
    const context = WIDTHS[bits];
    return buildExe({
        bits,
        imports: { 'KERNEL32.dll': ['CreateThread', 'ResumeThread', 'SuspendThread',
            'GetThreadContext', 'Sleep', 'ExitProcess'] },
        codeSize: 0x900,
        data: { lock: u32(0), free: new Array(8).fill(0), done: u32(0), bad: u32(0),
            handles: new Array(P * THREADS).fill(0),
            contexts: new Array(context.bytes * THREADS + 16).fill(0),
            blocks: new Array(4 * BLOCK_WORDS * BLOCKS).fill(0) },
        code: ({ iat, at, code })=>{
            const contexts = Math.ceil(at('contexts') / 16) * 16;
            /** What follows an opcode for `[address]` and a register, or a number of an opcode's.
             * @param {number} address @param {number} [register] */
            const abs = (address, register = 0)=>[...long ? [register << 3 | 4, 0x25]
                : [register << 3 | 5], ...u32(address)];
            // mov eax, [its slot]'s place; call [eax]
            const call = (/** @type {string} */ name)=>[0xb8, ...u32(iat(name)), 0xff, 0x10];
            /** A call of one small number. @param {string} name @param {number} value */
            const callWith = (name, value)=>[...long ? [0xb9, ...u32(value)] : [0x6a, value],
                ...call(name)];
            // handles[k] = CreateThread(NULL, 0, worker, k, CREATE_SUSPENDED, NULL)
            const create = (/** @type {number} */ k)=>[...long
                ? [0x31, 0xc9, 0x31, 0xd2, 0x41, 0xb8, ...u32(code(WORKER_AT)), 0x41, 0xb9,
                    ...u32(k), 0xc7, 0x44, 0x24, 0x20, ...u32(4), 0x48, 0xc7, 0x44, 0x24, 0x28,
                    ...u32(0)]
                : [0x6a, 0x00, 0x6a, 0x04, 0x6a, k, 0x68, ...u32(code(WORKER_AT)), 0x6a, 0x00,
                    0x6a, 0x00],
            ...call('CreateThread'), ...W, 0x89, ...abs(at('handles') + P * k)];
            const each = (/** @type {(k: number) => any[]} */ make)=>
                Array.from({ length: THREADS }, (_, k)=>make(k)).flat();
            const main = assemble([
                ...long ? [0x48, 0x83, 0xec, 0x38] : [], //       sub rsp, 0x38
                ...each(create),
                ...each(k=>[...long ? [0x48, 0x8b] : [0xff], ...abs(at('handles') + P * k,
                    long ? 1 : 6), ...call('ResumeThread')]),
                { label: 'wait' },
                ...callWith('Sleep', 2),
                0x83, ...abs(at('bad'), 7), 0x00, { jump: 'jnz', to: 'over' }, // cmp [bad], 0
                0x83, ...abs(at('done'), 7), THREADS, { jump: 'jb', to: 'wait' },
                0xc7, ...abs(at('bad')), ...u32(WELL),
                { label: 'over' },
                ...long ? [0x8b, ...abs(at('bad'), 1)] : [0xff, ...abs(at('bad'), 6)],
                ...call('ExitProcess'),
            ]);
            const wordsOf = (/** @type {number} */ opcode, /** @type {any[]} */ ...after)=>
                Array.from({ length: BLOCK_WORDS }, (_, k)=>[opcode, 0x73, 4 * k, ...after]).flat();
            // mov counter, n; L: dec counter; jnz L
            const work = (counter = 0)=>[0xb8 | counter, ...u32(WORK), 0xff, 0xc8 | counter, 0x75,
                0xfc];
            /** The block held in a register alone. @param {number} r */
            const heldIn = r=>{
                const high = r >> 3, low = r & 7;
                const used = IN_USE.includes(r);
                return r === 3 ? work() : [
                    ...used ? [0x50 | low] : [], //                push r
                    ...long ? [0x48 | high] : [], 0x89, 0xd8 | low, // mov r, ebx
                    0x31, 0xdb, ...work(r === 0 ? 1 : 0), //       xor ebx, ebx
                    ...long ? [0x48 | high << 2] : [], 0x89, 0xc3 | low << 3, // mov ebx, r
                    ...used ? [0x58 | low] //                      pop r, or xor r, r
                        : [...high ? [0x45] : [], 0x31, 0xc0 | low << 3 | low]];
            };
            const ways = [...context.holders.map(heldIn),
                [0x53, 0x31, 0xdb, ...work(), 0x5b]]; //           push ebx; ...; pop ebx
            /** A call on the handle of thread esi, and its context, eax, where that is asked for.
             * @param {string} name */
            const onThread = name=>[...name !== 'GetThreadContext' ? []
                : long ? [0x89, 0xc2] : [0x50], //                 the second argument
            ...long ? [0x48, 0x8b, 0x0c, 0xf5] : [0xff, 0x34, 0xb5], ...u32(at('handles')),
            ...call(name)];
            // imul eax, esi, its bytes; add eax, contexts
            const contextOf = [0x69, 0xc6, ...u32(context.bytes), 0x05, ...u32(contexts)];
            /** For every other thread, its number in esi. @param {string} name @param {any[]} body */
            const others = (name, body)=>[
                0x31, 0xf6, //                                    xor esi, esi
                { label: name },
                0x39, 0xee, { jump: 'jz', to: `${name} next` }, // cmp esi, ebp
                ...body,
                { label: `${name} next` },
                0xff, 0xc6, 0x83, 0xfe, THREADS, { jump: 'jb', to: name }, // inc esi; cmp esi, n
            ];
            const unlock = [0xc7, ...abs(at('lock')), ...u32(0)];
            const worker = assemble([
                // mov ebp, ecx; sub rsp, 0x28; or mov ebp, [esp + 4]; and mov edi, rounds
                ...long ? [0x89, 0xcd, 0x48, 0x83, 0xec, 0x28] : [0x8b, 0x6c, 0x24, 0x04],
                0xbf, ...u32(ROUNDS),
                { label: 'take' },
                ...LOCKS[lock](abs(at('lock'))), { jump: 'jz', to: 'mine' },
                0xf3, 0x90, { jump: 'jmp', to: 'take' },
                { label: 'mine' },
                ...W, 0x8b, ...abs(at('free'), 3), //             mov ebx, [free]
                ...W, 0x85, 0xdb, { jump: 'jz', to: 'collect' },
                ...W, 0x8b, 0x03, ...W, 0x89, ...abs(at('free')), // eax = [ebx]; [free] = eax
                ...unlock,
                0x89, 0xfe, 0xc1, 0xe6, 0x04, 0x09, 0xee, //      esi = edi << 4 | ebp
                ...wordsOf(0x89), //                              mov [ebx + k], esi
                // mov eax, edi; xor edx, edx; mov ecx, ways; div ecx
                0x89, 0xf8, 0x31, 0xd2, 0xb9, ...u32(ways.length), 0xf7, 0xf1,
                ...ways.flatMap((way, k)=>[
                    0x83, 0xfa, k, { jump: 'jnz', to: `way ${k + 1}` }, // cmp edx, k
                    ...way, { jump: 'jmp', to: 'look' },
                    { label: `way ${k + 1}` }]),
                { label: 'look' },
                ...wordsOf(0x39, { jump: 'jnz', to: 'shared' }), // cmp [ebx + k], esi
                0x31, 0xdb, 0x31, 0xc9, 0x31, 0xd2, //            xor ebx, ebx; ecx; edx
                0xff, 0xcf, { jump: 'jnz', to: 'take' }, //       dec edi
                0xf0, 0xff, ...abs(at('done')), //                lock inc dword [done]
                { label: 'idle' },
                ...callWith('Sleep', 10), { jump: 'jmp', to: 'idle' },

                { label: 'collect' },
                ...others('stop', [
                    ...onThread('SuspendThread'),
                    ...contextOf, 0xc7, 0x40, context.flagsAt, ...u32(context.flags),
                    ...onThread('GetThreadContext'),
                    0x85, 0xc0, { jump: 'jz', to: 'untold' },
                ]),
                0xba, ...u32(at('blocks')), 0x31, 0xc9, //        mov edx, blocks; xor ecx, ecx
                { label: 'sweep' },
                ...others('root', [
                    ...contextOf,
                    ...blind ? [] : [
                        0xbb, ...u32(context.count), //           mov ebx, its registers
                        { label: 'register' },
                        // cmp [eax + ebx * P + from - P], edx
                        ...W, 0x39, 0x94, long ? 0xd8 : 0x98, ...u32(context.from - P),
                        { jump: 'jz', to: 'kept' },
                        0xff, 0xcb, { jump: 'jnz', to: 'register' }], // dec ebx
                    ...W, 0x8b, 0x80, ...u32(context.stackAt), // mov eax, [its esp]
                    ...W, 0x39, 0x10, { jump: 'jz', to: 'kept' }, // cmp [eax], edx
                ]),
                ...W, 0x89, 0x0a, ...W, 0x89, 0xd1, //            mov [edx], ecx; mov ecx, edx
                { label: 'kept' },
                0x83, 0xc2, 4 * BLOCK_WORDS, //                   add edx, a block
                0x81, 0xfa, ...u32(at('blocks') + 4 * BLOCK_WORDS * BLOCKS),
                { jump: 'jb', to: 'sweep' },
                ...W, 0x89, ...abs(at('free'), 1), //             mov [free], ecx
                ...others('resume', onThread('ResumeThread')),
                0x31, 0xdb, ...unlock, { jump: 'jmp', to: 'take' },

                { label: 'shared' },
                0xc7, ...abs(at('bad')), ...u32(SHARED), { jump: 'jmp', to: 'idle' },
                { label: 'untold' },
                0xc7, ...abs(at('bad')), ...u32(UNTOLD), { jump: 'jmp', to: 'idle' },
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

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2, 4])
    {
        for (const lock of /** @type {(keyof typeof LOCKS)[]} */ (Object.keys(LOCKS)))
        {
            test('no block a thread holds is given out by a collector that stopped it:'
                + ` ${bits} bits, ${lock}, ${cores} executor(s)`, { timeout: 120_000 },
            async()=>{
                const { code, atOnce } = await ends(program(bits, lock), cores);
                assert.notEqual(code, UNTOLD, 'a stopped thread\'s registers were not told');
                assert.notEqual(code, SHARED, 'a block held was given to another');
                assert.equal(code, WELL);
                cores > 1 && assert.ok(atOnce >= 2, 'threads ran at once');
            });
        }
    }
    test(`a collector that looks at no register gives out a block held: ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            assert.equal((await ends(program(bits, 'xchg', true), 2)).code, SHARED);
        });
}
