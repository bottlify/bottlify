/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The trap flag, as Wine's ntdll:exception has it of Windows (`single_stepcode`, `bpx_handler`,
 * `test_single_step_address`), in whole programs of both widths: one instruction runs, then a
 * vectored handler hears EXCEPTION_SINGLE_STEP at the next, with TF clear in its context and
 * DR6 saying a step; TF set there again takes one more. The flag is set by a POPF, by a handler
 * that goes on from a breakpoint, and by NtContinue.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, run, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const [SINGLE_STEP, BREAKPOINT] = [0x80000004, 0x80000003];
const EXCEPTION_CONTINUE_EXECUTION = -1;
const FOREVER = 0xffffffff;
const TF = 0x100;
/** DR6's step bit, beside the four of the breakpoints. */
const [STEPPED, REASONS] = [0x4000, 0x400f];
/** Where the program's code to step is written, and past it a CONTEXT. */
const CODE = 0x20000000;
const CONTEXT = CODE + 0x1000;
/** The CONTEXT's fields, and the exception record's address, at either width. */
const OFFSETS = { 32: { dr6: 0x14, eflags: 0xc0, ip: 0xb8, flags: 0, address: 0x0c, all: 0x10007 },
    64: { dr6: 0x68, eflags: 0x44, ip: 0xf8, flags: 0x30, address: 0x10, all: 0x10000b } };
/** What the handler notes of each exception, a dword each. */
const NOTED = ['code', 'address', 'ip', 'TF', 'DR6'];
const NOTES = 8;

/** @param {number} value */
const dword = value=>[0, 8, 16, 24].map(shift=>(value >>> shift) & 0xff);

/** The code called, and come back from. @param {Writer} w */
const callCode = w=>{
    w.load('code');
    w.put(0xff, 0xd0); // call eax
};

/**
 * One case: `code` run by a thread, each exception noted, TF set again in all but the last of
 * `heard`, whose handler ends the thread where `ends` says so.
 *
 * @param {32 | 64} bits
 * @param {{ code: number[], heard: number, ends?: boolean, start?: (w: Writer) => void }} what
 * @returns {Promise<Record<string, number>[]>}  what was noted of each
 */
async function stepped(bits, { code, heard, ends = false, start = callCode }){
    const field = OFFSETS[bits];
    /** @param {(w: Writer) => void} answers  what the program folds into its exit code */
    const program = answers=>widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['VirtualAlloc', 'AddVectoredExceptionHandler', 'CreateThread',
            'WaitForSingleObject', 'GetThreadContext', 'ExitThread',
            'ExitProcess'], 'ntdll.dll': ['NtContinue'] },
        data: { code: 8, context: 8, record: 8, given: 8, next: 8, note: 8, heard: 8, thread: 8,
            notes: NOTES * NOTED.length * 4 },
        routines: {
            handler: { args: 1, answers: EXCEPTION_CONTINUE_EXECUTION, body: w=>{
                /** Into EAX, whole: what EAX points at, past `offset`. @param {number} offset */
                const through = offset=>w.put(...w.long ? [0x48] : [], 0x8b, 0x80,
                    ...dword(offset));
                /** @param {number} slot */
                const note = slot=>{
                    // mov edx, eax; the note's place; mov [eax+4*slot], edx
                    w.put(0x89, 0xc2);
                    w.load('next');
                    w.put(0x89, 0x50, slot * 4);
                };
                /** @param {'record' | 'given'} from @param {number} offset */
                const read = (from, offset)=>{
                    w.load(from);
                    // mov eax, [eax+offset]
                    w.put(0x8b, 0x80, ...dword(offset));
                };
                // The EXCEPTION_POINTERS: mov rax, rcx | mov eax, [esp+4].
                w.put(...w.long ? [0x48, 0x89, 0xc8] : [0x8b, 0x44, 0x24, 0x04]);
                w.keep('note');
                through(0);
                w.keep('record');
                w.load('note');
                through(w.long ? 8 : 4);
                w.keep('given');
                read('record', 0);
                w.keep('note');
                note(0);
                read('record', field.address);
                note(1);
                read('given', field.ip);
                note(2);
                read('given', field.eflags);
                w.put(0x25, ...dword(TF)); // and eax, TF
                note(3);
                read('given', field.dr6);
                w.put(0x25, ...dword(REASONS));
                note(4);
                w.add('next', NOTED.length * 4);
                w.add('heard', 1);
                w.compare('note', 0, BREAKPOINT);
                w.jump('jnz', 'stepped');
                // Past the breakpoint: add [eax+ip], 1.
                w.load('given');
                w.put(...w.long ? [0x48] : [], 0x83, 0x80, ...dword(field.ip), 1);
                w.label('stepped');
                w.compare('heard', 0, heard);
                w.jump('jz', 'last');
                w.load('given');
                w.put(0x81, 0x88, ...dword(field.eflags), ...dword(TF)); // or [eax+eflags], TF
                w.jump('jmp', 'on');
                w.label('last');
                if (ends)
                {
                    w.call('ExitThread', [0]);
                }
                w.label('on');
            } },
            thread: { args: 1, body: w=>start(w) },
        },
    }, w=>{
        w.call('VirtualAlloc', [CODE, 0x2000, 0x3000, 0x40]);
        w.keep('code');
        w.store('context', 0, CONTEXT);
        w.address('notes');
        w.keep('next');
        const bytes = [...code, 0xc3, ...Array(4).fill(0x90)];
        for (let offset = 0; offset + 4 <= bytes.length; offset += 4)
        {
            const [a, b, c, d] = bytes.slice(offset, offset + 4);
            w.storeThrough('code', offset, (a | b << 8 | c << 16 | d << 24) >>> 0);
        }
        w.call('AddVectoredExceptionHandler', [1, at('handler')]);
        w.call('CreateThread', [0, 0, at('thread'), 0, 0, 0]);
        w.keep('thread');
        w.call('WaitForSingleObject', [held('thread'), FOREVER]);
        answers(w);
        w.exit();
    });
    /** One dword of the program's as it ended. @param {string} name @param {number} [offset] */
    const word = async(name, offset = 0)=>
        (await run(program(w=>w.foldWord(name, offset)), /never/)).code;
    const count = await word('heard');
    const seen = [];
    for (let one = 0; one < Math.min(count, NOTES); one++)
    {
        /** @type {Record<string, number>} */
        const noted = {};
        for (const [k, name] of NOTED.entries())
        {
            noted[name] = await word('notes', (one * NOTED.length + k) * 4);
        }
        seen.push(noted);
    }
    return seen;
}

/** A step that ended before the instruction at `offset`. @param {number} offset */
const step = offset=>({ code: SINGLE_STEP, address: CODE + offset, ip: CODE + offset, TF: 0,
    DR6: STEPPED });

for (const bits of /** @type {const} */ ([32, 64]))
{
    // Two halves are missing: the translator's, which stops after no instruction, and the
    // handlers' context, which keeps TF and has no DR6 of a step (none at all at 64 bits).
    const options = { timeout: 120_000, todo: 'the translator runs on past a set TF' };

    test(`TF set by a POPF steps from the instruction after it, the POPF that clears it included,`
        + ` at ${bits} bits`, options, async()=>{
        const code = [0x9c, 0x58, // pushf; pop eax
            0x0d, 0, 1, 0, 0, 0x50, 0x9d, // or eax, TF; push eax; popf
            0x35, 0, 1, 0, 0, 0x50, 0x9d, 0x90]; // xor eax, TF; push eax; popf; nop
        assert.deepEqual(await stepped(bits, { code, heard: 3 }), [step(14), step(15), step(16)]);
    });

    test(`a handler that goes on from a breakpoint with TF set hears of one instruction more, at`
        + ` ${bits} bits`, options, async()=>{
        const [breakpoint, ...steps] = await stepped(bits, { code: [0xcc, 0x90, 0x90, 0x90],
            heard: 3 });
        assert.deepEqual([breakpoint.code, breakpoint.address, breakpoint.TF],
            [BREAKPOINT, CODE, 0]);
        assert.deepEqual(steps, [step(2), step(3)]);
    });

    test(`NtContinue with TF set runs one instruction, at ${bits} bits`, options, async()=>{
        const field = OFFSETS[bits];
        assert.deepEqual(await stepped(bits, { code: [0x90, 0x90, 0x90], heard: 1, ends: true,
            start: w=>{
                w.storeThrough('context', field.flags, field.all);
                w.call('GetThreadContext', [-2 >>> 0, CONTEXT]);
                w.storeThrough('context', field.ip, CODE);
                w.load('context');
                w.put(0x81, 0x88, ...dword(field.eflags), ...dword(TF)); // or [eax+eflags], TF
                w.call('NtContinue', [CONTEXT, 0]);
            } }), [step(1)]);
    });
}
