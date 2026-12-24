/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of what translated code does to many bytes at once, on frames that are away:
 * not filled from their file yet, put out to the page file, or trimmed. The page flags
 * call such a frame's pages open, and its entry points at the null frame, so a run that
 * looks at the flags alone writes where nothing reads and reads zeroes. Each program runs
 * translated from its first instruction with its data away, and interpreted with its data
 * in memory: the registers and every byte of the data are the same.
 */

import { createMemory } from '@bottlify/cellar';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createCorkHost } from './cork-host.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount } from '../testing.fixture.js';

const SPACE_RAM = 64 << 20;
const FRAME = 0x10000;
const CODE = 0x20000;
/** A program's page, from `CODE` on, and the routine it calls, in it. */
const CODE_ROOM = 0x1000;
const ROUTINE_AT = 0x80;
const STACK_TOP = CODE + 16 * FRAME + 0x8000;
const REGISTERS = ['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi'];
/** The data's frames: the source's and the destination's, three each. */
const FROM = 0x1000000;
const TO = 0x2000000;
const SPAN = 3 * FRAME;
/** What `STOSD` writes: no byte repeated, and one repeated. */
const MIXED = 0x12345678;
const SAME = 0x5a5a5a5a;

/** @param {number} value */
const le = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** A `mov` of an immediate into a 32-bit register. @param {number} reg @param {number} value */
const mov = (reg, value)=>[0xb8 + reg, ...le(value)];
const [EAX, ECX, EDX, EBX, , , ESI, EDI] = [0, 1, 2, 3, 4, 5, 6, 7];
const HLT = 0xf4;

/**
 * The runtime functions called, as bytes both the entry that knows them and a call left to
 * run are of. cdecl's arguments lie on the stack, the 64-bit ones in rcx, rdx and r8.
 */
const ROUTINES = {
    32: {
        memcpy: [0x56, 0x57, 0x8b, 0x7c, 0x24, 0x0c, 0x8b, 0x74, 0x24, 0x10, 0x8b, 0x4c, 0x24,
            0x14, 0x89, 0xf8, 0xf3, 0xa4, 0x5f, 0x5e, 0xc3],
        memset: [0x57, 0x8b, 0x7c, 0x24, 0x08, 0x8b, 0x44, 0x24, 0x0c, 0x8b, 0x4c, 0x24, 0x10,
            0xf3, 0xaa, 0x8b, 0x44, 0x24, 0x08, 0x5f, 0xc3],
        strlen: [0x8b, 0x44, 0x24, 0x04, 0x89, 0xc1, 0x80, 0x38, 0x00, 0x74, 0x03, 0x40, 0xeb,
            0xf8, 0x29, 0xc8, 0xc3],
        memcmp: [0x56, 0x57, 0x8b, 0x74, 0x24, 0x0c, 0x8b, 0x7c, 0x24, 0x10, 0x8b, 0x4c, 0x24,
            0x14, 0x31, 0xc0, 0x85, 0xc9, 0x74, 0x09, 0xf3, 0xa6, 0x74, 0x05, 0x19, 0xc0, 0x83,
            0xc8, 0x01, 0x5f, 0x5e, 0xc3],
        strcmp: [0x8b, 0x4c, 0x24, 0x04, 0x8b, 0x54, 0x24, 0x08, 0x8a, 0x01, 0x3a, 0x02, 0x75,
            0x08, 0x84, 0xc0, 0x74, 0x0a, 0x41, 0x42, 0xeb, 0xf2, 0x19, 0xc0, 0x83, 0xc8, 0x01,
            0xc3, 0x31, 0xc0, 0xc3],
        memchr: [0x8b, 0x44, 0x24, 0x04, 0x8b, 0x54, 0x24, 0x08, 0x8b, 0x4c, 0x24, 0x0c, 0x85,
            0xc9, 0x74, 0x08, 0x38, 0x10, 0x74, 0x06, 0x40, 0x49, 0xeb, 0xf4, 0x31, 0xc0, 0xc3],
        strchr: [0x8b, 0x44, 0x24, 0x04, 0x8b, 0x54, 0x24, 0x08, 0x8a, 0x08, 0x38, 0xd1, 0x74,
            0x09, 0x84, 0xc9, 0x74, 0x03, 0x40, 0xeb, 0xf3, 0x31, 0xc0, 0xc3],
    },
    64: {
        // push rsi; push rdi; mov rax, rcx; mov rdi, rcx; mov rsi, rdx; mov rcx, r8;
        // rep movsb; pop rdi; pop rsi; ret
        memcpy: [0x56, 0x57, 0x48, 0x89, 0xc8, 0x48, 0x89, 0xcf, 0x48, 0x89, 0xd6, 0x4c, 0x89,
            0xc1, 0xf3, 0xa4, 0x5f, 0x5e, 0xc3],
        // push rdi; mov r9, rcx; mov rdi, rcx; mov eax, edx; mov rcx, r8; rep stosb;
        // mov rax, r9; pop rdi; ret
        memset: [0x57, 0x49, 0x89, 0xc9, 0x48, 0x89, 0xcf, 0x89, 0xd0, 0x4c, 0x89, 0xc1, 0xf3,
            0xaa, 0x4c, 0x89, 0xc8, 0x5f, 0xc3],
        // mov rax, rcx; L: cmp byte [rax], 0; je D; inc rax; jmp L; D: sub rax, rcx; ret
        strlen: [0x48, 0x89, 0xc8, 0x80, 0x38, 0x00, 0x74, 0x05, 0x48, 0xff, 0xc0, 0xeb, 0xf6,
            0x48, 0x29, 0xc8, 0xc3],
        // L: test r8, r8; jz S; mov al, [rcx]; cmp al, [rdx]; jne A; inc rcx; inc rdx;
        // dec r8; jmp L; A: sbb eax, eax; or eax, 1; ret; S: xor eax, eax; ret
        memcmp: [0x4d, 0x85, 0xc0, 0x74, 0x17, 0x8a, 0x01, 0x3a, 0x02, 0x75, 0x0b, 0x48, 0xff,
            0xc1, 0x48, 0xff, 0xc2, 0x49, 0xff, 0xc8, 0xeb, 0xea, 0x19, 0xc0, 0x83, 0xc8, 0x01,
            0xc3, 0x31, 0xc0, 0xc3],
        // L: mov al, [rcx]; cmp al, [rdx]; jne A; test al, al; jz S; inc rcx; inc rdx; jmp L;
        // A: sbb eax, eax; or eax, 1; ret; S: xor eax, eax; ret
        strcmp: [0x8a, 0x01, 0x3a, 0x02, 0x75, 0x0c, 0x84, 0xc0, 0x74, 0x0e, 0x48, 0xff, 0xc1,
            0x48, 0xff, 0xc2, 0xeb, 0xee, 0x19, 0xc0, 0x83, 0xc8, 0x01, 0xc3, 0x31, 0xc0, 0xc3],
        // L: test r8, r8; jz N; cmp [rcx], dl; je F; inc rcx; dec r8; jmp L;
        // N: xor eax, eax; ret; F: mov rax, rcx; ret
        memchr: [0x4d, 0x85, 0xc0, 0x74, 0x0c, 0x38, 0x11, 0x74, 0x0b, 0x48, 0xff, 0xc1, 0x49,
            0xff, 0xc8, 0xeb, 0xef, 0x31, 0xc0, 0xc3, 0x48, 0x89, 0xc8, 0xc3],
        // L: mov al, [rcx]; cmp al, dl; je F; test al, al; jz N; inc rcx; jmp L;
        // N: xor eax, eax; ret; F: mov rax, rcx; ret
        strchr: [0x8a, 0x01, 0x38, 0xd0, 0x74, 0x0c, 0x84, 0xc0, 0x74, 0x05, 0x48, 0xff, 0xc1,
            0xeb, 0xf1, 0x31, 0xc0, 0xc3, 0x48, 0x89, 0xc8, 0xc3],
    },
};

/**
 * @typedef {object} Case
 * @property {string} name
 * @property {number} at
 * @property {number[]} code  ends in `hlt`, the routine it calls after it
 * @property {boolean} calls
 */

/**
 * A call of `name` with three arguments, its scratch registers cleared after.
 *
 * @param {32 | 64} bits @param {string} name @param {number[]} args
 */
function callOf(bits, name, args){
    const code = bits === 64
        ? [...mov(ECX, args[0]), ...mov(EDX, args[1]), 0x41, ...mov(EAX, args[2])]
        : [args[2], args[1], args[0]].flatMap(arg=>[0x68, ...le(arg)]);
    code.push(0xe8, ...le(ROUTINE_AT - (code.length + 5)));
    if (bits === 32)
    {
        code.push(0x83, 0xc4, 12);
    }
    code.push(...mov(ECX, 0), ...mov(EDX, 0), HLT);
    const routine = /** @type {Record<string, number[]>} */ (ROUTINES[bits])[name];
    return [...code, ...new Array(ROUTINE_AT - code.length).fill(HLT), ...routine];
}

/**
 * The programs of a width. Each run lies in a frame's middle (`at` 0x100) or goes on into
 * the next frame.
 *
 * @param {32 | 64} bits
 * @returns {Case[]}
 */
function casesOf(bits){
    /** @type {Case[]} */
    const cases = [];
    /** @param {string} name @param {number[]} code @param {boolean} [calls] */
    const add = (name, code, calls = false)=>cases.push({ name,
        at: CODE + cases.length * CODE_ROOM, code: [...code, HLT], calls });
    const strings = [['movsb', [0xa4]], ['movsw', [0x66, 0xa5]], ['movsd', [0xa5]],
        ['stosb', [0xaa]], ['stosw', [0x66, 0xab]], ['stosd', [0xab]],
        ...bits === 64 ? [['movsq', [0x48, 0xa5]], ['stosq', [0x48, 0xab]]] : []];
    for (const at of [0x100, 0xff00])
    {
        const from = FROM + at, to = TO + at;
        const pointers = [...mov(ESI, from), ...mov(EDI, to)];
        for (const [name, op] of /** @type {[string, number[]][]} */ (strings))
        {
            for (const value of name.startsWith('stos') ? [MIXED, SAME] : [MIXED])
            {
                // A count of the block's own, a structure's, and one it does not see.
                for (const count of [6, 11, 300])
                {
                    add(`rep ${name} ${count} of ${value.toString(16)} at ${at.toString(16)}`,
                        [...pointers, ...mov(EAX, value), ...mov(ECX, count), 0xf3, ...op]);
                }
                add(`rep ${name} down at ${at.toString(16)}`, [0xfd, ...pointers,
                    ...mov(EAX, value), ...mov(ECX, 30), 0xf3, ...op, 0xfc]);
            }
        }
        // repe cmpsb and cmpsd of the same bytes, repne scasb for the string's end.
        add(`repe cmpsb at ${at.toString(16)}`, [...mov(ESI, from), ...mov(EDI, from + SPAN),
            ...mov(ECX, 900), 0xf3, 0xa6]);
        add(`repe cmpsd at ${at.toString(16)}`, [...mov(ESI, from), ...mov(EDI, from + SPAN),
            ...mov(ECX, 200), 0xf3, 0xa7]);
        add(`repne scasb at ${at.toString(16)}`, [...mov(EDI, from), ...mov(EAX, 0),
            ...mov(ECX, 2000), 0xf2, 0xae]);
        for (const size of [16, 700])
        {
            for (const [name, args] of /** @type {[string, number[]][]} */ ([
                ['memcpy', [to, from, size]], ['memset', [to, 0x41, size]],
                ['strlen', [from, 0, 0]], ['memcmp', [from, from + SPAN, size]],
                ['strcmp', [from, from + SPAN, 0]], ['memchr', [from, 0, 3000]],
                ['strchr', [from, 0xee, 0]]]))
            {
                add(`${name}(${args.map(arg=>arg.toString(16)).join(', ')})`,
                    callOf(bits, name, args), true);
            }
        }
        // L: movsb; cmp edi, ebx; jne L - a copy loop run whole.
        if (bits === 32)
        {
            add(`a movsb loop at ${at.toString(16)}`, [...pointers, ...mov(EBX, to + 0x303),
                0xa4, 0x39, 0xdf, 0x75, 0xfb]);
        }
        else
        {
            // xor eax, eax; L: movzx ecx, byte [rsi+rax]; mov [rdi+rax], cl; inc by add rax, 1;
            // cmp rax, rbx; jne L - a byte copy by an index.
            add(`an indexed byte loop at ${at.toString(16)}`, [...pointers, ...mov(EBX, 0x303),
                0x31, 0xc0, 0x0f, 0xb6, 0x0c, 0x06, 0x88, 0x0c, 0x07, 0x48, 0x83, 0xc0, 0x01,
                0x48, 0x39, 0xd8, 0x75, 0xf0]);
        }
        // L: mov eax, [esi]; add eax, edx; mov [edi], eax; add esi, 4; add edi, 4; dec ecx;
        // jnz L - a loop whose streams are tested ahead of its turns.
        const wide = bits === 64 ? [0x48] : [];
        const turn = [0x8b, 0x06, 0x01, 0xd0, 0x89, 0x07, ...wide, 0x83, 0xc6, 0x04, ...wide,
            0x83, 0xc7, 0x04, 0xff, 0xc9];
        add(`a loop of dwords at ${at.toString(16)}`, [...pointers, ...mov(EDX, 0x01010101),
            ...mov(ECX, 200), ...turn, 0x75, 256 - turn.length - 2]);
        // movdqu xmm0, [esi]; movdqu [edi], xmm0; fild qword [esi]; fistp qword [edi+32];
        // fld tbyte [esi+64]; fstp tbyte [edi+64]
        add(`vectors and the x87 at ${at.toString(16)}`, [...pointers,
            0xf3, 0x0f, 0x6f, 0x06, 0xf3, 0x0f, 0x7f, 0x07, 0xdf, 0x2e, 0xdf, 0x7f, 0x20,
            0xdb, 0x6e, 0x40, 0xdb, 0x7f, 0x40]);
    }
    return cases;
}

/**
 * The data's byte at `offset` of the source's three frames and the three after them, their
 * copy but for two bytes: a string ends in each frame's middle, and the copy differs before.
 *
 * @param {number} offset
 */
function byteAt(offset){
    const at = offset % SPAN, inFrame = at % FRAME;
    const differs = offset >= SPAN && (inFrame === 0x180 || inFrame === 0x20) ? 1 : 0;
    return inFrame === 0x8d0 || inFrame === 0x5d0 ? 0 : (at * 7 + (at >> 8)) % 237 + 1 + differs;
}

/** A page file kept in memory, by name. */
function pageFileOf(){
    /** @type {Map<string, Uint8Array>} */
    const out = new Map();
    return {
        out,
        evict: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            out.set(name, view.slice());
            return true;
        },
        restore: (/** @type {string} */ name, /** @type {Uint8Array} */ view)=>{
            const kept = out.get(name);
            kept && view.set(kept);
            return kept !== undefined;
        },
        drop: (/** @type {string} */ name)=>out.delete(name),
    };
}

/** The file the data's frames come from, every one the program's to write. */
const source = {
    writable: ()=>true,
    fill: (/** @type {number} */ frame, /** @type {Uint8Array} */ bytes)=>{
        const at = frame * FRAME;
        if (at >= TO)
        {
            bytes.fill(0x99);
        }
        else
        {
            bytes.forEach((_, i)=>{
                bytes[i] = byteAt(at - FROM + i);
            });
        }
        return true;
    },
    wait: ()=>true,
};

/**
 * The RAM all taken but for what a frame more needs, so the space's frames may go from then
 * on (Cellar's `windowStateAt`): until then none of a run's does.
 *
 * @param {any} h @param {import('@bottlify/cellar').MemoryHandle} memory
 */
function runShort(h, memory){
    /** @type {number[]} */
    const taken = [];
    for (let one = memory.pages.take(); one !== null; one = memory.pages.take())
    {
        taken.push(one.page);
    }
    h.back(FROM, FROM + FRAME);
    taken.forEach(page=>memory.pages.give(page));
    h.unback(FROM, FROM + FRAME);
    const state = new Int32Array(memory.memory.buffer, h.frames().windowStateAt, 1);
    assert.equal(Atomics.load(state, 0), 1, 'a frame of the run may be away');
}

/** @typedef {'in its file' | 'paged out' | 'trimmed' | null} Away  null: in memory */

/**
 * A process with the programs of `cases` in it, and what runs one from its start to its halt.
 *
 * @param {32 | 64} bits @param {{ at: number, code: number[] }[]} cases
 * @param {boolean} translated @param {boolean} oneRun
 */
async function hostOf(bits, cases, translated, oneRun){
    const pageFile = pageFileOf();
    const memory = await createMemory({ memory: { hot: SPACE_RAM, limit: 2 * SPACE_RAM,
        ...oneRun ? { window: 2 ** 31 } : {} } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, pageFile, bits,
        run: memory,
        memorySize: SPACE_RAM, space: bits === 64 ? 2 ** 34 : 2 ** 31, trapPort: 0x1234,
        entryVector: 0x7000, initialStack: STACK_TOP,
        // As the kernel names a thread's: stores through esp go untested on it.
        stack: [CODE + 15 * FRAME, STACK_TOP + 0x8000],
        // By instructions, as a second of the machine's has a run with every page back read
        // untested again, in the middle of a program here.
        cork: { clock: 'virtual', sliceMs: Infinity, flatSpace: oneRun,
            hashSlots: 1 << 16, wasmInterpreter: false,
            hotThreshold: translated ? 1 : 1e9,
            helpersAlso: Object.entries(ROUTINES[bits]).map(([name, code])=>
                ({ name, does: name, code, bits })) } });
    assert.ok(h.back(CODE, STACK_TOP + FRAME));
    // Written before any runs: a page of code written again and again is formed otherwise.
    cases.forEach(({ at, code })=>h.writePhysical(at, Uint8Array.from(code)));
    const frames = h.frames();
    if (oneRun)
    {
        runShort(h, memory);
        // What went for it, the code and the stack, back again.
        h.readPhysical(CODE, STACK_TOP + FRAME - CODE);
    }
    /** @param {string} name @param {number} at */
    const run = (name, at)=>{
        REGISTERS.forEach((reg, k)=>h.writeReg32(reg, reg === 'esp' ? STACK_TOP : k));
        h.writeReg32('eip', at);
        for (let turns = 0, done = false; !done && turns < 2000; turns++)
        {
            h.runSlice(100_000);
            assert.equal(h.fault(), null, `${name}: a fault reached the program`);
            done = h.halted();
        }
        assert.ok(h.halted(), `${name}: ran to its end`);
    };
    return { h, frames, pageFile, run };
}

/**
 * A process of `bits` that runs a program at a time (`run`), its data as `away` says as it
 * starts and the code translated before its first instruction; with null, interpreted.
 *
 * @param {32 | 64} bits @param {Case[]} cases @param {Away} away
 * @param {boolean} [oneRun]  its memory in one run (`flatSpace`), the RAM once short, from
 *     when a frame of it may be away
 */
async function processOf(bits, cases, away, oneRun = false){
    const { h, frames, pageFile, run } = await hostOf(bits, cases, away !== null, oneRun);
    return async(/** @type {Case} */ { name, at, calls })=>{
        for (const [base, span] of [[FROM, 2 * SPAN], [TO, SPAN]])
        {
            h.unback(base, base + span);
            if (oneRun)
            {
                // No file is mapped into a run: its bytes are written as it is loaded.
                assert.ok(h.back(base, base + span));
                for (let part = base; part < base + span; part += FRAME)
                {
                    const bytes = new Uint8Array(FRAME);
                    source.fill(part / FRAME, bytes);
                    h.writePhysical(part, bytes);
                }
                continue;
            }
            assert.ok(h.source(base, base + span, source));
            // A byte written as it was: the frame the program's own, in memory.
            const touch = away === 'in its file' ? 0 : span;
            for (let touched = 0; touched < touch; touched += FRAME)
            {
                h.writePhysical(base + touched, h.readPhysical(base + touched, 1));
            }
        }
        if (away === 'paged out')
        {
            pageFile.out.clear();
            frames.evictNow(FROM, 2 * SPAN);
            frames.evictNow(TO, SPAN);
            frames.settle();
            assert.equal(pageFile.out.size, 9, 'every frame of the data put out');
        }
        else if (away === 'trimmed')
        {
            assert.ok(frames.trim(SPACE_RAM / FRAME) >= 9, 'every frame of the data trimmed');
        }
        if (away !== null)
        {
            h.cork().noteHot(at);
            await h.cork().translatePending();
            assert.ok(h.cork().entryOf(at) >= 0, `${name}: translated before it runs`);
        }
        run(name, at);
        const left = {
            registers: REGISTERS.map(reg=>h.readReg32(reg) >>> 0),
            data: Buffer.concat([h.readPhysical(FROM, 2 * SPAN), h.readPhysical(TO, SPAN)]),
        };
        if (calls && away !== null)
        {
            // Its data in memory now, the call is the operation, not the routine's loop.
            const before = h.instructionCount();
            run(name, at);
            assert.ok(h.instructionCount() - before < 250, `${name}: done as what it does`);
        }
        return left;
    };
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [away, oneRun] of /** @type {['in its file' | 'paged out' | 'trimmed', boolean][]} */ ([
        ['in its file', false], ['paged out', false], ['trimmed', false],
        // Nothing of a run is filled late, nor trimmed for being idle.
        ...bits === 32 ? [['paged out', true]] : []]))
    {
        test(`${bits}-bit code run on data ${away} leaves what it leaves on data in memory`
            + `${oneRun ? ', in one run' : ''}`,
        async()=>{
            const cases = casesOf(bits);
            const inMemory = await processOf(bits, cases, null);
            const elsewhere = await processOf(bits, cases, away, oneRun);
            /** @type {string[]} */
            const wrong = [];
            for (const one of cases)
            {
                const expected = await inMemory(one);
                const found = await elsewhere(one);
                const at = found.data.findIndex((byte, i)=>byte !== expected.data[i]);
                if (at >= 0 || String(found.registers) !== String(expected.registers))
                {
                    wrong.push(`${one.name}: ${at < 0 ? `registers ${found.registers}, not ${
                        expected.registers}` : `byte ${at.toString(16)}`}`);
                }
            }
            assert.deepEqual(wrong, []);
        });
    }
}

for (const [bits, oneRun] of /** @type {[32 | 64, boolean][]} */ ([[32, false], [32, true],
    [64, false]]))
{
    test(`a ${bits}-bit program's stack in memory of its own is paged out between two pushes and`
        + ` comes back${oneRun ? ', in one run' : ''}`, async()=>{
        const top = FROM + 0x8000;
        const long = bits === 64;
        // mov ecx, k; push rcx for k from 1 to 8 - and the sum of what is popped again. No
        // loop, whose window is tested ahead of its turns.
        const turns = [1, 2, 3, 4, 5, 6, 7, 8];
        const push = [...turns.flatMap(k=>[...mov(ECX, k), 0x51]), HLT];
        const pop = [0x31, 0xc0, ...turns.flatMap(()=>[0x5a, 0x01, 0xd0]), HLT];
        const cases = [push, pop].map((code, k)=>({ at: CODE + k * CODE_ROOM, code }));
        const { h, frames, pageFile } = await hostOf(bits, cases, true, oneRun);
        assert.ok(h.back(FROM, FROM + FRAME));
        h.writePhysical(FROM, new Uint8Array(FRAME));
        /** @param {number} at */
        const resume = async at=>{
            pageFile.out.clear();
            frames.evictNow(FROM, FRAME);
            frames.settle();
            assert.equal(pageFile.out.size, 1, 'the stack put out');
            h.cork().noteHot(at);
            await h.cork().translatePending();
            assert.ok(h.cork().entryOf(at) >= 0, 'translated before it runs');
            h.writeReg32('eip', at);
            for (let slice = 0, done = false; !done && slice < 2000; slice++)
            {
                h.runSlice(100_000);
                assert.equal(h.fault(), null);
                done = h.halted();
            }
        };
        h.writeReg32('esp', top);
        await resume(cases[0].at);
        assert.equal(h.readReg32('esp'), top - 8 * (long ? 8 : 4));
        await resume(cases[1].at);
        assert.equal(h.readReg32('eax'), 36, 'what was pushed');
        assert.equal(h.readReg32('esp'), top);
        // Pushed again where nothing was read first.
        h.writePhysical(FROM, new Uint8Array(FRAME));
        await resume(cases[0].at);
        assert.equal(h.readPhysical(top - (long ? 8 : 4), 1)[0], 1);
    });
}
