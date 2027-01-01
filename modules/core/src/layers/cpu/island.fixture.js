/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program whose code runs a place here and a place there: so many functions, each of its own and
 * each called once a frame, by a loop over a table, and a short loop for the rest of the frame.
 * A large game's frame over an open level is made so. What of it is translated says whether code
 * that runs every frame, and never often, is known for hot; and the same places called each so
 * many times on end and never again, as a level loads, whether code that is over is not.
 */

import { createCorkHost } from './internal/cork-host.js';
import { createBell, createRemoteExecutor } from './internal/executor.js';
import { testAccount, testAccountCalls, testPageFile, testRun } from './testing.fixture.js';

/** An executor's own stack, driver and numbers, one after another's. */
const STACK = 0x80000, DRIVER = 0x90000, DATA = 0xa0000, OWN = 0x4000;
/** The load's driver. */
const LOAD = 0xb0000;
/** Instructions a slice has: some milliseconds of a processor. */
const SLICE = 1 << 20;
const TABLE = 0x200000, PLACES = 0x1000000;
/** Bytes of a piece of a place, and the instructions it runs, or one less. */
const PIECE = 29, PIECE_RUNS = 8;
const RET = 0xc3;
/** Instructions a turn of the loop over the places has, and one of the rest's. */
const CALL_RUNS = 4, REST_RUNS = 4;

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];

/**
 * mov eax, [ebp + k]; add eax, n; xor ebx, eax; test bl, 8; jz L; inc edx; L: ror ebx, 5;
 * mov [ebp + k], ebx
 *
 * @param {number} i
 */
const pieceOf = i=>[0x8b, 0x85, ...le(i * 4 & 0x3ffc), 0x05, ...le(Math.imul(i, 7919) + 3),
    0x31, 0xc3, 0xf6, 0xc3, 8, 0x74, 2, 0xff, 0xc2, 0xc1, 0xcb, 5,
    0x89, 0x9d, ...le(i * 4 & 0x3ffc)];

/** What a piece of code of many kinds is made of, `k` its number's place and `n` a number. Each
 * leaves ebp, esp and the driver's registers as they were.
 * @type {((k: number[], n: number) => number[])[]} */
const KINDS = [
    k=>[0x8b, 0x85, ...k], k=>[0x89, 0x9d, ...k], // mov eax, [ebp + k]; mov [ebp + k], ebx
    k=>[0x3b, 0x85, ...k], k=>[0x0b, 0x85, ...k], // cmp eax, [ebp + k]; or eax, [ebp + k]
    k=>[0x66, 0x89, 0x95, ...k], (_, n)=>[0x05, ...le(n)], // mov [ebp + k], dx; add eax, n
    ()=>[0x31, 0xc3], ()=>[0xc1, 0xcb, 5], ()=>[0xff, 0xc2], // xor ebx, eax; ror ebx, 5; inc edx
    ()=>[0x8d, 0x44, 0x10, 4], ()=>[0x0f, 0xb6, 0xc0], // lea eax, [eax + edx + 4]; movzx eax, al
    ()=>[0x0f, 0xaf, 0xd8], ()=>[0x85, 0xc0, 0x74, 2, 0xff, 0xc2], // imul ebx, eax; the next if eax
    ()=>[0xf7, 0xd8], ()=>[0x01, 0xd3], ()=>[0x83, 0xe0, 0x7f], // neg eax; add ebx, edx; and eax, n
    ()=>[0x50, 0x58], ()=>[0x0f, 0x94, 0xc0], // push eax, pop eax; sete al
];

/** Some eight instructions of `KINDS`, which and in what order the piece's own. A processor learns
 * the way of an interpreter through pieces that are all alike, and none of a program's are.
 * @param {number} i */
function variedOf(i){
    let seed = i + 1;
    const next = ()=>{
        seed = Math.imul(seed ^ seed >>> 15, 0x2c1b3c6d) + 0x6d2b79f5 | 0;
        return (seed ^ seed >>> 13) >>> 0;
    };
    /** @type {number[]} */
    const code = [];
    for (let many = 0; many < 8; many++)
    {
        const kind = KINDS[next() % KINDS.length];
        const one = kind(le(i * 4 & 0x3ffc), next());
        code.push(...code.length + one.length > PIECE ? [] : one);
    }
    return [...code, ...new Array(PIECE - code.length).fill(0x90)];
}

/**
 * A frame over each part in turn, and again from the first: esi and edi, the part of the table;
 * L: call [esi]; add esi, 4; cmp esi, edi; jne L; mov ecx, rest; M: add eax, ecx; rol eax, 3;
 * dec ecx; jnz M; hlt.
 *
 * @param {32 | 64} bits @param {number[][]} parts @param {number} rest  turns
 */
function driverOf(bits, parts, rest){
    const wide = bits === 64 ? [0x48] : [];
    const entry = bits / 8;
    const code = parts.flatMap(([from, to])=>{
        const loop = [0xff, 0x16, ...wide, 0x83, 0xc6, entry, ...wide, 0x39, 0xfe];
        return [0xbe, ...le(TABLE + from * entry), 0xbf, ...le(TABLE + to * entry),
            ...loop, 0x75, -loop.length - 2 & 0xff,
            0xb9, ...le(rest), 0x01, 0xc8, 0xc1, 0xc0, 3, 0xff, 0xc9, 0x75, 0xf7, 0xf4];
    });
    return [...code, 0xe9, ...le(-code.length - 5)];
}

/**
 * Each place of the table so many times on end: esi and edi, the table; P: mov ecx, times;
 * L: call [esi]; dec ecx; jnz L; add esi, 4; cmp esi, edi; jne P; hlt.
 *
 * @param {32 | 64} bits @param {number} places @param {number} times
 */
function loadOf(bits, places, times){
    const wide = bits === 64 ? [0x48] : [];
    const entry = bits / 8;
    const turn = [0xb9, ...le(times), 0xff, 0x16, 0xff, 0xc9, 0x75, 0xfa,
        ...wide, 0x83, 0xc6, entry, ...wide, 0x39, 0xfe];
    return [0xbe, ...le(TABLE), 0xbf, ...le(TABLE + places * entry), ...turn,
        0x75, -turn.length - 2 & 0xff, 0xf4];
}

/**
 * @typedef {Object} IslandOptions
 * @property {string} engineUrl  the translator's module
 * @property {number} places
 * @property {number} frame  the instructions an executor runs a frame, all told
 * @property {number} [pieces]  a place's length, each piece some eight instructions; 1
 * @property {boolean} [varied]  its pieces each of other instructions, as a program's are
 * @property {32 | 64} [bits]
 * @property {1 | 2} [executors]  each with its part of the places
 * @property {boolean} [changing]  the two change parts every frame, as threads do that go where
 *     there is room
 * @property {Record<string, any>} [cork]
 */

/** @param {IslandOptions} of */
export async function createIsland(of){
    const { engineUrl, places, frame, pieces = 1, bits = 32, executors = 1, changing = false } = of;
    const place = pieces * PIECE + 16 & ~15;
    const engine = await import(engineUrl);
    /** @type {any} */
    const cork = { clock: 'virtual', worker: false, bundleId: 'test', sliceMs: Infinity,
        ...of.cork };
    const config = { memoryBudget: testAccount(), run: testRun, bits, executors,
        memorySize: PLACES + places * place + 0x10000 & ~0xffff, trapPort: 0xb077,
        entryVector: 0x7000, initialStack: STACK, closedBelow: 0x10000 };
    const host = createCorkHost({ ...config, engine, pageFile: testPageFile(), cork });
    host.onTrap(()=>{});
    const table = new Uint32Array(places * bits / 32);
    const code = new Uint8Array(places * place).fill(RET);
    for (let i = 0; i < places; i++)
    {
        table[i * bits / 32] = PLACES + i * place;
        for (let k = 0; k < pieces; k++)
        {
            const piece = i * pieces + k;
            code.set(of.varied ? variedOf(piece) : pieceOf(piece), i * place + k * PIECE);
        }
    }
    host.writePhysical(TABLE, new Uint8Array(table.buffer));
    host.writePhysical(PLACES, code);
    const each = Math.floor(places / executors);
    const parts = Array.from({ length: executors }, (_, k)=>[k * each, (k + 1) * each]);
    const own = each * (pieces * PIECE_RUNS + 1 + CALL_RUNS);
    const rest = Math.max(1, Math.round((frame - own) / REST_RUNS));
    /** @param {number} k  begins executor `k` at its driver */
    const begin = k=>{
        host.writeReg32('ebp', DATA + k * OWN);
        host.writeReg32('esp', STACK + k * OWN);
        host.writeReg32('eip', DRIVER + k * OWN);
    };
    parts.forEach((part, k)=>host.writePhysical(DRIVER + k * OWN, Uint8Array.from(driverOf(bits,
        changing ? [part, parts[executors - 1 - k]] : [part], rest))));
    begin(0);
    const remote = executors === 1 ? null : await createRemoteExecutor({ run: testRun, host,
        index: 1, storeFailed: (/** @type {string} */ detail)=>{
            throw new Error(detail);
        }, account: testAccountCalls, engineUrl, config: { ...config, cork },
        store: null, bell: createBell(testRun) });
    remote?.onBlock(()=>begin(1));
    const turn = ()=>new Promise(resolve=>setTimeout(resolve, 0));
    /** The frames of the other executor: started, and waited for. */
    const other = async()=>{
        for (let over = remote === null; !over;)
        {
            remote?.start(SLICE);
            let ended = null;
            while (ended === null)
            {
                await turn();
                ended = remote?.step() ?? null;
            }
            over = ended.halted;
        }
    };
    const figures = async()=>[host.corkFigures(), ...remote ? [await remote.diagnostics()] : []]
        .map(one=>({ interpreted: one.interpreted, read: one.instructionsRead,
            regions: one.regions, bytes: one.moduleBytes }));
    return {
        host,
        figures,
        /** Calls each place `times` on end, on the first executor, which ends there.
         * @param {number} times */
        async load(times){
            host.writePhysical(LOAD, Uint8Array.from(loadOf(bits, places, times)));
            host.writeReg32('eip', LOAD);
            for (let over = false; !over; over = host.halted())
            {
                host.runSlice(SLICE);
                await host.cork().translatePending();
            }
        },
        /** Runs `frames` of them: what an executor ran a frame, and by executor what of it was
         * interpreted and read anew; and how long the first took a frame, translation apart. */
        async run(/** @type {number} */ frames){
            const before = await figures();
            let ms = 0;
            let ran = 0;
            for (let i = 0; i < frames; i++)
            {
                const beside = other();
                const at = performance.now();
                for (let over = false; !over; over = host.halted())
                {
                    ran += host.runSlice(SLICE);
                }
                ms += performance.now() - at;
                await beside;
                await host.cork().translatePending();
                await turn();
            }
            const after = await figures();
            return { ran: ran / frames, ms: ms / frames, by: after.map((one, k)=>({
                interpreted: (one.interpreted - before[k].interpreted) / frames,
                read: (one.read - before[k].read) / frames })) };
        },
        async close(){
            await remote?.close();
            await host.cork().flush?.();
            host.dispose?.();
        },
    };
}
