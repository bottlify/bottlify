/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What each C runtime keeps for a thread, in a running program of either width: a second thread
 * cuts a string, draws numbers and fails nothing while the first is in the middle of its own, and
 * none of it crosses into the host. errno is the one the host's own functions set.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const INFINITE = 0xffffffff;
const ERANGE = 34;

/** What srand and rand give. @param {number} seed @param {number} count */
const drawn = (seed, count)=>Array.from({ length: count }, ()=>{
    seed = (Math.imul(seed, 214013) + 2531011) >>> 0;
    return seed >>> 16 & 0x7fff;
});

/** @param {32 | 64} bits @param {string} library */
const program = (bits, library)=>{
    /** A call of the library's, its answer printed by msvcrt.dll's. */
    const said = (/** @type {any} */ w, /** @type {string} */ name, /** @type {any[]} */ args,
        /** @type {string} */ format, /** @type {string} */ kept)=>
    {
        w.call(name, args);
        w.keep(kept);
        w.call('printf', [at(format), held(kept)]);
    };
    /** What errno holds. */
    const errno = (/** @type {any} */ w, /** @type {string} */ kept)=>{
        w.call('_errno');
        w.keep(kept);
        w.load(kept);
        w.put(0x8b, 0x00); // mov eax, [eax] / [rax]
        w.keep(kept);
        w.call('printf', [at('number'), held(kept)]);
    };
    return widthProgram(bits, {
        imports: { 'msvcrt.dll': ['printf'],
            [library]: ['srand', 'rand', 'strtok', '_errno', 'strtol',
                ...library === 'msvcrt.dll' ? ['printf'] : []],
            'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'ExitProcess'] },
        data: { mine: 8, theirs: 8, thread: 8 },
        text: { first: 'one two three', second: 'un deux', space: ' ', word: '%s ',
            number: '%d ', far: '99999999999' },
        routines: { other: { args: 1, body: w=>{
            // A cdecl call's arguments stay in 32 bits: the stack is put back at the end.
            w.put(...bits === 32 ? [0x55, 0x89, 0xe5] : []); // push ebp; mov ebp, esp
            said(w, 'strtok', [at('second'), at('space')], 'word', 'theirs');
            said(w, 'rand', [], 'number', 'theirs');
            errno(w, 'theirs');
            said(w, 'strtok', [0, at('space')], 'word', 'theirs');
            w.put(...bits === 32 ? [0xc9] : []); // leave
        } } },
    }, w=>{
        w.call('srand', [7]);
        said(w, 'rand', [], 'number', 'mine');
        said(w, 'strtok', [at('first'), at('space')], 'word', 'mine');
        errno(w, 'mine');
        w.call('strtol', [at('far'), 0, 10]);
        w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
        w.keep('thread');
        w.call('WaitForSingleObject', [held('thread'), INFINITE]);
        said(w, 'strtok', [0, at('space')], 'word', 'mine');
        errno(w, 'mine');
        said(w, 'rand', [], 'number', 'mine');
        said(w, 'strtok', [0, at('space')], 'word', 'mine');
        w.exit();
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const library of ['msvcrt.dll', 'MSVCR71.dll', 'CRTDLL.dll', 'MSVCR80.dll',
        'MSVCR90.dll', 'MSVCR120.dll', 'ucrtbase.dll'])
    {
        // The two before the 64-bit Windows are of no 64-bit program's.
        if (bits === 64 && ['MSVCR71.dll', 'CRTDLL.dll'].includes(library))
        {
            continue;
        }
        test(`two threads' strtok, rand and errno are each their own: ${library}, ${bits} bits`,
            { timeout: 60_000 }, async t=>{
                const app = await createApp({ executable: program(bits, library),
                    windows: 'win10', exitNotice: false });
                t.after(()=>app.dispose());
                let said = '';
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                    said += text;
                });
                await app.run({ timeoutMs: 50_000 });
                const [first, next] = drawn(7, 2);
                assert.equal(said.trim(), `${first} one 0 un ${drawn(1, 1)[0]} 0 deux two ${
                    ERANGE} ${next} three`);
                const bridge = /** @type {any[]} */ (await app.debug.tables())
                    .find(layer=>layer.name === 'bridge');
                const crossed = (bridge?.metrics?.byFunction ?? []).map((/** @type {string} */ line)=>
                    line.split(' ')[0]);
                assert.ok(crossed.some((/** @type {string} */ name)=>/printf/.test(name)),
                    'the calls that cross are counted');
                assert.deepEqual(crossed.filter((/** @type {string} */ name)=>
                    /strtok|rand|_errno/.test(name)), [], 'none of these is the host\'s');
            });
    }
}
