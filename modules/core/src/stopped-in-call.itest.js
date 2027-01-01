/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a call was given is there to be found while its thread waits in it: in the registers
 * GetThreadContext tells of the stopped thread, or on its stack from the stack pointer it names
 * up. A collector that looks for what a program uses there frees a buffer only ReadFile was given
 * otherwise. And the context read, put back as it was, changes nothing: the call answers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */

const SP = 4;
/** Where a CONTEXT has each register, by their numbers. */
const LAYOUT = {
    32: { flags: 0, asked: 0x10007, size: 0x2cc,
        registers: [0xb0, 0xac, 0xa8, 0xa4, 0xc4, 0xb4, 0xa0, 0x9c] },
    64: { flags: 0x30, asked: 0x10000b, size: 0x4d0,
        registers: Array.from({ length: 16 }, (_, index)=>0x78 + index * 8) },
};
/** Arguments no other value of the program's is like. */
const MS = 0x1234568;
const BYTES = 0x12344;
const RIGHT = 0x77;

/**
 * The calls: what each is given that is looked for, and how it is ended, if it is, with its answer.
 * @type {Record<string, { make: (w: Writer) => void, given: (number | string)[],
 *     end?: (w: Writer) => void, answers?: number }>}
 */
const CALLS = {
    'WaitForSingleObject': { make: w=>w.call('WaitForSingleObject', [held('event'), MS]),
        given: [MS], end: w=>w.call('SetEvent', [held('event')]), answers: 0 },
    'SleepEx': { make: w=>w.call('SleepEx', [MS, 1]), given: [MS] },
    'WaitForMultipleObjects': { make: w=>w.call('WaitForMultipleObjects',
        [1, at('event'), 0, MS]), given: ['event', MS],
    end: w=>w.call('SetEvent', [held('event')]), answers: 0 },
    'ReadFile of an empty pipe': { make: w=>w.call('ReadFile',
        [held('from'), at('buffer'), BYTES, at('got'), 0]), given: ['buffer', BYTES, 'got'],
    end: w=>w.call('WriteFile', [held('to'), at('text'), 4, at('wrote'), 0]), answers: 1 },
    // Answered by the host later, which is another wait than the kernel's (`awaitingHost`).
    'accept': { make: w=>w.call('accept', [held('socket'), at('buffer'), at('got')]),
        given: ['buffer', 'got'] },
};

/** @param {32 | 64} bits @param {string} name */
function program(bits, name){
    const { make, given, end, answers } = CALLS[name];
    const layout = LAYOUT[bits];
    const wide = bits === 64 ? [0x48] : [];
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateThread', 'SuspendThread', 'GetThreadContext',
            'SetThreadContext', 'ResumeThread', 'Sleep', 'SleepEx', 'CreateEventA', 'SetEvent',
            'WaitForSingleObject', 'WaitForMultipleObjects', 'CreatePipe', 'ReadFile', 'WriteFile',
            'ExitProcess'], 'WS2_32.dll': ['WSAStartup', 'socket', 'bind', 'listen', 'accept'] },
        // An address of its own machine, any port: AF_INET, 0, 127.0.0.1.
        data: { started: 0x200, socket: 8, name: [2, 0, 0, 0, 127, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0],
            event: 8, thread: 8, from: 8, to: 8, buffer: BYTES, got: 8, wrote: 8, top: 8,
            context: layout.size + 16, answer: 8, text: [1, 2, 3, 4] },
        routines: { waits: { args: 1, body: w=>{
            w.put(...wide, 0x89, 0xe0); // mov eax, esp
            w.keep('top');
            make(w);
            w.keep('answer');
        } } },
    }, w=>{
        /** @param {number} code */
        const fails = code=>w.call('ExitProcess', [code]);
        w.call('CreateEventA', [0, 0, 0, 0]);
        w.keep('event');
        w.call('CreatePipe', [at('from'), at('to'), 0, 0]);
        if (name === 'accept')
        {
            w.call('WSAStartup', [0x202, at('started')]);
            w.call('socket', [2, 1, 6]);
            w.keep('socket');
            w.call('bind', [held('socket'), at('name'), 16]);
            w.call('listen', [held('socket'), 1]);
        }
        w.call('CreateThread', [0, 0, at('waits'), 0, 0, 0]);
        w.keep('thread');
        w.label('starting');
        w.call('Sleep', [20]);
        w.load('top');
        w.test();
        w.jump('jz', 'starting');
        w.call('SuspendThread', [held('thread')]);
        w.store('context', layout.flags, layout.asked);
        w.call('GetThreadContext', [held('thread'), at('context')]);
        for (const [index, one] of given.entries())
        {
            if (typeof one === 'number')
            {
                w.put(0xba, ...u32(one)); // mov edx, one
            }
            else
            {
                w.address(one);
                w.put(0x89, 0xc2); // mov edx, eax
            }
            w.address('context');
            w.put(...wide, 0x89, 0xc3); // mov ebx, eax
            for (const register of layout.registers)
            {
                w.put(0x39, 0x93, ...u32(register)); // cmp [ebx + register], edx
                w.jump('jz', `found-${index}`);
            }
            // From the stack pointer it names to where the thread's own was before the call.
            w.put(...wide, 0x8b, 0xb3, ...u32(layout.registers[SP])); // mov esi, [ebx + sp]
            w.load('top');
            w.put(...wide, 0x89, 0xc1); // mov ecx, eax
            w.label(`look-${index}`);
            w.put(...wide, 0x39, 0xce, 0x0f, 0x92, 0xc0, 0x0f, 0xb6, 0xc0); // esi < ecx, in eax
            w.test();
            w.jump('jz', `lost-${index}`);
            w.put(0x39, 0x16); // cmp [esi], edx
            w.jump('jz', `found-${index}`);
            w.put(...wide, 0x83, 0xc6, 4); // add esi, 4
            w.jump('jmp', `look-${index}`);
            w.label(`lost-${index}`);
            fails(0x100 + index);
            w.label(`found-${index}`);
        }
        if (end !== undefined)
        {
            w.call('SetThreadContext', [held('thread'), at('context')]);
            w.store('answer', 0, 0x5555);
            w.call('ResumeThread', [held('thread')]);
            end(w);
            w.call('WaitForSingleObject', [held('thread'), 5000]);
            w.test();
            w.jump('jz', 'ended');
            fails(0x200);
            w.label('ended');
            w.compare('answer', 0, /** @type {number} */ (answers));
            w.jump('jz', 'answered');
            fails(0x300);
            w.label('answered');
        }
        w.call('ExitProcess', [RIGHT]);
    });
}

const WHAT = (/** @type {number} */ code)=>({ 1: 'an argument is not seen: number',
    2: 'the call never ended', 3: 'it answered wrong' })[code >> 8] ?? 'the code';

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const name of Object.keys(CALLS))
    {
        for (const cores of [1, 2])
        {
            test(`what ${name} was given is seen of its thread: ${bits} bits, executors: ${cores}`,
                { timeout: 60_000 }, async()=>{
                    const app = await createApp({ executable: program(bits, name),
                        exitNotice: false, cpu: { cores, eager: true } });
                    try
                    {
                        const code = (await app.run({ timeoutMs: 50_000 })) >>> 0;
                        assert.equal(code, RIGHT, `${WHAT(code)} ${code & 0xff}`);
                    }
                    finally
                    {
                        await app.dispose();
                    }
                });
        }
    }
}
