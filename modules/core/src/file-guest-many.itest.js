/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * More files open at once than the guest has rows for (`kernel32/file-rows.js`): a row goes from
 * one open to another over and over, and each handle still has its own file's bytes, place and
 * size.
 * Every file's bytes say whose they are. By the guest and by the host alone, all a program sees the
 * same: with a handle's number given again, to a file or to an event, and with two handles of one
 * open. And a thread that reads its one file while another takes the rows from it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, programOf, wordsOf } from '../../../tools/fixtures/file-programs.mjs';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [READ, SHARE_READ, OPEN_EXISTING] = [0x80000000, 1, 3];
const [PAGE_READWRITE, COMMIT] = [4, 0x3000];
const AREA = 0x20000000;
const JOURNAL = 'C:\\journal.bin';
const FILES = 40;
const SEEDS = 6;
const TURNS = 400;

/** A file's size, none another's. @param {number} file */
const sizeOf = file=>20_000 + file * 1236;
/** Its bytes: each word says which file it is of and where. @param {number} file */
const bytesOf = file=>new Uint8Array(Uint32Array.from({ length: Math.ceil(sizeOf(file) / 4) },
    (_, k)=>((file + 1) << 24 | k) >>> 0).buffer).slice(0, sizeOf(file));

/** @param {number} seed */
const drawsOf = seed=>{
    let state = seed * 7919 + 1;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * below);
    };
};

/** @param {number} seed */
function stepsOf(seed){
    const draw = drawsOf(seed);
    /** @type {any[]} */
    const steps = [{ call: 'VirtualAlloc', with: [AREA, 2 * 4096, COMMIT, PAGE_READWRITE],
        into: 'area' }, { call: 'GetCurrentProcess', with: [], into: 'self' }];
    /** @param {string} call @param {any[]} args */
    const told = (call, args)=>void steps.push({ call, with: args, into: 'answer' },
        { note: 'answer' });
    /** Which file each handle is of. @type {(number | null)[]} */
    const open = Array(FILES).fill(null);
    const opened = (/** @type {number} */ slot, /** @type {number} */ file)=>{
        steps.push({ call: 'CreateFileA', into: `h${slot}`,
            with: [{ text: `C:\\${file}.bin` }, READ, SHARE_READ, 0, OPEN_EXISTING, 0, 0] },
        { note: `h${slot}` });
        open[slot] = file;
    };
    const read = (/** @type {any} */ of, /** @type {number} */ count)=>{
        told('ReadFile', [of, AREA, count, { to: 'v:count' }, 0]);
        steps.push({ note: 'count' }, { sweep: 'area', at: 0, stride: 4, count: count >> 2 });
    };
    open.forEach((_, slot)=>opened(slot, slot));
    // How many are read from in turn: within the rows there are, and well past them.
    for (let turn = 0; turn < TURNS; turn++)
    {
        const among = turn % 100 < 50 ? 12 : FILES;
        const slot = draw(among);
        const of = { of: `h${slot}` };
        const file = open[slot];
        const what = draw(20);
        if (file === null)
        {
            opened(slot, draw(FILES));
        }
        else if (what < 9)
        {
            // By the host, which gives the window, and by the guest from it.
            const count = 4 + draw(40) * 4;
            read(of, count);
            read(of, count);
        }
        else if (what < 12)
        {
            told('SetFilePointer', [of, draw(sizeOf(file)) & ~3, 0, 0]);
            read(of, 32);
        }
        else if (what < 14)
        {
            told('SetFilePointer', [of, 0, 0, 1]);
        }
        else if (what < 16)
        {
            told('GetFileSize', [of, 0]);
        }
        else if (what === 16)
        {
            // Two handles of one open, one place for both.
            told('DuplicateHandle', [{ of: 'self' }, of, { of: 'self' }, { to: 'v:twin' }, 0, 0,
                2]);
            read({ of: 'twin' }, 16);
            read({ of: 'twin' }, 16);
            read(of, 16);
            for (let k = 0; k < 18; k++)
            {
                const other = draw(FILES);
                open[other] !== null && read({ of: `h${other}` }, 8);
                open[other] !== null && read({ of: `h${other}` }, 8);
            }
            read({ of: 'twin' }, 16);
            told('CloseHandle', [{ of: 'twin' }]);
            read(of, 16);
        }
        else if (what === 17)
        {
            // Its number is an event's while its row goes to others.
            read(of, 8);
            read(of, 8);
            told('CloseHandle', [of]);
            steps.push({ call: 'CreateEventA', with: [0, 1, 1, 0], into: 'event' },
                { note: 'event' });
            open[slot] = null;
            for (let k = 0; k < 18; k++)
            {
                const other = draw(FILES);
                open[other] !== null && read({ of: `h${other}` }, 8);
                open[other] !== null && read({ of: `h${other}` }, 8);
            }
            told('WaitForSingleObject', [{ of: 'event' }, 0]);
            told('ResetEvent', [{ of: 'event' }]);
            told('WaitForSingleObject', [{ of: 'event' }, 0]);
            told('CloseHandle', [{ of: 'event' }]);
        }
        else
        {
            told('CloseHandle', [of]);
            opened(slot, draw(FILES));
        }
    }
    return steps;
}

const filesBundle = ()=>countedBundle(Object.fromEntries(
    Array.from({ length: FILES }, (_, file)=>[`${file}.bin`, bytesOf(file)])));

/** @param {Uint8Array} executable @param {boolean} guest @param {number} cores */
async function run(executable, guest, cores){
    const { bundle, cleanup } = await filesBundle();
    const app = await createApp({ executable, bundle, exitNotice: false, cpu: { cores },
        ...guest ? {} : { win32: { handleWords: false } } });
    try
    {
        await app.run({ timeoutMs: 60_000 });
        return { words: wordsOf(await app.files.read(JOURNAL)),
            reads: Number(/ of (\d+)/.exec(JSON.stringify(await app.diagnostics('win32')))?.[1]
                ?? 0) };
    }
    finally
    {
        await app.dispose();
        await cleanup();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2])
    {
        test(`forty open files keep their own bytes, places and sizes, ${bits} bits, ${cores}`
            + ' executors', { timeout: 300_000 }, async()=>{
            const came = { guest: 0, host: 0 };
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                const executable = programOf(bits, stepsOf(seed));
                const guest = await run(executable, true, cores);
                const host = await run(executable, false, cores);
                assert.ok(guest.words && host.words, `seed ${seed}: it ran to its end`);
                const word = guest.words.findIndex((one, k)=>one !== host.words?.[k]);
                assert.equal(word, -1, `seed ${seed}: word ${word} of ${host.words.length}: 0x${
                    guest.words[word]?.toString(16)} by the guest, 0x${
                    host.words[word]?.toString(16)} by the host`);
                came.guest += guest.reads;
                came.host += host.reads;
            }
            assert.ok(came.host - came.guest > came.host / 10,
                `${came.guest} reads of ${came.host} came to the host: the guest answers the rest`);
        });
    }
}

const OTHERS = 24;
const LOOKS = 200_000;

/**
 * A thread moves its file's pointer to the start and reads it, over and over, counting what is
 * not its file's first word, while the main one reads the others by turns, each taking a row.
 *
 * @param {32 | 64} bits
 */
const racing = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'SetFilePointer', 'CreateThread',
        'WaitForSingleObject', 'ExitProcess'] },
    data: { thread: 8, wrong: 8, left: 8, into: 64, got: 8, other: 64, count: 8,
        ...Object.fromEntries(Array.from({ length: OTHERS + 1 }, (_, k)=>[`f${k}`, 8])) },
    text: Object.fromEntries(Array.from({ length: OTHERS + 1 }, (_, k)=>
        [`n${k}`, `C:\\${k}.bin`])),
    routines: { reads: { args: 1, body: w=>{
        w.label('again');
        w.call('SetFilePointer', [held('f0'), 0, 0, 0]);
        w.call('ReadFile', [held('f0'), at('into'), 16, at('got'), 0]);
        w.compare('into', 0, 1 << 24);
        w.jump('jz', 'its');
        w.add('wrong', 1);
        w.label('its');
        w.add('left', -1);
        w.jump('jnz', 'again');
    } } },
}, w=>{
    for (let k = 0; k <= OTHERS; k++)
    {
        w.call('CreateFileA', [at(`n${k}`), READ, SHARE_READ, 0, OPEN_EXISTING, 0, 0]);
        w.keep(`f${k}`);
    }
    w.store('left', 0, LOOKS);
    w.call('CreateThread', [0, 0, at('reads'), 0, 0, 0]);
    w.keep('thread');
    w.label('turn');
    for (let k = 1; k <= OTHERS; k++)
    {
        w.call('SetFilePointer', [held(`f${k}`), 0, 0, 0]);
        w.call('ReadFile', [held(`f${k}`), at('other'), 16, at('count'), 0]);
        w.call('ReadFile', [held(`f${k}`), at('other'), 16, at('count'), 0]);
        w.compare('other', 0, (k + 1) << 24 | 4);
        w.jump('jz', `right${k}`);
        w.add('wrong', 0x10000);
        w.label(`right${k}`);
    }
    w.call('WaitForSingleObject', [held('thread'), 0]);
    w.test();
    w.jump('jnz', 'turn');
    w.foldWord('wrong', 0);
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2, 4])
    {
        test(`a file read while another thread takes its row stays its own, ${bits} bits, ${cores}`
            + ' executors', { timeout: 120_000 }, async()=>{
            const { bundle, cleanup } = await filesBundle();
            const app = await createApp({ executable: racing(bits), bundle, exitNotice: false,
                cpu: { cores } });
            try
            {
                assert.equal(await app.run({ timeoutMs: 100_000 }), 0,
                    'reads of its bytes not its own; past 0x10000, of the others\'');
            }
            finally
            {
                await app.dispose();
                await cleanup();
            }
        });
    }
}
