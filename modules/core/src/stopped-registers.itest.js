/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * GetThreadContext of a stopped thread answers every one of its registers as it stands: a
 * collector that looks for what a program still uses there frees what it is not told of. The
 * thread counts in memory and then in each register, whole, so that whoever stops it knows what
 * each must hold; it is stopped in its own code, in calls and in waits, its turn over at many
 * places.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';
import { createApp } from './app.js';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const INFINITE = 0xffffffff;
const ROUNDS = 400;
const RIGHT = 0x77;
/** Where the count is, past the thread's stack pointer. */
const COUNT = 0x50;
const SP = 4;
/** The registers by their numbers: where a CONTEXT has each, and those a call keeps. */
const LAYOUT = {
    32: { flags: 0, asked: 0x10007, size: 0x2cc, kept: [3, 5, 6, 7],
        registers: [0xb0, 0xac, 0xa8, 0xa4, 0xc4, 0xb4, 0xa0, 0x9c] },
    64: { flags: 0x30, asked: 0x10000b, size: 0x4d0, kept: [3, 5, 6, 7, 12, 13, 14, 15],
        registers: Array.from({ length: 16 }, (_, index)=>0x78 + index * 8) },
};

/** What a register starts from, a number no other has in either half. @param {number} index */
const tag = index=>({ low: 0x01000000 * (index + 1), high: 0x1a0 + index });

/** What the thread does between its counts. @type {Record<string, (w: Writer) => void>} */
const BETWEEN = {
    'in its own code': ()=>{},
    'in calls the guest answers': w=>w.call('GetCurrentThreadId'),
    'in calls of the host': w=>w.call('GetThreadPriority', [0xfffffffe]),
    'giving its turn up': w=>w.call('Sleep', [0]),
    'asleep': w=>w.call('Sleep', [1]),
    'in waits that run out': w=>w.call('WaitForSingleObject', [held('event'), 1]),
    'in what a call of the host called': w=>w.call('EnumSystemLocalesA', [at('called'), 1]),
};

/**
 * @param {32 | 64} bits @param {string} where
 * @param {[number, number]} [apart]  the processors of the one that stops and the one stopped
 */
function program(bits, where, apart){
    const layout = LAYOUT[bits];
    const wide = bits === 64 ? [0x48] : [];
    const counted = where === 'in its own code'
        ? layout.registers.map((_, index)=>index).filter(index=>index !== SP) : layout.kept;
    /** The prefix of an instruction on a register. @param {number} index */
    const of = index=>(bits === 64 ? [index > 7 ? 0x49 : 0x48] : []);
    const worker = (/** @type {Writer} */ w)=>{
        w.put(...wide, 0x83, 0xec, 0x70); // sub esp, 0x70
        w.put(...wide, 0x89, 0xe0); // mov eax, esp
        w.keep('sp');
        w.put(...wide, 0xc7, 0x44, 0x24, COUNT, ...u32(0)); // mov [esp + COUNT], 0
        for (const index of counted)
        {
            const { low, high } = tag(index);
            w.put(...of(index), 0xb8 | index & 7, ...u32(low), ...bits === 64 ? u32(high) : []);
        }
        w.label('again');
        w.put(...wide, 0x83, 0x44, 0x24, COUNT, 1); // add [esp + COUNT], 1
        for (const index of counted)
        {
            w.put(...of(index), 0x83, 0xc0 | index & 7, 1); // add register, 1
        }
        BETWEEN[where](w);
        w.jump('jmp', 'again');
    };
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateThread', 'SuspendThread', 'GetThreadContext',
            'ResumeThread', 'Sleep', 'CreateEventA', 'WaitForSingleObject', 'GetCurrentThreadId',
            'GetThreadPriority', 'EnumSystemLocalesA', 'SetThreadAffinityMask', 'GetCurrentThread',
            'ExitProcess'] },
        data: { self: 8, thread: 8, event: 8, sp: 8, left: u32(ROUNDS), ctx: layout.size },
        routines: { worker: { args: 1, body: worker },
            called: { args: 1, body: w=>w.call('Sleep', [1]) } },
    }, w=>{
        w.put(0xbf, ...u32(RIGHT)); // mov edi, RIGHT
        w.call('CreateEventA', [0, 0, 0, 0]);
        w.keep('event');
        w.call('CreateThread', [0, 0, at('worker'), 0, 0, 0]);
        w.keep('thread');
        if (apart)
        {
            w.call('GetCurrentThread');
            w.keep('self');
            w.call('SetThreadAffinityMask', [held('self'), apart[0]]);
            w.call('SetThreadAffinityMask', [held('thread'), apart[1]]);
        }
        w.label('starting');
        w.call('Sleep', [1]);
        w.load('sp');
        w.test();
        w.jump('jz', 'starting');
        w.label('round');
        for (const ms of [0, 1])
        {
            w.call('Sleep', [ms]);
            w.call('SuspendThread', [held('thread')]);
            w.store('ctx', layout.flags, layout.asked);
            w.call('GetThreadContext', [held('thread'), at('ctx')]);
            w.load('sp');
            w.put(...wide, 0x8b, 0x48, COUNT); // mov ecx, [eax + COUNT]
            w.put(...wide, 0x89, 0xc2); // mov edx, eax
            w.address('ctx');
            w.put(...wide, 0x89, 0xc3); // mov ebx, eax
            for (const index of counted)
            {
                const { low, high } = tag(index);
                w.put(...wide, 0x8b, 0x83, ...u32(layout.registers[index])); // mov eax, [ebx + n]
                w.put(...wide, 0xbe, ...u32(low), ...bits === 64 ? u32(high) : []); // mov esi, tag
                w.put(...wide, 0x29, 0xf0); // sub eax, esi
                w.put(...wide, 0x89, 0xce, ...wide, 0x29, 0xc6); // mov esi, ecx; sub esi, eax
                // Of this count or the one before: cmp esi, 1; jbe past.
                w.put(...wide, 0x83, 0xfe, 1);
                const wrong = [0xbf, ...u32(0x100 + index)]; // mov edi, its number
                // One of our routines keeps it on the stack, as Windows' do: looked for from the
                // stack pointer up, as a collector does. mov esi, [its stack pointer]; mov r8, tag
                const from = [...wide, 0x8b, 0xb3, ...u32(layout.registers[SP]),
                    ...bits === 64 ? [0x49, 0xb8, ...u32(low), ...u32(high)] : []];
                const less = bits === 64 ? [0x4c, 0x29, 0xc0] : [0x2d, ...u32(low)];
                const one = [...wide, 0x8b, 0x06, ...wide, 0x83, 0xc6, bits / 8, // mov eax, [esi]
                    ...less, ...wide, 0xf7, 0xd8, ...wide, 0x01, 0xc8, // ecx - (eax - tag)
                    ...wide, 0x83, 0xf8, 1, 0x77]; // cmp eax, 1; ja again
                const end = [...wide, 0x39, 0xd6, 0x73, one.length + 3]; // cmp esi, edx; jae wrong
                const look = [...end, ...one, 0x100 - end.length - one.length - 1,
                    0xeb, wrong.length]; // jmp past
                w.put(0x76, from.length + look.length + wrong.length, ...from, ...look, ...wrong);
            }
            // mov esi, edx; sub esi, [ebx + its stack pointer]; cmp esi, 0x1000; jbe past
            w.put(...wide, 0x89, 0xd6, ...wide, 0x2b, 0xb3, ...u32(layout.registers[SP]),
                ...wide, 0x81, 0xfe, ...u32(0x1000), 0x76, 5, 0xbf, ...u32(0x100 + SP));
            w.call('ResumeThread', [held('thread')]);
            w.put(0x81, 0xff, ...u32(RIGHT)); // cmp edi, RIGHT
            w.jump('jnz', 'done');
        }
        w.add('left', INFINITE);
        w.compare('left', 0, 0);
        w.jump('jnz', 'round');
        w.label('done');
        w.exit();
    });
}

/** Executors, who translates, a turn's length, the processors of the two.
 * @type {[number, 'alone' | false, number?, [number, number]?][]} */
const PLACES = [[1, false], [1, false, 7], [1, false, 1009], [2, false],
    [2, false, undefined, [1, 2]], [2, false, undefined, [2, 1]],
    [1, 'alone'], [1, 'alone', 1009], [2, 'alone', undefined, [1, 2]]];

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const where of Object.keys(BETWEEN))
    {
        for (const [cores, emitRust, quantum, apart] of PLACES)
        {
            test(`every register of a thread stopped ${where}, ${bits} bits, ${cores} executor(s),`
                + ` a turn of ${quantum ?? 'the usual'}${apart ? `, on ${apart}` : ''}`
                + `, translated by ${emitRust ? 'the Rust' : 'the JavaScript'}`,
            { timeout: 120_000 }, async t=>{
                const app = await createApp({ executable: program(bits, where, apart),
                    exitNotice: false, cpu: { cores, eager: true }, quantum,
                    cork: { config: { emitRust, worker: emitRust !== false, hotThreshold: 2 } } });
                t.after(()=>app.dispose());
                const code = (await app.run({ timeoutMs: 100_000 })) >>> 0;
                assert.equal(code, RIGHT, `register ${code - 0x100}`);
                // One that sleeps may end before its code is translated.
                if (emitRust !== false && where === 'in its own code')
                {
                    const said = JSON.stringify(await app.diagnostics());
                    const taken = said.match(/"emitters":\{"taken":\{"regions":(\d+)/)?.[1];
                    assert.ok(Number(taken) > 0, `${taken} regions`);
                }
            });
        }
    }
}
