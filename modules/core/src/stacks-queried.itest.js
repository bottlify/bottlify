/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * VirtualQuery says of any thread's stack what Windows does: memory of its own, committed,
 * PAGE_READWRITE, from its lowest byte to its top, and another's past that - of the first threads'
 * and of those whose stacks lie among the program's own blocks once there are many. A collector
 * (libgc of an old Mono) finds a stack's ends so, by PAGE_READWRITE: one answered otherwise it
 * looks through none of, and frees what only that thread holds.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const RIGHT = 0x77;
/** More than have a place of their own: the rest lie among the program's blocks. */
const THREADS = 32;
/** What is wrong of a stack, the thread's number beside it. */
const WRONG = { refused: 0x1000, protect: 0x2000, state: 0x3000, top: 0x4000, bottom: 0x5000,
    initial: 0x6000, past: 0x7000, made: 0x8000 };
/** MEMORY_BASIC_INFORMATION at either width. */
const FIELDS = {
    32: { base: 0, allocation: 4, initial: 8, size: 12, state: 16, protect: 20, all: 28 },
    64: { base: 0, allocation: 8, initial: 16, size: 24, state: 32, protect: 36, all: 48 },
};

/** @param {32 | 64} bits */
const program = bits=>{
    const fields = FIELDS[bits];
    const long = bits === 64;
    /** The prefix of an instruction on whole registers. */
    const wide = long ? [0x48] : [];
    /** mov eax, gs:[place] or fs:[place]: a word of the thread's block. @param {number} place */
    const ofBlock = place=>(long ? [0x65, 0x48, 0x8b, 0x04, 0x25, ...u32(place)]
        : [0x64, 0xa1, ...u32(place)]);
    const word = long ? 8 : 4;
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['VirtualQuery', 'CreateThread', 'GetProcessHeap', 'HeapAlloc',
            'Sleep', 'ExitProcess'] },
        data: { about: 48, here: 8, top: 8, bottom: 8, done: 8, wrong: 8, heap: 8 },
        routines: { looks: { args: 1, body: w=>{
            /** @param {number} what */
            const fails = what=>{
                w.store('wrong', 0, what);
                w.jump('jmp', 'said');
            };
            /**
             * @param {() => void} compares  leaves the zero flag set where it is right
             * @param {number} what
             */
            const right = (compares, what)=>{
                const label = `right ${what}`;
                compares();
                w.jump('jz', label);
                fails(what);
                w.label(label);
            };
            /** EAX compared with a word of `name`. @param {string} name @param {number} [offset] */
            const sameAs = (name, offset = 0)=>{
                w.put(...wide, 0x89, 0xc1); //                 mov ecx, eax
                w.address(name);
                w.put(...wide, 0x3b, 0x88, ...u32(offset)); // cmp ecx, [eax + offset]
            };
            w.put(...wide, 0x89, 0xe0); //                     mov eax, esp
            w.keep('here');
            w.put(...ofBlock(word)); //                        StackBase
            w.keep('top');
            w.put(...ofBlock(2 * word)); //                    StackLimit
            w.keep('bottom');
            w.call('VirtualQuery', [held('here'), at('about'), fields.all]);
            right(()=>w.put(0x3d, ...u32(fields.all)), WRONG.refused); //  cmp eax, its bytes
            right(()=>w.compare('about', fields.protect, 4), WRONG.protect);
            right(()=>w.compare('about', fields.state, 0x1000), WRONG.state);
            right(()=>w.compare('about', fields.initial, 4), WRONG.initial);
            // Where it ends is the stack's top, and its allocation begins at its lowest byte.
            w.address('about');
            w.put(...wide, 0x8b, 0x48, fields.size, ...wide, 0x03, 0x48, fields.base);
            w.put(...wide, 0x89, 0xc8); //                     mov eax, ecx
            right(()=>sameAs('top'), WRONG.top);
            w.load('bottom');
            right(()=>sameAs('about', fields.allocation), WRONG.bottom);
            // What begins at its top is none of it.
            w.call('VirtualQuery', [held('top'), at('about'), fields.all]);
            w.load('top');
            right(()=>sameAs('about', fields.base), WRONG.past);
            w.load('bottom');
            sameAs('about', fields.allocation);
            w.jump('jnz', 'said');
            fails(WRONG.past);
            w.label('said');
            w.store('done', 0, 1);
            w.label('stays');
            w.call('Sleep', [1000]);
            w.jump('jmp', 'stays');
        } } },
    }, w=>{
        w.call('GetProcessHeap');
        w.keep('heap');
        for (let thread = 0; thread < THREADS; thread++)
        {
            // A block of the program's own by each.
            w.call('HeapAlloc', [held('heap'), 0, 70_000]);
            w.store('done', 0, 0);
            w.call('CreateThread', [0, thread % 3 === 1 ? 0x30000 : 0, at('looks'), 0,
                thread % 3 === 1 ? 0x10000 : 0, 0]);
            w.test();
            w.jump('jz', 'none made');
            w.label(`waits ${thread}`);
            w.call('Sleep', [0]);
            w.compare('done', 0, 0);
            w.jump('jz', `waits ${thread}`);
            w.compare('wrong', 0, 0);
            w.jump('jz', `fine ${thread}`);
            w.add('wrong', thread);
            w.jump('jmp', 'ends');
            w.label(`fine ${thread}`);
        }
        w.store('wrong', 0, RIGHT);
        w.label('ends');
        w.foldWord('wrong', 0);
        w.exit();
        w.label('none made');
        w.call('ExitProcess', [WRONG.made]);
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2])
    {
        test(`each of ${THREADS} stacks is memory of its own, read and written, `
            + `${bits} bits, executors: ${cores}`, { timeout: 60_000 }, async()=>{
            const app = await createApp({ executable: program(bits), exitNotice: false,
                cpu: { cores, eager: true } });
            try
            {
                const said = (await app.run({ timeoutMs: 40_000 })) >>> 0;
                assert.equal(`0x${said.toString(16)}`, `0x${RIGHT.toString(16)}`);
            }
            finally
            {
                await app.dispose();
            }
        });
    }
}
