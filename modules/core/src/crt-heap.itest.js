/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime's heap calls in a whole process: which of them the guest's own code answers, what
 * a report says of those that came to the host, and two threads on two executors that take long
 * blocks off one heap's shelves, each block one's alone.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, u32, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const TIMES = 100;

/** A program that makes, grows and frees a block of `size`, and one of zeros, over and over.
 * @param {32 | 64} bits @param {number} size */
const program = (bits, size)=>widthProgram(bits, {
    imports: { 'msvcrt.dll': ['malloc', 'free', 'calloc', 'realloc'],
        'KERNEL32.dll': ['ExitProcess'] },
    data: { block: 8, left: 8 },
}, w=>{
    w.store('left', 0, TIMES);
    w.label('again');
    w.call('malloc', [size]);
    w.keep('block');
    w.call('realloc', [held('block'), size + 8]);
    w.keep('block');
    w.call('free', [held('block')]);
    w.call('calloc', [1, size]);
    w.keep('block');
    w.call('free', [held('block')]);
    w.add('left', -1);
    w.compare('left', 0, 0);
    w.jump('jnz', 'again');
    w.exit();
});

/** What the report says of each call: its kinds and how many.
 * @param {32 | 64} bits @param {number} size @returns {Promise<Record<string, string>>} */
async function handed(bits, size){
    const app = await createApp({ executable: program(bits, size), windows: 'win7',
        exitNotice: false });
    try
    {
        await app.run({ timeoutMs: 60_000 });
        const { heapHanded } = /** @type {any[]} */ (await app.diagnostics('win32'))
            .find(layer=>layer.name === 'win32').metrics;
        return Object.fromEntries(Object.entries(heapHanded).map(([call, line])=>
            [call, line.replace(/ in [^;]*/g, '')]));
    }
    finally
    {
        await app.dispose();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: a report says why each of malloc's calls came to the host`, async()=>{
        const small = await handed(bits, 24);
        assert.equal(small.malloc, 'cache empty or full 1', 'the first alone finds no cell');
        assert.equal(small.calloc, undefined);
        assert.equal(small['free of C'], undefined);
        assert.ok(small['realloc of C'] === undefined
            || small['realloc of C'] === 'past its cell 1', 'a cell moves to a larger by itself');
        // A block past the cells is taken off its shelf again from the second time on.
        for (const [size, kind] of /** @type {const} */ ([[5000, 'to 16 KB'],
            [70_000, 'to 1 MB']]))
        {
            const long = await handed(bits, size);
            assert.equal(long.malloc, `${kind} 1`);
            assert.equal(long.calloc, undefined);
            assert.equal(long['free of C'], undefined);
        }
        const past = await handed(bits, 0x100001);
        assert.equal(past.malloc, `over 1 MB ${TIMES}`);
        assert.equal(past.calloc, `over 1 MB ${TIMES}`);
        assert.equal(past['realloc of C'], `over 1 MB ${TIMES}`);
        assert.equal(past['free of C'], `over 1 MB ${2 * TIMES}`);
    });
}

const ROUNDS = 4000;
const LONG = 5000;
const JOURNAL = 'C:\\journal.bin';
/** Two threads that each take two long blocks, fill them with a byte of their own, find them as
 * they left them and free them. @param {32 | 64} bits */
const twoThreads = bits=>{
    /** @param {any} w @param {'mine' | 'its'} who @param {'mine' | 'its'} other
     * @param {number} byte */
    const turns = (w, who, other, byte)=>{
        const [one, two] = [`${who}One`, `${who}Two`];
        w.call('memset', [at(`${who}Bytes`), byte, LONG]);
        w.label(who);
        for (const block of [one, two])
        {
            w.call('malloc', [LONG]);
            w.keep(block);
            w.call('memset', [held(block), byte, LONG]);
        }
        for (const block of [one, two])
        {
            w.call('memcmp', [held(block), at(`${who}Bytes`), LONG]);
            w.test();
            w.jump('jz', `${block}Whole`);
            w.add(`${who}Bad`, 1);
            w.label(`${block}Whole`);
            w.call('free', [held(block)]);
        }
        // Half way, where the other is.
        w.compare(`${who}Left`, 0, ROUNDS / 2);
        w.jump('jnz', `${who}Goes`);
        w.copy(`${other}Left`, 0, `${who}Met`);
        w.label(`${who}Goes`);
        w.add(`${who}Left`, -1);
        w.compare(`${who}Left`, 0, 0);
        w.jump('jnz', who);
    };
    return widthProgram(bits, {
        imports: { 'msvcrt.dll': ['malloc', 'free', 'memset', 'memcmp'],
            'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'CreateFileA', 'WriteFile',
                'ExitProcess'] },
        data: { thread: 8, out: 8, done: 8, mineOne: 8, mineTwo: 8, itsOne: 8, itsTwo: 8,
            mineBytes: LONG, itsBytes: LONG, mineBad: 8, itsBad: 8, mineMet: 8, itsMet: 8,
            mineLeft: [...u32(ROUNDS), 0, 0, 0, 0], itsLeft: [...u32(ROUNDS), 0, 0, 0, 0] },
        text: { journal: JOURNAL },
        routines: { other: { args: 1, body: w=>{
            w.put(...bits === 32 ? [0x55, 0x89, 0xe5] : []); // push ebp; mov ebp, esp
            turns(w, 'its', 'mine', 0x22);
            w.put(...bits === 32 ? [0xc9] : []); // leave
        } } },
    }, w=>{
        w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
        w.keep('thread');
        turns(w, 'mine', 'its', 0x11);
        w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        w.call('CreateFileA', [at('journal'), 0x40000000, 0, 0, 2, 0, 0]);
        w.keep('out');
        for (const word of ['mineBad', 'itsBad', 'mineMet', 'itsMet'])
        {
            w.call('WriteFile', [held('out'), at(word), 4, at('done'), 0]);
        }
        w.exit();
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`${bits} bits: two threads on two executors share one heap's shelves, each block one's`,
        { timeout: 120_000 }, async()=>{
            let together = 0;
            // On a busy machine one thread may be through before the other begins.
            for (let turn = 0; turn < 10 && together < 2; turn++)
            {
                const app = await createApp({ executable: twoThreads(bits), windows: 'win7',
                    exitNotice: false, cpu: { cores: 2, eager: true } });
                try
                {
                    await app.run({ timeoutMs: 50_000 });
                    const view = new DataView((await app.files.read(JOURNAL)).slice().buffer);
                    const [mineBad, itsBad, ...met] = [0, 4, 8, 12].map(from=>
                        view.getUint32(from, true));
                    assert.deepEqual([mineBad, itsBad], [0, 0], 'bytes another wrote');
                    together += met.some(left=>left > 0 && left < ROUNDS) ? 1 : 0;
                    const { heapHanded } = /** @type {any[]} */ (await app.diagnostics('win32'))
                        .find(layer=>layer.name === 'win32').metrics;
                    const came = [...Object.values(heapHanded).join(' ')
                        .matchAll(/to 16 KB (\d+)/g)].reduce((sum, [, many])=>sum + Number(many), 0);
                    assert.ok(came < ROUNDS / 10, `${came} of ${ROUNDS * 8} came to the host`);
                }
                finally
                {
                    await app.dispose();
                }
            }
            assert.equal(together, 2, 'both at once');
        });
}

const SHELVED = [5000, 9000, 20_000, 70_000, 200_000, 500_000, 0x100000];
/** A program that frees blocks of every kind, or makes none of them, and then takes megabytes
 * until it is refused: how many it had is its exit code.
 * @param {32 | 64} bits @param {boolean} shelves @param {'malloc' | 'VirtualAlloc'} by */
const toTheLimit = (bits, shelves, by)=>widthProgram(bits, {
    imports: { 'msvcrt.dll': ['malloc', 'free'], 'KERNEL32.dll': ['VirtualAlloc', 'ExitProcess'] },
    data: { had: 8, blocks: SHELVED.length * 4 * 8 },
}, w=>{
    const places = SHELVED.flatMap((size, kind)=>[0, 1, 2, 3].map(one=>({ size,
        at: (kind * 4 + one) * 8 })));
    for (const { size, at: place } of shelves ? places : [])
    {
        w.call('malloc', [size]);
        w.keep('blocks', place);
    }
    for (const { at: place } of shelves ? places : [])
    {
        w.put(...w.long ? [0x48] : [], 0x31, 0xc0); // xor eax, eax
        w.address('blocks');
        // mov eax, [eax + place]
        w.put(...w.long ? [0x48] : [], 0x8b, 0x80, ...u32(place));
        w.keep('had');
        w.call('free', [held('had')]);
    }
    w.store('had', 0, 0);
    w.label('more');
    w.call(by, by === 'malloc' ? [0x100001] : [0, 0x100000, 0x3000, 4]);
    w.put(...w.long ? [0x48] : [], 0x85, 0xc0); // test eax, eax
    w.jump('jz', 'none');
    w.add('had', 1);
    w.jump('jmp', 'more');
    w.label('none');
    w.foldWord('had');
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const by of /** @type {const} */ (['malloc', 'VirtualAlloc']))
    {
        test(`${bits} bits: a bottle near its end has the shelves' memory before ${by} is refused`,
            { timeout: 120_000 }, async()=>{
                /** @param {boolean} shelves */
                const had = async shelves=>{
                    const app = await createApp({ executable: toTheLimit(bits, shelves, by),
                        memorySize: 128 << 20, pageFile: false, exitNotice: false });
                    try
                    {
                        return await app.run({ timeoutMs: 60_000 });
                    }
                    finally
                    {
                        await app.dispose();
                    }
                };
                const [without, after] = [await had(false), await had(true)];
                assert.ok(without > 40, `${without} without any`);
                assert.ok(after >= without - 1, `${after} of ${without}`);
            });
    }
}
