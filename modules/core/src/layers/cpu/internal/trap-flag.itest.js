/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trap flag as the processor keeps it (SDM volume 3, "Single-Step Exception"): after each
 * instruction begun with TF set comes vector 1 with EIP at the next, and TF away until the handler
 * sets it again. At both widths, under each tier, whatever the slice's length.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createMemory } from '@bottlify/cellar';
import { createCorkHost } from './cork-host.js';
import { createBell, createRemoteExecutor } from './executor.js';
import { createRunAccount } from '../../cache/account.js';
import * as engine from '../../../../../cork/src/index.js';
import { testAccount, testAccountCalls, testRun } from '../testing.fixture.js';

const MEMORY = 16 << 20;
const ENTRY_VECTOR = 0x7000;
const CODE = 0x11000;
const DATA = 0x20000;
const CLOSED = 0x45000;
const STACK = 0x700000;
const TRAP_PORT = 0x1234;
const TF = 0x100;

/** The tiers a program can run on: the JavaScript interpreter's, the wasm one's, translated. */
const TIERS = Object.freeze({
    'the first interpreter': { translate: false, wasmInterpreter: false },
    'the wasm interpreter': { translate: false, wasmAfter: 0 },
    'translated code': { hotThreshold: 2, wasmAfter: 0 },
    'translated code in a space': { hotThreshold: 2, wasmAfter: 0, spaced: true },
});

/** @param {number} value */
const le = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24];

/** Instructions laid out one after another, and where each lies. @param {number[][]} listing */
function layOut(listing){
    let next = CODE;
    const at = listing.map(bytes=>(next += bytes.length) - bytes.length);
    return { code: listing.flat(), at: [...at, next] };
}

const NOP = [0x90];
const HLT = [0xf4];
const PUSHF = [0x9c];
const POPF = [0x9d];
/** or dword [esp], TF: the flags pushed, TF set in them. */
const SET = [0x81, 0x0c, 0x24, ...le(TF)];
/** and dword [esp], ~TF */
const CLEAR = [0x81, 0x24, 0x24, ...le(~TF)];

/**
 * Runs a listing until it halts, a handler setting TF again after each step while `again` says
 * so, and answers the instructions the steps came at and every other fault.
 *
 * @param {32 | 64} bits @param {Record<string, unknown>} cork @param {number[][]} listing
 * @param {{ slice?: number, again?: (step: number) => boolean, begin?: (h: any) => void,
 *     fault?: (h: any, fault: any) => boolean, trap?: (h: any, count: number) => void,
 *     registers?: Record<string, number> }} [run]
 */
async function follow(bits, { spaced = false, ...cork }, listing, run = {}){
    const { slice = 100, again = ()=>true, begin, fault, trap, registers = {} } = run;
    const { code, at } = layOut(listing);
    const memory = spaced ? await createMemory({ memory: { hot: 2 ** 28 } }) : null;
    const h = createCorkHost({ engine, memorySize: MEMORY, trapPort: TRAP_PORT,
        memoryBudget: memory ? createRunAccount(memory) : testAccount(),
        entryVector: ENTRY_VECTOR, initialStack: STACK,
        stack: [0x600000, 0x710000], ...bits === 64 ? { bits } : {},
        ...memory ? { space: bits === 64 ? 2 ** 33 : 2 ** 31, run: memory } : {},
        cork: { sliceMs: Infinity, worker: false, clock: 'virtual', ...cork } });
    if (memory)
    {
        h.back(0, MEMORY);
    }
    /** @type {number[]} */
    const steps = [];
    /** @type {{ vector: number, eip: number, tf: boolean }[]} */
    const faults = [];
    /** @type {number[]} */
    const traps = [];
    h.onTrap((/** @type {number} */ value)=>{
        traps.push(value);
        trap?.(h, traps.length);
    });
    h.onFault((/** @type {any} */ one)=>{
        const eip = h.readReg32('eip') >>> 0;
        const flags = h.readReg32('eflags');
        if (one.vector !== 1)
        {
            faults.push({ vector: one.vector, eip: at.indexOf(eip), tf: (flags & TF) !== 0 });
            return fault?.(h, one) ?? false;
        }
        assert.equal(flags & TF, 0, 'away when its handler hears');
        steps.push(at.indexOf(eip));
        // Left away after the POPF that clears it.
        if (again(steps.length) && (listing[at.indexOf(eip) - 1] !== POPF
            || listing[at.indexOf(eip) - 2] !== CLEAR))
        {
            h.writeReg32('eflags', flags | TF);
        }
        return true;
    });
    h.writePhysical(CODE, Uint8Array.from(code));
    h.writePhysical(ENTRY_VECTOR, Uint8Array.from([...le(CODE), 0, 0, 0, 0]));
    h.pageAccess(CLOSED, 0x1000, false);
    h.runSlice(0);
    for (const [name, value] of Object.entries(registers))
    {
        h.writeReg32(/** @type {any} */ (name), value);
    }
    begin?.(h);
    let slices = 0;
    let done = false;
    for (; slices < 60_000 && !done; slices++)
    {
        h.runSlice(slice);
        if (cork.translate !== false)
        {
            await h.cork().translatePending();
        }
        // The last instruction, `hlt`, leaves EIP past itself.
        done = h.fault() !== null || h.readReg32('eip') >>> 0 === at[at.length - 1];
    }
    assert.ok(done, `stopped at ${(h.readReg32('eip') >>> 0).toString(16)}`);
    const { translatedShare } = h.cork().diagnostics();
    const read = (/** @type {any} */ name)=>h.readReg32(name) >>> 0;
    const left = { eax: read('eax'), ecx: read('ecx'), edi: read('edi'), esp: read('esp'),
        flags: read('eflags') };
    const data = [...h.readPhysical(DATA, 16)];
    if (memory)
    {
        h.unback(0, MEMORY);
    }
    h.release();
    memory?.close();
    return { steps, faults, traps, left, data, translatedShare };
}

/** Set by a POPF, the listing, and what is run after it.
 * @param {number[][]} body */
const stepped = body=>[PUSHF, SET, POPF, ...body, PUSHF, CLEAR, POPF, NOP, HLT];

/**
 * What each case runs with TF set, which of its instructions the exceptions come at (the first
 * is 0), and what is so afterwards.
 *
 * @type {Record<string, { body: (bits: number) => number[][], at: number[],
 *     registers?: Record<string, number>, only?: number,
 *     check?: (result: Awaited<ReturnType<typeof follow>>) => void }>}
 */
const CASES = {
    'one after each instruction, none after the POPF that sets it':
        { body: ()=>[NOP, NOP], at: [1, 2] },
    'a jump: at its target, the instructions between not met':
        { body: ()=>[[0xeb, 0x01], NOP, NOP], at: [2, 3] },
    'a repeated copy: one a round':
        { body: ()=>[[0xf3, 0xa4], NOP], at: [0, 0, 1, 2],
            registers: { ecx: 3, esi: CODE, edi: DATA },
            check: ({ left, data })=>assert.deepEqual(
                [left.ecx, left.edi, data[0], data[1], data[2], data[3]],
                [0, DATA + 3, PUSHF[0], SET[0], SET[1], 0]) },
    'a repeated copy of nothing: one':
        { body: ()=>[[0xf3, 0xa4], NOP], at: [1, 2],
            registers: { ecx: 0, esi: CODE, edi: DATA } },
    'a repeated scan that finds its byte ends there':
        { body: ()=>[[0xf2, 0xae], NOP], at: [0, 1, 2],
            registers: { ecx: 9, edi: CODE, eax: SET[0] },
            check: ({ left })=>assert.equal(left.ecx, 7) },
    'mov ss: held for one instruction more':
        { body: ()=>[[0x8c, 0xd0], [0x8e, 0xd0], NOP, NOP], at: [1, 3, 4] },
    'mov ds: not held':
        { body: ()=>[[0x8c, 0xd8], [0x8e, 0xd8], NOP], at: [1, 2, 3] },
    'pop ss: held for one instruction more':
        { body: ()=>[[0x16], [0x17], NOP, NOP], at: [1, 3, 4], only: 32 },
    'a store into the instruction after it: that one runs as written':
        // mov byte [the immediate of the next], 7; mov eax, 1
        { body: ()=>[[0xc6, 0x05, 0, 0, 0, 0, 7], [0xb8, 1, 0, 0, 0]], at: [1, 2],
            check: ({ left })=>assert.equal(left.eax, 7) },
    'a call into the host: none until it is back in the program':
        { body: ()=>[[0xef], NOP], at: [2],
            registers: { edx: TRAP_PORT, eax: 0x55 },
            check: ({ traps })=>assert.deepEqual(traps, [0x55]) },
};

/** A loop translated long before the turn that sets TF, half way, by its POPF. */
function hotLoop(){
    const TURNS = 4000;
    // Each turn: eax = eax * 5 + ecx over a value kept in memory, by way of the flags.
    // The turn at half way sets TF, so the steps begin where translated code ran.
    const top = [[0x8d, 0x04, 0x80], [0x03, 0xc1], [0x89, 0x07], [0x33, 0x07],
        [0x13, 0x07], PUSHF, [0x81, 0xf9, ...le(TURNS / 2)], [0x75, SET.length], SET,
        POPF, [0xff, 0xc9]];
    const length = top.flat().length;
    return [[0xb8, 1, 0, 0, 0], [0xb9, ...le(TURNS)], [0xbf, ...le(DATA)], ...top,
        [0x0f, 0x85, ...le(-(length + 6))], HLT];
}

/** The loop with its OR of TF one of nothing. @param {number[][]} loop */
const unstepped = loop=>loop.map(one=>(one === SET
    ? SET.map((byte, k)=>(k < 3 ? byte : 0)) : one));

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    for (const [tier, cork] of Object.entries(TIERS))
    {
        for (const slice of [1, 100])
        {
            test(`a step after each instruction: ${bits} bits, ${tier}, slices of ${slice}`,
                async()=>{
                    for (const [name, { body, at, registers, only, check }] of
                        Object.entries(CASES))
                    {
                        if (only !== undefined && only !== bits)
                        {
                            continue;
                        }
                        const inner = body(bits);
                        if (inner[0][0] === 0xc6)
                        {
                            // Its address: absolute, or from the next instruction at 64 bits.
                            const lies = layOut(stepped(inner)).at;
                            inner[0].splice(2, 4, ...le(bits === 64 ? 1 : lies[4] + 1));
                        }
                        const result = await follow(bits, cork, stepped(inner),
                            { slice, registers });
                        // PUSHF, the AND and the POPF that clears TF are stepped too, and what
                        // is after them is not.
                        const end = 3 + inner.length;
                        assert.deepEqual(result.steps,
                            [...at.map(k=>k + 3), end + 1, end + 2, end + 3], name);
                        assert.deepEqual(result.faults, [], name);
                        assert.equal(result.left.flags & TF, 0, name);
                        assert.equal(result.left.esp, STACK, name);
                        check?.(result);
                    }
                });
        }

        test(`a step's edges: ${bits} bits, ${tier}`, async()=>{
            // A handler that wants no more hears of one instruction.
            const once = await follow(bits, cork, stepped([NOP, NOP]), { again: ()=>false });
            assert.deepEqual(once.steps, [4]);

            // An instruction with a fault of its own raises that, TF still set, and no step;
            // the handler goes past it, TF as it was, and the next one is stepped.
            for (const [bytes, vector] of /** @type {[number[], number][]} */ ([
                [[0x0f, 0x0b], 6], [[0xf7, 0xf1], 0],
                [bits === 64 ? [0x8b, 0x04, 0x25, ...le(CLOSED)] : [0xa1, ...le(CLOSED)], 14]]))
            {
                const { steps, faults } = await follow(bits, cork, stepped([bytes, NOP, NOP]),
                    { registers: { ecx: 0 }, fault: h=>{
                        h.writeReg32('eip', h.readReg32('eip') + bytes.length);
                        return true;
                    } });
                assert.deepEqual(faults, [{ vector, eip: 3, tf: true }]);
                assert.deepEqual(steps, [5, 6, 7, 8, 9]);
            }

            // IRET sets it as POPF does, and is stepped when TF was set before it.
            const push = (/** @type {number} */ at)=>[0x68, ...le(at)];
            const pushFlags = [PUSHF, SET];
            /** @param {number} to */
            const iret = to=>(bits === 32
                ? [...pushFlags, [0x0e], push(to), [0xcf]]
                // mov eax, ss; mov ecx, esp; push rax, rcx; the flags; mov eax, cs; push rax
                : [[0x8c, 0xd0], [0x8b, 0xcc], [0x50], [0x51], ...pushFlags, [0x8c, 0xc8], [0x50],
                    push(to), [0x48, 0xcf]]);
            const count = iret(0).length;
            const target = layOut([...iret(0), NOP]).at[count + 1];
            const back = await follow(bits, cork, [...iret(target), HLT, NOP, NOP, PUSHF, CLEAR,
                POPF, NOP, HLT]);
            assert.deepEqual(back.steps, [2, 3, 4, 5, 6].map(k=>count + k));
            assert.equal(back.left.esp, STACK);

            // To the instruction after it, where it moves EIP nowhere.
            const next = layOut(iret(0)).at[count];
            const on = await follow(bits, cork, [...iret(next), NOP, NOP, PUSHF, CLEAR, POPF, NOP,
                HLT]);
            assert.deepEqual(on.steps, [1, 2, 3, 4, 5].map(k=>count + k));

            // Set by the host inside a call from a loop long translated: the rest of the turn is
            // stepped, the call itself is not.
            // mov ecx, 3000; out dx, eax; add eax, 1; dec ecx; jne the out; hlt
            const TURNS = 3000;
            const inside = await follow(bits, cork, [[0xb9, ...le(TURNS)], [0xef],
                [0x83, 0xc0, 0x01], [0xff, 0xc9], [0x75, 0xf8], HLT], { slice: 500,
                registers: { edx: TRAP_PORT, eax: 0 }, again: step=>step < 6,
                trap: (h, call)=>{
                    if (call === TURNS - 10)
                    {
                        h.writeReg32('eflags', h.readReg32('eflags') | TF);
                    }
                } });
            assert.deepEqual(inside.steps, [3, 4, 1, 3, 4, 1]);
            assert.deepEqual([inside.traps.length, inside.left.eax, inside.left.flags & TF],
                [TURNS, TURNS, 0]);
            assert.ok('translate' in cork || inside.translatedShare > 0.5);

            // Set from outside between two slices, as another thread's SetThreadContext does.
            const outside = await follow(bits, cork, [NOP, NOP, NOP, HLT], { slice: 1,
                begin: h=>h.writeReg32('eflags', h.readReg32('eflags') | TF),
                again: step=>step < 2 });
            assert.deepEqual(outside.steps, [1, 2]);
        });
    }

    test(`steps inside a hot loop leave what the loop leaves without them: ${bits} bits`,
        async()=>{
            const loop = hotLoop();
            const cork = TIERS['translated code'];
            const FOLLOWED = 100;
            const plain = await follow(bits, cork, unstepped(loop), { slice: 500 });
            const { steps, left, data, translatedShare } = await follow(bits, cork, loop,
                { slice: 500, again: step=>step < FOLLOWED });
            assert.deepEqual(plain.steps, []);
            assert.equal(steps.length, FOLLOWED);
            // From the DEC after the POPF, round and round: the AND of another turn is jumped over.
            const round = [13, 14, 3, 4, 5, 6, 7, 8, 9, 10, 12];
            assert.deepEqual(steps, Array.from({ length: FOLLOWED },
                (_, k)=>round[(k + 1) % round.length]));
            assert.deepEqual([left, data], [plain.left, plain.data]);
            assert.ok(translatedShare > 0.5, `${translatedShare} of it translated`);
        });
}

test('one executor steps the code another runs translated, which hears of none', async()=>{
    // The same bytes under both, EDI and ESP each its own: TF is set in one from outside.
    const listing = unstepped(hotLoop()).filter(one=>one[0] !== 0xbf);
    const { code, at } = layOut(listing);
    const end = at[at.length - 1];
    const alone = await follow(32, TIERS['translated code'], listing,
        { slice: 500, registers: { edi: DATA } });
    const config = { memoryBudget: testAccount(), memorySize: MEMORY, trapPort: TRAP_PORT,
        entryVector: ENTRY_VECTOR, initialStack: STACK, closedBelow: 0x10000, executors: 2,
        run: testRun };
    const cork = { hotThreshold: 2, wasmInterpreter: true, wasmAfter: 0, sliceMs: Infinity };
    const host = createCorkHost({ ...config, engine, cork });
    host.onTrap(()=>{});
    const remote = await createRemoteExecutor({ run: testRun, account: testAccountCalls, host,
        storeFailed: detail=>assert.fail(detail),
        index: 1, bell: createBell(testRun), config: { ...config, cork },
        engineUrl: new URL('../../../../../cork/src/index.js', import.meta.url).href });
    let steps = 0;
    host.onFault((/** @type {any} */ { vector })=>{
        assert.equal(vector, 1);
        steps++;
        host.writeReg32('eflags', host.readReg32('eflags') | TF);
        return true;
    });
    const begin = (/** @type {number} */ which)=>{
        host.writeReg32('edi', DATA + which * 0x1000);
        host.writeReg32('esp', STACK - which * 0x10000);
        host.writeReg32('eip', CODE);
    };
    try
    {
        host.writePhysical(CODE, Uint8Array.from(code));
        remote.onBlock(()=>begin(1));
        remote.start(1000);
        begin(0);
        host.writeReg32('eflags', host.readReg32('eflags') | TF);
        let other = false;
        let own = false;
        for (let turns = 0; turns < 200_000 && !(own && other); turns++)
        {
            if (!own)
            {
                host.runSlice(1000);
                own = host.readReg32('eip') >>> 0 === end;
            }
            /** @type {any} */
            const ended = other ? null : remote.step();
            if (ended !== null)
            {
                assert.equal(ended.fault, null, 'no step of its own');
                other = ended.halted;
                if (!other)
                {
                    remote.start(1000);
                }
            }
            if (turns % 16 === 0)
            {
                await new Promise(resolve=>setTimeout(resolve, 0));
            }
        }
        assert.ok(own && other, 'both ran to the end');
        const view = new DataView(remote.block().buffer, remote.block().byteOffset);
        const regs = host.blockLayout().regs;
        assert.deepEqual([host.readReg32('eax') >>> 0, view.getUint32(regs, true)],
            [alone.left.eax, alone.left.eax]);
        // Ten of the eleven instructions of a turn: the OR is jumped over on all but one.
        assert.ok(steps > 4000 * 10, `${steps} steps`);
        assert.ok(/** @type {any} */ (await remote.diagnostics()).translatedShare > 0.5);
    }
    finally
    {
        await remote.close();
    }
});
