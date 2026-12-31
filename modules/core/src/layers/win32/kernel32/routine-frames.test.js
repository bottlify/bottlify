/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The caller's frame read off a routine's bytes (`routine-frames.js`) against the
 * truth: every x86-64 function the guest-code compiler makes, and the sections',
 * the heap's and the lists' written by hand, stopped after each number of
 * instructions, must give back the return address and every register a callee
 * keeps as the call had them. Then what is not to be answered.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { INSTRUCTION_READER_BYTES, createInstructionReader, loadInstructionReader }
    from '../../../../../cork/src/instruction-reader.js';
import { compiledAt } from '../../../system/guest-code.js';
import { CODE_64, ENTRY_64, KEPT_64, QUADS, STACK_64, callLong, longMachine }
    from '../../../../scripts/guest-code/long.mjs';
import * as heap from './guest-heap-long.js';
import { sectionCode, srwCode } from './lock-code.js';
import { assemble } from '../msvcrt/guest-code.js';
import { callerFrameAt, registersAtEntry } from './routine-frames.js';
import { SLIST_LONG } from './slist-long.js';
import { MULDIV_LONG_CODE } from './system.js';
import { createUnwinder } from './unwind.js';

const SRC = fileURLToPath(new URL('../../../', import.meta.url));
const [RETURN, TRAP] = [0x0f00, 0x0f80];
const DATA = 0x10000;
await loadInstructionReader();
const memory = new WebAssembly.Memory({ initial: 1 });
/** What the unwinder reads an instruction by, at either width. */
const reads = { 32: createInstructionReader({ memory, at: 0, bits: 32 }),
    64: createInstructionReader({ memory, at: INSTRUCTION_READER_BYTES, bits: 64 }) };
const PLACED = { dirBase: 0x400000, dirSpan: 0x1000000, directory: 0x30000, classMap: 0x31000 };
/** XMM register `i` as `callLong` gives it. @param {number} i */
const xmmAt = i=>Array.from({ length: 16 },
    (_, byte)=>(0x37 * (i + 1) + 0x11 * byte) & 0xff);
/** Instructions into a call it is stopped after: each of the first, then ever fewer. */
const STOPS = [...Array.from({ length: 24 }, (_, i)=>i + 1),
    29, 37, 47, 61, 83, 113, 157, 229, 331];

/** @returns {Promise<[string, Uint8Array][]>} */
const routines = async()=>{
    const files = readdirSync(SRC, { recursive: true }).map(String)
        .filter(name=>name.endsWith('.x64.js')).sort();
    const compiled = await Promise.all(files.map(async file=>Object.entries(
        (await import(pathToFileURL(join(SRC, file)).href)).COMPILED)
        .map(([name, record])=>/** @type {[string, Uint8Array]} */ (
            [`${file} ${name}`, compiledAt(/** @type {any} */ (record), CODE_64, TRAP)]))));
    return [...compiled.flat(),
        ...Object.entries({ ...sectionCode(true, 0x40000), ...srwCode(true) })
            .map(([name, { code }])=>/** @type {[string, Uint8Array]} */ ([name, code])),
        ...Object.entries(heap).filter(([name])=>name.endsWith('LongCode'))
            .map(([name, made])=>/** @type {[string, Uint8Array]} */ (
                [name, /** @type {any} */ (made)(PLACED, 0x500000).code])),
        ...Object.entries(SLIST_LONG), ['MulDiv', MULDIV_LONG_CODE]];
};

test('every x86-64 routine gives its caller\'s frame back wherever it is stopped',
    { timeout: 300_000 }, async()=>{
        const m = longMachine({ config: { translate: false } });
        const every = await routines();
        assert.ok(every.length > 450, `${every.length} routines`);
        let looked = 0;
        /** Stops with something moved: at a true leaf's there is nothing to get wrong. */
        let moved = 0;
        for (const [name, code] of every)
        {
            const text = new Uint8Array(0x4000);
            text.forEach((_, i)=>{
                text[i] = i % 64 === 63 ? 0 : 0x41 + i % 23;
            });
            const unwinder = createUnwinder({ guest: /** @type {any} */ ({
                u8: (/** @type {number} */ at)=>m.read(at, 1)[0],
                u64: (/** @type {number} */ at)=>m.quad(at),
                snapshot: (/** @type {number} */ at, /** @type {number} */ length,
                    /** @type {Uint8Array} */ into)=>into.set(m.read(at, length)),
            }), imageOf: ()=>null,
            routineOf: at=>(at >= CODE_64 && at < CODE_64 + code.length
                ? { from: CODE_64, to: CODE_64 + code.length } : null),
            instructionAt: reads[64] });
            for (const stop of STOPS)
            {
                m.write(DATA, text);
                m.write(RETURN, [0xf4]);
                m.write(TRAP, [0xf4]);
                m.write(CODE_64, code);
                const args = [DATA, DATA + 0x400, 0x18, DATA + 0x800, 9, DATA + 0xc00].map(BigInt);
                const real = m.call;
                /** @type {boolean} */
                let ended;
                try
                {
                    m.call = (at, registers, _budget, mxcsr)=>real(at, registers, stop, mxcsr);
                    ended = callLong(m, CODE_64, { args, returnTo: RETURN }).halted;
                }
                catch {
                    // It faulted, which is a stop like another: and the last.
                    ended = true;
                }
                finally
                {
                    m.call = real;
                }
                const rip = m.rip();
                if (rip < CODE_64 || rip >= CODE_64 + code.length)
                {
                    break;
                }
                const context = { rip, eflags: m.flags(), mxcsr: 0x1f80,
                    gpr: QUADS.map(reg=>m.reg(reg)),
                    xmm: new Uint8Array(256) };
                for (let i = 0; i < 16; i++)
                {
                    context.xmm.set(m.xmm(i), i * 16);
                }
                const what = `${name} after ${stop} instructions, at +${rip - CODE_64}`;
                // A routine it calls within itself is a frame of its own.
                for (let depth = 0; context.rip !== RETURN && depth < 8; depth++)
                {
                    assert.ok(unwinder.unwindRoutine(context), `${what}: followed`);
                }
                assert.equal(context.rip, RETURN, `${what}: the return address`);
                assert.equal(context.gpr[4], BigInt(STACK_64 + 8), `${what}: RSP`);
                KEPT_64.forEach(reg=>assert.equal(context.gpr[QUADS.indexOf(reg)],
                    /** @type {any} */ (ENTRY_64)[reg], `${what}: ${reg}`));
                for (let i = 6; i < 16; i++)
                {
                    assert.deepEqual([...context.xmm.subarray(i * 16, i * 16 + 16)], xmmAt(i),
                        `${what}: xmm${i}`);
                }
                looked++;
                moved += m.reg('rsp') !== BigInt(STACK_64)
                    || KEPT_64.some(reg=>m.reg(reg) !== /** @type {any} */ (ENTRY_64)[reg]) ? 1 : 0;
                if (ended)
                {
                    break;
                }
            }
        }
        assert.ok(looked > 8000 && moved > 3000, `${looked} stops, ${moved} with a frame moved`);
    });

test('a routine that does what is not followed is not answered, nor a place its entry does not'
    + ' reach', ()=>{
    /** @param {number[]} code @param {number} pc */
    const at = (code, pc)=>callerFrameAt(from=>reads[64](
        address=>code[address - 0x1000] ?? 0xcc, from),
    { from: 0x1000, to: 0x1000 + code.length }, 0x1000 + pc);
    const whole = [0x53, 0x48, 0x83, 0xec, 0x20, 0x8b, 0x01, 0x48, 0x83, 0xc4, 0x20, 0x5b, 0xc3];
    // push rbx; sub rsp, 32; mov eax, [rcx]; add rsp, 32; pop rbx; ret
    assert.equal(at(whole, 0)?.up, 0);
    assert.equal(at(whole, 5)?.up, 40);
    assert.equal(at(whole, 12)?.up, 0);
    assert.equal(at(whole, 6), null, 'the middle of an instruction');
    assert.equal(at([...whole, 0x90], 13), null, 'past its last return');
    assert.equal(at([0x48, 0x83, 0xe4, 0xf0, 0x8b, 0x01, 0xc3], 4), null, 'and rsp, -16');
    assert.equal(at([0x31, 0xdb, 0x8b, 0x01, 0xc3], 2), null, 'xor ebx, ebx with no copy kept');
    assert.equal(at([0x49, 0x89, 0xda, 0x31, 0xdb, 0x8b, 0x01, 0xc3], 5)
        ?.kept.find(({ reg })=>reg === 3)?.held, 10, 'mov r10, rbx first: there it is');
    // push rbx on one way of two that meet.
    assert.equal(at([0x85, 0xc9, 0x74, 0x01, 0x53, 0x8b, 0x01, 0xc3], 5), null, 'two depths');
    // push rbx; xor ebx, ebx; call rax: the slot is the callee's home space, with none left it.
    assert.equal(at([0x53, 0x31, 0xdb, 0xff, 0xd0, 0x5b, 0xc3], 3)?.up, 8);
    assert.equal(at([0x53, 0x31, 0xdb, 0xff, 0xd0, 0x5b, 0xc3], 5), null, 'a save in it');
    assert.equal(at([0x0f, 0xa2, 0xc3], 2), null, 'cpuid writes rbx unnamed');
    // rep movsb with rsi and rdi in the volatile registers: found, though the copy moved them.
    const copy = at([0x49, 0x89, 0xf2, 0x49, 0x89, 0xfb, 0xf3, 0xa4, 0xc3], 6);
    assert.deepEqual([6, 7].map(reg=>copy?.kept.find(one=>one.reg === reg)?.held), [10, 11]);
    assert.equal(at([0xf3, 0xa4, 0xc3], 0), null, 'and with none kept, not answered');
    assert.equal(at([0x53, 0x8b, 0x01], 1), null, 'runs past its end');
});

test('an i386 routine\'s frame is read off its bytes too, and what its stretches say of a fault',
    ()=>{
        const { faults, length } = assemble([
            { faults: 'handled', to: 'failed', args: 0 },
            [0x56, 0x57],                           // push esi; push edi
            [0x31, 0xf6],                           // xor esi, esi
            [0x8b, 0x07],                           // mov eax, [edi]
            [0x5f, 0x5e, 0xc3],                     // pop edi; pop esi; ret
            { faults: 'unheard', to: 'start', args: 1 },
            'start',
            [0x8b, 0x01],                           // mov eax, [ecx]
            { faults: null },
            'failed',
            [0xc3],
        ]);
        assert.deepEqual(faults, [{ from: 0, to: 9, at: 11, args: 0, heard: 'handled' },
            { from: 9, to: 11, at: 9, args: 1, heard: 'unheard' }]);
        assert.equal(length, 12);
        const code = [0x56, 0x57, 0x31, 0xf6, 0x8b, 0x07, 0x5f, 0x5e, 0xc3];
        const frame = callerFrameAt(from=>reads[32](
            address=>code[address - 0x1000] ?? 0xcc, from),
        { from: 0x1000, to: 0x1000 + code.length }, 0x1004, { word: 4 });
        assert.ok(frame);
        assert.equal(frame.up, 8);
        const stack = new Map([[0x500, 0x77], [0x504, 0x66]]);
        assert.deepEqual(registersAtEntry(frame, [1, 2, 3, 4, 0x500, 5, 0, 0x77], 0x500,
            address=>stack.get(address) ?? -1, sp=>sp), [1, 2, 3, 4, 0x508, 5, 0x66, 0x77]);
    });

test('an i386 routine the build made, that has its own address in a register by a call, gives its'
    + ' caller\'s frame at each instruction a fault may come at', async()=>{
    const { COMPILED } = await import('./file-guest.x86.js');
    for (const [name, record] of Object.entries(COMPILED))
    {
        const at = 0x1000;
        const code = compiledAt(/** @type {any} */ (record), at, 0x9000);
        const u8 = (/** @type {number} */ address)=>code[address - at] ?? 0;
        const instructionAt = (/** @type {number} */ from)=>reads[32](u8, from);
        const end = at + /** @type {number} */ (record.host) - 1;
        let looked = 0;
        for (let pc = at; pc < end; pc += instructionAt(pc).length)
        {
            const frame = callerFrameAt(instructionAt, { from: at, to: at + code.length }, pc,
                { word: 4 });
            assert.ok(frame, `${name} at ${(pc - at).toString(16)}`);
            looked++;
        }
        assert.ok(looked > 30, `${name}: ${looked} instructions`);
    }
});
