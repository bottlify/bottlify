/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of the two ways translated code finds memory in one process: a region over the
 * space's one run (`inRun`), and one that kept missing it and reads the frame table, calling
 * each other. Seeded programs at both widths, whose pointers lie in the run and out of it and
 * whose host lays frames elsewhere, gives them again and puts them out between two pushes, run
 * so, with every region at the table, and interpreted: registers, memory and faults the same.
 *
 * Another half of the seeds has every frame at its home to the end, where a read tests no
 * page's flags and an address is all that says the run does not have it. At 64 bits their far
 * pointers lie 4 GiB past the near ones, so either half of one finds memory. Their stacks lie
 * in the run, past the memory it is made of, or 4 GiB on: from the start, by turns, or from the
 * loop's middle on, when it has long been translated.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index.js';
import { FrameFallback } from '../../../../../cork/src/emit/module-options.js';
import { le, random } from '../../../../../cork/src/testing/frame-programs.js';
import { testAccount, testPageFile } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const FRAME = 0x10000;
const PORT = 0x1234;
const CODE = 0x20000;
/** Called from the loop, with accesses of its own off the turn's pointers. */
const ROUTINE = CODE + 0x800;
/** The program's stack, memory of its own as a fiber's is: a thread's is pinned at its home
 * (decisions.md B13). A push from `START` goes into the frame below. */
const STACK = [0x100000, 0x120000];
const THREAD_STACK = [0x700000, 0x720000];
const START = 0x110010;
const NEAR = 0x200000;
const NEAR_FRAMES = 4;
/** Lies where `NEAR`'s first frame does: a page at two addresses. */
const TWIN = 0x500000;
/** Past the run at 64 bits. */
const FAR = 0x140050000;
/** What an address with its high half lost comes from. */
const ABOVE = 2 ** 32;
/** How far past `STACK` a program's stack lies: in the run, or in memory it reserved itself. */
const RAISED = { 32: [0, 0x60000000], 64: [0, 0x60000000, 0x90000000, ABOVE] };
const TABLE = 0x600000;
/** Where a program that has two stacks keeps the other's pointer. */
const OTHER = TABLE + 0xf000;
const TURNS = 600;
/** The turn's second pointers lie this far past the first. */
const SECOND = 0x4000;
/** A trap each so many turns. */
const EVERY = 32;
const REGISTERS = /** @type {const} */ (['eax', 'ecx', 'edx', 'ebx', 'esp', 'ebp', 'esi', 'edi']);

/**
 * The program and what its host does at each trap.
 *
 * @param {number} seed @param {32 | 64} bits @param {boolean} home  every frame stays there
 */
function programOf(seed, bits, home){
    const pick = random(seed);
    const far = home && bits === 64;
    const wide = bits === 64 ? [0x48] : [];
    /** @param {number} rm  6 esi, 7 edi @param {number} reg */
    const at = (rm, reg)=>[0x80 | reg << 3 | rm, ...le(pick(0x80) - 0x40 | 0)];
    /** An operand at an address of the code's own: some off the run, in memory laid elsewhere
     * or past what the run is made of (`raised`). @param {number} reg */
    const fixed = reg=>[...bits === 64 ? [4 | reg << 3, 0x25] : [5 | reg << 3],
        ...le((pick(4) !== 0 ? NEAR : !home ? TWIN
            : raised > 0 && raised < 2 ** 31 ? STACK[0] + raised : NEAR) + 0x100 + pick(0x80))];
    const forms = [
        ()=>[0x8b, ...at(6, 0)], //                      mov eax, [esi+d]
        ()=>[0x33, ...at(7, 3)], //                      xor ebx, [edi+d]
        ()=>[0x89, ...at(6, 3)], //                      mov [esi+d], ebx
        ()=>[0x01, ...at(7, 0)], //                      add [edi+d], eax
        ()=>[0x0f, 0xb7, ...at(7, 0)], //                movzx eax, word [edi+d]
        ()=>[0x88, ...at(7, 3)], //                      mov [edi+d], bl
        ()=>[0x66, 0x89, ...at(6, 0)], //                mov [esi+d], ax
        ()=>[0xf3, 0x0f, 0x6f, ...at(6, 1), 0xf3, 0x0f, 0x7f, ...at(7, 1)], // movdqu, twice
        ()=>[0x50, 0x53, 0x58, 0x5b], //                 push eax; push ebx; pop eax; pop ebx
        ()=>[0xc1, 0xc3, 1 + pick(30)], //               rol ebx, n
        // mov eax, [fixed]; xor ebx, [fixed]; add eax, [fixed]
        ()=>[0x8b, ...fixed(0), 0x33, ...fixed(3), 0x03, ...fixed(0)],
        ...far ? [
            ()=>[0x4a, 0x8b, 0x84, 0xc6, ...at(6, 0).slice(1)], // mov rax, [rsi+r8*8+d]
            ()=>[0x42, 0x89, 0x9c, 0xc6, ...at(6, 0).slice(1)], // mov [rsi+r8*8+d], ebx
            // mov al / eax, [offset]; mov [offset], al / eax: the offset a quadword
            ()=>[0xa0 + pick(4), ...le(NEAR + 0x100 + pick(0x80)), ...le(1)],
            // push [rsp]; add dword [rsp], 3; pop rax
            ()=>[0xff, 0x34, 0x24, 0x83, 0x04, 0x24, 3, 0x58],
        ] : [],
    ];
    const some = (/** @type {number} */ n)=>Array.from({ length: n },
        ()=>forms[pick(forms.length)]()).flat();
    // mov esi, [ebp+ecx*8]; mov edi, [ebp+ecx*8+SECOND]
    const load = [...wide, 0x8b, 0x74, 0xcd, 0x00, ...wide, 0x8b, 0xbc, 0xcd, ...le(SECOND),
        // mov r8, [rbp+rcx*8+2*SECOND]
        ...far ? [0x4c, 0x8b, 0x84, 0xcd, ...le(2 * SECOND)] : []];
    // Apart from which pointers it has (`kinds`): a loop with far ones reads the table early on.
    const raised = home ? RAISED[bits][(seed >> 2) % RAISED[bits].length] : 0;
    const when = raised === 0 ? 'start'
        : /** @type {const} */ (['start', 'turns', 'late'])[seed % 3];
    const body = [...{ start: [],
        // xchg [OTHER], esp: on the run's stack one turn, on the raised one the next.
        turns: bits === 64 ? [0x48, 0x87, 0x24, 0x25, ...le(OTHER)] : [0x87, 0x25, ...le(OTHER)],
        // mov esp, [ebp+ecx*8+3*SECOND], with no branch about it
        late: [...wide, 0x8b, 0xa4, 0xcd, ...le(3 * SECOND)] }[when],
    ...load, ...some(3 + pick(4))];
    body.push(0xe8, ...le(ROUTINE - (CODE + body.length + 5)), ...some(2 + pick(3)));
    // test cl, EVERY - 1; jnz past; push eax; push ebx; out dx, al; pop eax; pop ebx
    body.push(0xf6, 0xc1, EVERY - 1, 0x75, 0x05, 0x50, 0x53, 0xee, 0x58, 0x5b);
    // dec ecx; jnz loop; hlt
    body.push(0xff, 0xc9, 0x0f, 0x85);
    body.push(...le(-(body.length + 4)), 0xf4);
    // On the stack alone in half the programs: it stays over the run where the loop does not.
    const routine = [...seed % 2 === 0 ? [0x50, 0x53, 0x58, 0x5b, 0xc1, 0xc3, 1 + pick(30)]
        : some(2 + pick(4)), 0xc3];
    // Which pointers a program has, so some regions never leave the run and some always do.
    const kinds = [[0], [0, 0, 0, 1], [1], [0, 1]][seed % 4];
    const pointer = ()=>{
        const near = NEAR + pick(NEAR_FRAMES * 4) * (FRAME / 4) + 0x100 + pick(0x40);
        const away = home ? near + (far ? ABOVE : 0)
            : bits === 64 && pick(2) === 0 ? FAR + pick(8) * (FRAME / 4) + 0x100
                : TWIN + pick(4) * (FRAME / 4) + 0x100 + pick(0x40);
        // About the end of a frame too, short of the last.
        return kinds[pick(kinds.length)] === 1 ? away
            : pick(4) === 0 ? NEAR + (1 + pick(NEAR_FRAMES - 1)) * FRAME - pick(0x20) : near;
    };
    const table = Array.from({ length: 2 }, ()=>Array.from({ length: TURNS + 1 }, pointer));
    if (far)
    {
        // An index that takes a near pointer 4 GiB on, but in a program with none far.
        table.push(table[0].map(base=>(base < ABOVE && kinds.length > 1 && pick(3) === 0
            ? ABOVE / 8 : 0)));
    }
    if (when === 'late')
    {
        // Counted down: ecx is TURNS at the first.
        table[3] = Array.from({ length: TURNS + 1 }, (_, left)=>
            (left < TURNS / 2 ? START + raised : START));
    }
    /** @type {((h: any) => void)[]} */
    const deeds = [
        ()=>{},
        h=>{
            const frame = NEAR + (1 + pick(NEAR_FRAMES - 1)) * FRAME;
            h.unback(frame, frame + FRAME);
            assert.ok(h.back(frame, frame + FRAME));
        },
        h=>{
            const frame = NEAR + pick(NEAR_FRAMES) * FRAME;
            h.frames().evictNow(frame, FRAME);
        },
        // The frame the two pushes went into, laid where another lies.
        h=>{
            const own = h.shareFrames(TWIN + 2 * FRAME, FRAME);
            assert.ok(own !== null && h.shareFrames(STACK[0], FRAME, own) !== null);
        },
        // Closed for good: the program may end in its fault.
        h=>h.pageAccess(NEAR + 3 * FRAME + 0x4000, 0x1000, false),
    ];
    const plan = Array.from({ length: TURNS / EVERY + 1 },
        (_, k)=>(home ? 0 : k === 3 + seed % 5 ? 3 : k === 15 && seed % 3 === 0 ? 4 : pick(3)));
    return { body, routine, table, raised, late: when === 'late', act: (/** @type {any} */ h,
        /** @type {number} */ k)=>deeds[plan[k]](h) };
}

/**
 * @param {number} seed @param {32 | 64} bits @param {boolean} home @param {object} cork
 */
async function run(seed, bits, home, cork){
    const { body, routine, table, raised, late, act } = programOf(seed, bits, home);
    const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
    const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
        memorySize: 2 ** 30, ...bits === 64 ? { bits, space: 2 ** 33 } : { space: 2 ** 31 },
        trapPort: PORT, entryVector: 0x7000, initialStack: START, stack: /** @type {any} */ (THREAD_STACK),
        closedBelow: FRAME, pageFile: testPageFile(),
        cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
            clock: 'virtual', ...cork } });
    const near = [NEAR, NEAR + NEAR_FRAMES * FRAME];
    const up = (/** @type {number[]} */ range, /** @type {number} */ by)=>range.map(at=>at + by);
    const data = home ? [near, STACK, ...bits === 64 ? [up(near, ABOVE)] : [],
        ...raised === 0 ? [] : [up(STACK, raised)]]
        : [near, [TWIN, TWIN + FRAME], ...bits === 64 ? [[FAR, FAR + 3 * FRAME]] : []];
    for (const [from, to] of [[CODE, CODE + FRAME], THREAD_STACK, [TABLE, TABLE + FRAME],
        ...home ? [] : [STACK, [TWIN + 2 * FRAME, TWIN + 3 * FRAME]], ...data])
    {
        assert.ok(h.back(from, to));
    }
    if (!home)
    {
        const own = h.shareFrames(NEAR, FRAME);
        assert.ok(own !== null && h.shareFrames(TWIN, FRAME, own) !== null);
    }
    h.writePhysical(CODE, Uint8Array.from(body));
    h.writePhysical(ROUTINE, Uint8Array.from(routine));
    table.forEach((column, k)=>h.writePhysical(TABLE + k * SECOND,
        new Uint8Array(BigUint64Array.from(column, BigInt).buffer)));
    for (const [from, to] of data)
    {
        // In the run's stack of a program on another, its own address: garbage there would send
        // a return that read it to the interpreter, which makes it right.
        h.writePhysical(from, raised !== 0 && from === STACK[0]
            ? new Uint8Array(new BigUint64Array((to - from) / 8).fill(BigInt(CODE)).buffer)
            : Uint8Array.from({ length: to - from },
                (_, i)=>i * 7 + (i >> 8) + (from >= ABOVE ? 101 : 0)));
    }
    /** @type {{ eip: number, address: number, errorCode: number } | null} */
    let fault = null;
    h.onFault((/** @type {any} */ { eip, address, errorCode })=>{
        fault = { eip, address, errorCode };
        return true;
    });
    let traps = 0;
    h.onTrap(()=>act(h, traps++));
    for (const [name, value] of Object.entries({ eax: seed, ebx: ~seed, ecx: TURNS, edx: PORT,
        esp: START, ebp: TABLE, eip: CODE }))
    {
        h.writeReg32(/** @type {'eax'} */ (name), value);
    }
    if (raised !== 0)
    {
        h.writePhysical(OTHER, new Uint8Array(BigUint64Array.of(BigInt(START)).buffer));
        const esp = START + (late ? 0 : raised);
        bits === 64 ? h.writeReg64('rsp', BigInt(esp)) : h.writeReg32('esp', esp);
    }
    if (seed % 2 === 0)
    {
        // Translated before the loop, the routine keeps a region of its own beside it.
        h.cork().noteHot(ROUTINE, 0);
        await h.cork().translatePending();
    }
    let both = false;
    for (let slices = 0; slices < 4000 && !h.halted(); slices++)
    {
        h.runSlice(500);
        for (const at of [CODE, ROUTINE])
        {
            h.cork().noteHot(at, 0);
        }
        await h.cork().translatePending();
        both ||= bothKinds(h.cork(), [[CODE, body.length], [ROUTINE, routine.length]]);
    }
    assert.ok(h.halted(), 'ended');
    const { tabled, runMisses, framesMapped } = h.corkDiagnostics();
    const registers = REGISTERS.map(name=>(bits === 32 ? h.readReg32(name) >>> 0
        : h.readReg64(/** @type {any} */ (name.replace('e', 'r'))).toString(16)));
    const left = { fault, traps, registers,
        memory: data.map(([from, to])=>Buffer.from(h.readPhysical(from, to - from))
            .toString('base64')) };
    memory.close();
    return { left, tabled, runMisses, framesMapped, both };
}

/**
 * Whether regions of both kinds are published now, by the entries the program's code has.
 *
 * @param {any} cork @param {[number, number][]} code  where, and how many bytes
 */
function bothKinds(cork, code){
    const kinds = new Set();
    for (const [from, length] of code)
    {
        for (let at = from; at < from + length; at++)
        {
            const entry = cork.entryOf(at, 0);
            if (entry >= 0)
            {
                kinds.add((cork.recordOf(entry).frameFallback & FrameFallback.TABLE) !== 0);
            }
        }
    }
    return kinds.size === 2;
}

const SEEDS = 24;

for (const checkReads of [undefined, true])
{
    test(`an offset of a quadword past 4 GiB is no address below it, ${checkReads
        ? 'reads tested' : 'as a program starts'}`, async()=>{
        const [near, far] = [NEAR + 0x10, ABOVE + NEAR + 0x10];
        const offset = [...le(near), ...le(1)];
        // mov eax, [far]; add ebx, eax - and inc eax; mov [far], eax
        for (const [name, access] of Object.entries({ load: [0xa1, ...offset, 0x01, 0xc3],
            store: [0xff, 0xc0, 0xa3, ...offset] }))
        {
            const left = [];
            let ran = 0;
            for (const cork of [{ translate: false }, { checkReads }])
            {
                const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
                const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
                    memorySize: 2 ** 30, bits: 64, space: 2 ** 33, trapPort: PORT,
                    entryVector: 0x7000, initialStack: START, stack: /** @type {any} */ (
                        THREAD_STACK), closedBelow: FRAME,
                    cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1,
                        worker: false, clock: 'virtual', ...cork } });
                for (const at of [CODE, NEAR, ABOVE + NEAR, THREAD_STACK[0]])
                {
                    assert.ok(h.back(at, at + FRAME));
                }
                h.writePhysical(near, Uint8Array.from(le(0x1111)));
                h.writePhysical(far, Uint8Array.from(le(0x2222)));
                // L: the access; dec ecx; jnz L; hlt
                const code = [...access, 0xff, 0xc9];
                h.writePhysical(CODE, Uint8Array.from([...code, 0x75, -(code.length + 2) & 0xff,
                    0xf4]));
                for (const [register, value] of Object.entries({ eax: 5, ecx: 300, eip: CODE,
                    esp: THREAD_STACK[1] - 0x100 }))
                {
                    h.writeReg32(/** @type {'eax'} */ (register), value);
                }
                for (let k = 0; k < 100 && !h.halted(); k++)
                {
                    h.runSlice(300);
                    h.cork().noteHot(CODE, 0);
                    await h.cork().translatePending();
                }
                left.push([h.halted(), h.readReg64('rax'), h.readReg64('rbx'),
                    ...h.readPhysical(near, 4), ...h.readPhysical(far, 4)]);
                ran = h.corkFigures().retired;
                memory.close();
            }
            assert.deepEqual(left[1], left[0], name);
            assert.ok(ran > 300, `${name}: ${ran} instructions translated`);
        }
    });
}

for (const [where, code] of /** @type {[string, number][]} */ ([['below 4 GiB', CODE],
    ['past it', 0x140000000]]))
{
    test(`a region whose data never lies in the run leaves for it a few times, not for ever: code ${
        where}`, async()=>{
        const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
        const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
            memorySize: 2 ** 30, bits: 64, space: 2 ** 33, trapPort: PORT, entryVector: 0x7000,
            ...code > 2 ** 32 ? { codeBase: 2 ** 32 } : {}, initialStack: START,
            stack: /** @type {any} */ (THREAD_STACK), closedBelow: FRAME,
            cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1, worker: false,
                clock: 'virtual' } });
        for (const at of [code, ABOVE + NEAR, THREAD_STACK[0]])
        {
            assert.ok(h.back(at, at + FRAME));
        }
        // L: inc dword [rbx]; dec ecx; jnz L; hlt
        h.writePhysical(code, Uint8Array.of(0xff, 0x03, 0xff, 0xc9, 0x75, 0xfa, 0xf4));
        h.writeReg64('rbx', BigInt(ABOVE + NEAR));
        h.writeReg64('rsp', BigInt(THREAD_STACK[1] - 0x100));
        const TIMES = 20_000;
        const misses = [];
        for (let lap = 0; lap < 3; lap++)
        {
            h.writeReg32('ecx', TIMES);
            h.writeReg64('rip', BigInt(code));
            h.wake();
            while (!h.halted())
            {
                h.runSlice(1000);
                h.cork().noteHot(code, 0);
                await h.cork().translatePending();
            }
            misses.push(h.corkFigures().runMisses);
        }
        assert.equal(h.readU32(ABOVE + NEAR), 3 * TIMES);
        assert.ok(misses[0] > 0 && misses[0] < 40, `${misses}`);
        assert.deepEqual(misses.slice(1), [misses[0], misses[0]]);
        memory.close();
    });
}

// An image linked past 4 GiB with no relocations reaches its own data off RIP, off the run; the
// block below, where a JIT's pages lie, has a runtime beside it or none.
for (const lowCode of [false, true])
{
    test(`code past 4 GiB that keeps reaching its own data goes to the frame table${
        lowCode ? ', code below it too' : ''}`, async()=>{
        const image = 0x140000000, code = image + 0x1000, data = image + FRAME;
        const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
        const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
            memorySize: 2 ** 30, bits: 64, space: 2 ** 33, codeBase: ABOVE, trapPort: PORT,
            entryVector: 0x7000, initialStack: START, stack: /** @type {any} */ (THREAD_STACK),
            closedBelow: FRAME, cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1,
                worker: false, clock: 'virtual' } });
        for (const at of [CODE, image, data, THREAD_STACK[0]])
        {
            assert.ok(h.back(at, at + FRAME));
        }
        // L: inc dword [rip + data]; dec ecx; jnz L; hlt
        h.writePhysical(code, Uint8Array.from([0xff, 0x05, ...le(data - code - 6),
            0xff, 0xc9, 0x75, 0xf6, 0xf4]));
        if (lowCode)
        {
            // mov ecx, 50000; mov rax, code; jmp rax
            h.writePhysical(CODE, Uint8Array.from([0xb9, ...le(50_000), 0x48, 0xb8,
                ...le(code - ABOVE), ...le(1), 0xff, 0xe0]));
        }
        h.writeReg32('ecx', 50_000);
        h.writeReg64('rsp', BigInt(THREAD_STACK[1] - 0x100));
        h.writeReg64('rip', BigInt(lowCode ? CODE : code));
        for (let k = 0; k < 1000 && !h.halted(); k++)
        {
            h.runSlice(1000);
            await h.cork().translatePending();
        }
        assert.ok(h.halted());
        assert.deepEqual([...h.readPhysical(data, 4)], le(50_000));
        const { oneRun, tabled, translatedShare } = h.corkDiagnostics();
        assert.deepEqual([oneRun, tabled], [true, 1]);
        assert.ok(translatedShare > 0.9, `${translatedShare} translated`);
        memory.close();
    });
}

test('a region gone to the frame table is tried flat again only where a frame came home since,'
    + ' less often each time; `tableAfter` 0 keeps every region flat', async()=>{
    /** What a loop of accesses at `rbx` leaves counted, by laps. @param {object} cork
     * @param {number[]} pointers  each lap's
     * @param {boolean} [freed]  a frame off the run, none of the loop's, is unmapped after each */
    const laps = async(cork, pointers, freed = false)=>{
        const memory = await createMemory({ memory: { hot: 2 ** 30, window: 2 ** 31 } });
        const h = createCorkHost({ memoryBudget: testAccount(), engine, run: memory,
            memorySize: 2 ** 30, bits: 64, space: 2 ** 33, trapPort: PORT, entryVector: 0x7000,
            initialStack: START, stack: /** @type {any} */ (THREAD_STACK), closedBelow: FRAME,
            cork: { sliceMs: Infinity, hashSlots: 1 << 16, hotThreshold: 1,
                worker: false, clock: 'virtual', tableWait: 100_000, ...cork } });
        const other = ABOVE + NEAR + 4 * FRAME;
        for (const at of [CODE, NEAR, ABOVE + NEAR, THREAD_STACK[0], ...freed ? [other] : []])
        {
            assert.ok(h.back(at, at + FRAME));
        }
        // L: inc dword [rbx]; dec ecx; jnz L; hlt
        h.writePhysical(CODE, Uint8Array.of(0xff, 0x03, 0xff, 0xc9, 0x75, 0xfa, 0xf4));
        h.writeReg64('rsp', BigInt(THREAD_STACK[1] - 0x100));
        const table = ()=>((h.cork().recordOf(h.cork().entryOf(CODE, 0))?.frameFallback ?? 0)
            & FrameFallback.TABLE) !== 0;
        const seen = [];
        for (const pointer of pointers)
        {
            h.writeReg64('rbx', BigInt(pointer));
            h.writeReg32('ecx', 20_000);
            h.writeReg32('eip', CODE);
            h.wake();
            while (!h.halted())
            {
                h.runSlice(1000);
                h.cork().noteHot(CODE, 0);
                await h.cork().translatePending();
            }
            seen.push(table());
            if (freed)
            {
                // Gone by the next look, off the run again by the one after.
                seen.length % 2 === 1 ? h.unback(other, other + FRAME)
                    : assert.ok(h.back(other, other + FRAME));
            }
        }
        const { runMisses, flatAgain, tabled, sliceEnds } = h.corkFigures();
        const sum = h.readU32(NEAR) + h.readU32(ABOVE + NEAR);
        memory.close();
        assert.equal(sum, 20_000 * pointers.length);
        return { seen, runMisses, flatAgain, tabled, sliceEnds };
    };
    const away = ABOVE + NEAR;
    const home = await laps({}, [away, NEAR, NEAR, NEAR], true);
    assert.deepEqual([home.seen[0], home.seen[3]], [true, false]);
    assert.ok(home.sliceEnds.table > 0 && home.sliceEnds.flat > 0, JSON.stringify(home));
    const moves = await laps({}, Array(16).fill(away), true);
    assert.ok(moves.flatAgain > 1 && moves.flatAgain < 5, JSON.stringify(moves));
    const none = await laps({}, Array(16).fill(away));
    assert.deepEqual([none.flatAgain, none.tabled, none.runMisses], [0, 1, 8],
        'made for the table once: what it missed lies where it did');
    const stays = await laps({ tableWait: 0 }, [away, NEAR, NEAR], true);
    assert.deepEqual(stays.seen, [true, true, true]);
    const flat = await laps({ tableAfter: 0 }, [away, away]);
    assert.deepEqual([flat.seen, flat.tabled], [[false, false], 0]);
});

for (const [bits, home] of /** @type {const} */ ([[32, false], [64, false], [32, true],
    [64, true]]))
{
    test(`${bits} bits, ${home ? 'every frame at its home' : 'frames moved'}: a program cannot`
        + ' tell which of its regions read the frame table', { timeout: 600_000 }, async()=>{
        const met = { tabled: 0, mixed: 0, faults: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const interpreted = await run(seed, bits, home, { translate: false, flatSpace: false });
            const table = await run(seed, bits, home, { flatSpace: false });
            const flat = await run(seed, bits, home, {});
            // As a program that met a fault on a closed page runs from then on.
            const tested = await run(seed, bits, home, { checkReads: true });
            assert.deepEqual(table.left, interpreted.left, `seed ${seed}: at the table`);
            assert.deepEqual(flat.left, interpreted.left, `seed ${seed}: over the run`);
            assert.deepEqual(tested.left, interpreted.left, `seed ${seed}: its reads tested`);
            assert.deepEqual([flat.framesMapped, table.framesMapped, table.tabled],
                [false, true, 0], `seed ${seed}`);
            met.tabled += flat.tabled;
            met.mixed += Number(flat.both);
            met.faults += Number(flat.left.fault !== null);
        }
        // At home a program of 32 bits has a stack alone off its run, and none meets a closed page.
        const [tabled, mixed, faults] = !home ? [SEEDS / 2, 10, 3]
            : [SEEDS / 2, bits === 64 ? 10 : 5, 0];
        assert.ok(met.tabled >= tabled && met.mixed >= mixed && met.faults >= faults,
            JSON.stringify(met));
        home && assert.equal(met.faults, 0);
    });
}
