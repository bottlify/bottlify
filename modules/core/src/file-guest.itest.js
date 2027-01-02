/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The files the guest reads by itself (`kernel32/file-guest.js`) against the host alone: seeded
 * programs of either width down both roads, compared by all a program can see - each answer, the
 * last error, the counts and the buffers. What ends a window is in them: a writer of the file, a
 * cut, a mapping, a lock, a handle closed and its number given again, a duplicate, a buffer that
 * reaches a closed page. And more files open at once than there are rows, read by turns.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, patterned, programOf, wordsOf }
    from '../../../tools/fixtures/file-programs.mjs';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [READ, WRITE] = [0x80000000, 0x40000000];
const [PAGE_NOACCESS, PAGE_READWRITE, COMMIT] = [1, 4, 0x3000];
/** Four pages the reads go to, the last of them closed. */
const AREA = 0x20000000;
const OPEN_BYTES = 0x3000;
const SIZES = { 'a.bin': 400_000, 'b.bin': 40_001, 'c.bin': 7 };
const JOURNAL = 'C:\\journal.bin';
const SEEDS = 24;

/** @param {number} seed */
const drawsOf = seed=>{
    let state = seed * 7919 + 1;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * below);
    };
};

/**
 * @param {number} seed @param {32 | 64} bits
 * @returns {{ steps: any[], reads: number }}
 */
function stepsOf(seed, bits){
    const draw = drawsOf(seed);
    /** @type {any[]} */
    const steps = [];
    const text = (/** @type {string} */ name)=>({ text: `C:\\${name}` });
    /** @param {string} call @param {any[]} args */
    const told = (call, args)=>{
        steps.push({ call: 'SetLastError', with: [123] }, { call, with: args, into: 'answer' },
            { note: 'answer' }, { call: 'GetLastError', with: [], into: 'error' },
            { note: 'error' });
    };
    /** The handles by name: which file, null for none. @type {Record<string, string | null>} */
    const open = { h0: null, h1: null, h2: null, w: null, twin: null };
    const names = Object.keys(SIZES);
    /** Those that let no writer in. @type {Set<string>} */
    const alone = new Set();
    const opened = (/** @type {string} */ handle, /** @type {string} */ name)=>{
        const writes = handle === 'w';
        const shared = writes || draw(4) > 0;
        shared ? alone.delete(handle) : alone.add(handle);
        // Mostly as fopen has it, writers let in.
        steps.push({ call: 'CreateFileA', with: [text(name), writes ? WRITE + READ : READ,
            shared ? 3 : 1, 0, 3, 0, 0], into: handle }, { note: handle });
        open[handle] = name;
    };
    const closed = (/** @type {string} */ handle)=>{
        told('CloseHandle', [{ of: handle }]);
        open[handle] = null;
    };
    steps.push({ call: 'VirtualAlloc', with: [AREA, 4 * 4096, COMMIT, PAGE_READWRITE],
        into: 'area' },
    { call: 'VirtualProtect', with: [AREA + OPEN_BYTES, 4096, PAGE_NOACCESS, { to: 'v:old' }] });
    steps.push({ call: 'GetCurrentProcess', with: [], into: 'self' });
    opened('h0', 'a.bin');
    opened('h1', draw(2) ? 'a.bin' : 'b.bin');
    let reads = 0;
    for (let turn = 0; turn < 90; turn++)
    {
        const live = Object.keys(open).filter(one=>open[one] !== null);
        const handle = live[draw(live.length)] ?? 'h0';
        const of = { of: handle };
        const what = draw(50);
        if (what < 18)
        {
            const count = [1, 4, 4, 12, 64, 500, 500, 4096, 9000, 20_000, 0][draw(11)];
            // Now and then up to the closed page, or into it.
            const to = draw(12) === 0 ? AREA + OPEN_BYTES - draw(3) * 4 : AREA + draw(64) * 4;
            const fits = Math.min(count, AREA + OPEN_BYTES - to);
            reads++;
            told('ReadFile', [of, to, count, { to: 'v:count' }, 0]);
            steps.push({ note: 'count' });
            fits > 3 && steps.push({ sweep: 'area', at: to - AREA, stride: 4, count: fits >> 2 });
        }
        else if (what < 27)
        {
            const size = SIZES[/** @type {keyof typeof SIZES} */ (open[handle] ?? 'a.bin')];
            const method = draw(3);
            const by = method === 0 ? [0, draw(size), draw(size + 40), 4, -5][draw(5)]
                : method === 1 ? [0, 0, -draw(300), draw(300), -draw(size), draw(size)][draw(6)]
                    : [0, -draw(size), -draw(200), 7, -size - 1][draw(5)];
            if (draw(3) === 0)
            {
                // An int answered, which a 64-bit caller finds sign-extended.
                steps.push({ call: 'MulDiv', with: [by >>> 0, 1, 1], into: 'by' });
                told('SetFilePointerEx', bits === 64 ? [of, { of: 'by' }, { to: 'v:moved' }, method]
                    : [of, by >>> 0, by < 0 ? 0xffffffff : 0, { to: 'v:moved' }, method]);
                steps.push({ note: 'moved' });
            }
            else
            {
                told('SetFilePointer', [of, by >>> 0, 0, method]);
            }
        }
        else if (what < 30)
        {
            told(...draw(2) ? /** @type {[string, any[]]} */ (['GetFileSize', [of, draw(2) ? 0
                : { to: 'v:high' }]]) : /** @type {[string, any[]]} */ (['GetFileSizeEx',
                [of, { to: 'v:high' }]]));
            steps.push({ note: 'high' });
        }
        else if (what === 30)
        {
            told('GetFileType', [of]);
        }
        else if (what < 33)
        {
            const free = ['h0', 'h1', 'h2'].filter(one=>open[one] === null)[0];
            free ? opened(free, names[draw(3)]) : closed(['h0', 'h1', 'h2'][draw(3)]);
        }
        else if (what < 36)
        {
            if (open.w === null)
            {
                opened('w', names[draw(2)]);
            }
            else if (draw(3) > 0)
            {
                told('SetFilePointer', [{ of: 'w' }, draw(30_000) * 4, 0, 0]);
                told('WriteFile', [{ of: 'w' }, AREA, 4 + draw(2000), { to: 'v:count' }, 0]);
                draw(4) === 0 && told('SetEndOfFile', [{ of: 'w' }]);
            }
            else
            {
                closed('w');
            }
        }
        else if (what === 36)
        {
            if (open.twin === null)
            {
                told('DuplicateHandle', [{ of: 'self' }, of, { of: 'self' }, { to: 'v:twin' }, 0, 0,
                    2]);
                open.twin = open[handle];
            }
            else
            {
                closed('twin');
            }
        }
        else if (what === 37)
        {
            told('LockFile', [of, draw(1000), 0, 16, 0]);
        }
        else if (what === 38)
        {
            told('WaitForSingleObject', [of, 0]);
        }
        else if (what === 39)
        {
            told('FlushFileBuffers', [of]);
        }
        else if (what > 45)
        {
            // An archive's entry: its head, then what it holds by pieces of ten thousand or so.
            const from = draw(SIZES[/** @type {keyof typeof SIZES} */ (open[handle] ?? 'a.bin')]);
            const piece = 7000 + draw(5000);
            // Of what is there by now, the last size, and mostly of none.
            draw(4) && told('GetFileSize', [of, { to: 'v:high' }]);
            told('SetFilePointer', [of, from, draw(3) ? 0 : { to: 'v:high' }, 0]);
            steps.push({ note: 'high' });
            for (const count of [30, ...Array(2 + draw(9)).fill(piece)])
            {
                reads++;
                told('ReadFile', [of, AREA, count, { to: 'v:count' }, 0]);
                steps.push({ note: 'count' },
                    { sweep: 'area', at: 0, stride: 16, count: Math.ceil(count / 16) });
                count === 30 && told('SetFilePointer', [of, draw(40), 0, 1]);
            }
        }
        else if (open.w === null)
        {
            // Read, written at that place by a call or through a mapping, and read again there,
            // with the writer gone or still there.
            const name = names[draw(2)];
            const place = draw(9000) * 4;
            const reader = ['h0', 'h1', 'h2'].find(one=>open[one] === name);
            if (reader === undefined || Object.keys(open).some(one=>open[one] === name
                && (alone.has(one) || one === 'twin')))
            {
                continue;
            }
            const look = ()=>{
                told('SetFilePointer', [{ of: reader }, place, 0, 0]);
                told('ReadFile', [{ of: reader }, AREA, 64, { to: 'v:count' }, 0]);
                steps.push({ note: 'count' }, { sweep: 'area', at: 0, stride: 4, count: 16 });
            };
            look();
            opened('w', name);
            look();
            if (draw(2))
            {
                steps.push({ poke: 'area', at: 256, value: draw(2 ** 31) });
                told('SetFilePointer', [{ of: 'w' }, place + draw(8) * 4, 0, 0]);
                told('WriteFile', [{ of: 'w' }, AREA + 256, 4, { to: 'v:count' }, 0]);
            }
            else
            {
                steps.push({ call: 'CreateFileMappingA', into: 'map',
                    with: [{ of: 'w' }, 0, PAGE_READWRITE, 0, 0, 0] },
                { call: 'MapViewOfFile', with: [{ of: 'map' }, 2, 0, 0, 0], into: 'view' },
                { poke: 'view', at: place + draw(8) * 4, value: draw(2 ** 31) });
                look();
                steps.push({ call: 'UnmapViewOfFile', with: [{ of: 'view' }] },
                    { call: 'CloseHandle', with: [{ of: 'map' }] });
            }
            draw(2) && look();
            closed('w');
            // By the host, which gives the window, and by the guest from it.
            look();
            look();
        }
    }
    return { steps, reads };
}

/** The step a word of the journal is of, and the calls before it.
 * @param {any[]} steps @param {number} word */
function notedBy(steps, word){
    let noted = -1;
    const step = steps.findIndex(one=>('call' in one || 'poke' in one ? false : ++noted === word));
    return steps.slice(Math.max(0, step - 14), step + 1).filter(one=>one.call !== 'SetLastError'
        && one.call !== 'GetLastError');
}

/** An archive's entries read as a game reads them: the head, a seek past the name, the pieces. */
function entriesOf(){
    const draw = drawsOf(3);
    const of = { of: 'h' };
    /** @type {any[]} */
    const steps = [{ call: 'VirtualAlloc', with: [AREA, 4 * 4096, COMMIT, PAGE_READWRITE],
        into: 'area' }, { call: 'CreateFileA', with: [{ text: 'C:\\a.bin' }, READ, 3, 0, 3, 0, 0],
        into: 'h' }];
    for (let entry = 0; entry < 50; entry++)
    {
        const piece = 9000 + draw(3000);
        steps.push({ call: 'SetFilePointer', with: [of, draw(SIZES['a.bin'] - 130_000), 0, 0] },
            { call: 'ReadFile', with: [of, AREA, 30, { to: 'v:count' }, 0] },
            { call: 'SetFilePointer', with: [of, 20 + draw(30), 0, 1] },
            ...Array(10).fill({ call: 'ReadFile', with: [of, AREA, piece, { to: 'v:count' }, 0] }),
            { note: 'count' });
    }
    return steps;
}

const filesOf = ()=>Object.fromEntries(
    Object.entries(SIZES).map(([name, size])=>[name, patterned(size)]));

/** @param {Uint8Array} executable @param {boolean} guest
 * @param {Record<string, Uint8Array>} files @param {any} [more] */
async function run(executable, guest, files = filesOf(), more = {}){
    const { bundle, cleanup } = await countedBundle(files);
    const app = await createApp({ executable, bundle, exitNotice: false, ...more,
        ...guest ? {} : { win32: { handleWords: false } } });
    try
    {
        await app.run({ timeoutMs: 60_000 });
        return { words: wordsOf(await app.files.read(JOURNAL)),
            // The host's own count of the reads that came to it.
            reads: Number(/ of (\d+)/.exec(JSON.stringify(await app.diagnostics('win32')))?.[1]
                ?? 0) };
    }
    finally
    {
        await app.dispose();
        await cleanup();
    }
}

test('of an archive\'s entries read by pieces the host is asked for a read in three', async()=>{
    const executable = programOf(32, entriesOf());
    const [guest, host] = [await run(executable, true), await run(executable, false)];
    assert.deepEqual(guest.words, host.words);
    assert.ok(host.reads >= 540 && guest.reads < host.reads / 3, `${guest.reads} of ${host.reads}`);
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded programs read, seek and write files by the guest as by the host alone, at ${bits}`
        + ' bits', { timeout: 300_000 }, async()=>{
        const came = { guest: 0, host: 0 };
        for (let seed = 1; seed <= SEEDS; seed++)
        {
            const { steps } = stepsOf(seed, bits);
            const executable = programOf(bits, steps);
            const guest = await run(executable, true);
            const host = await run(executable, false);
            assert.ok(guest.words && host.words, `seed ${seed}: it ran to its end`);
            const word = guest.words.findIndex((one, k)=>one !== host.words?.[k]);
            assert.equal(word, -1, `seed ${seed}: word ${word}: ${
                guest.words[word]} by the guest, ${host.words[word]} by the host, at ${
                JSON.stringify(notedBy(steps, word))}`);
            came.guest += guest.reads;
            came.host += host.reads;
        }
        assert.ok(came.host > SEEDS * 20 && came.host - came.guest > SEEDS * 4,
            `${came.guest} reads of ${came.host} came to the host: the guest answers the rest`);
    });
}

/** More than the rows there are (`file-rows.js`), a file each, of bytes no other has. */
const MANY = 21;
const manyFiles = ()=>Object.fromEntries(Array.from({ length: MANY }, (_, k)=>
    [`${k}.bin`, patterned(50_000).map(byte=>byte ^ (k * 11 + 1))]));

/**
 * Files read in small pieces, a few reads of one and then another's: each has a row for as long
 * as it is not the one longest unused, and is come back to after its row is another's.
 *
 * @param {number} seed
 */
function turnsOf(seed){
    const draw = drawsOf(seed);
    /** @type {any[]} */
    const steps = [{ call: 'VirtualAlloc', with: [AREA, 4096, COMMIT, PAGE_READWRITE],
        into: 'area' }];
    /** @param {string} call @param {any[]} args */
    const told = (call, args)=>void steps.push({ call, with: args, into: 'answer' },
        { note: 'answer' });
    for (let k = 0; k < MANY; k++)
    {
        steps.push({ call: 'CreateFileA', with: [{ text: `C:\\${k}.bin` }, READ, 3, 0, 3, 0, 0],
            into: `h${k}` });
    }
    for (let turn = 0; turn < 90; turn++)
    {
        // By turns first, so that every row is taken from one; then as it comes.
        const of = { of: `h${turn < MANY * 2 ? turn % MANY : draw(MANY)}` };
        for (let k = 0; k < 3; k++)
        {
            told('ReadFile', [of, AREA, [4, 8, 60][draw(3)], { to: 'v:count' }, 0]);
            steps.push({ note: 'count' }, { sweep: 'area', at: 0, stride: 4, count: 2 });
        }
        draw(3) === 0 && told('SetFilePointer', [of, -draw(12) >>> 0, 0, 1]);
        draw(4) === 0 && told('GetFileSize', [of, 0]);
        told('SetFilePointer', [of, 0, 0, 1]);
    }
    return steps;
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`more files than the guest has rows for, read by turns: each its own bytes, at ${bits}`
        + ' bits', { timeout: 120_000 }, async()=>{
        for (let seed = 1; seed <= 4; seed++)
        {
            const steps = turnsOf(seed);
            const executable = programOf(bits, steps);
            const guest = await run(executable, true, manyFiles());
            const host = await run(executable, false, manyFiles());
            assert.ok(guest.words && host.words, `seed ${seed}: it ran to its end`);
            const word = guest.words.findIndex((one, k)=>one !== host.words?.[k]);
            assert.equal(word, -1, `seed ${seed}: word ${word}: ${
                guest.words[word]} by the guest, ${host.words[word]} by the host, at ${
                JSON.stringify(notedBy(steps, word))}`);
            assert.ok(guest.reads < host.reads, `${guest.reads} of ${host.reads} reads came`);
        }
    });
}

const RECORDS = 6000;
const RECORD = 64;
const READERS = [0, 1, 2];

/**
 * Threads that share one handle, each taking the file's next record till there is none and
 * counting it by its number, while the main one has the host take the file back, again and again.
 *
 * @param {32 | 64} bits
 */
const sharing = bits=>widthProgram(bits, {
    imports: { 'KERNEL32.dll': ['CreateFileA', 'ReadFile', 'WriteFile', 'CreateThread',
        'CloseHandle', 'WaitForSingleObject', 'GetFileType', 'SetFilePointer', 'GetFileSize',
        'ExitProcess'] },
    data: { file: 8, out: 8, wrote: 8, turns: 8, seen: RECORDS * 4, ...Object.fromEntries(
        READERS.flatMap(who=>[[`into${who}`, RECORD], [`got${who}`, 8], [`thread${who}`, 8]])) },
    text: { name: 'C:\\records.bin', outName: 'C:\\seen.bin' },
    routines: Object.fromEntries(READERS.map(who=>[`reads${who}`, { args: 1, body: w=>{
        w.label('next');
        w.call('ReadFile', [held('file'), at(`into${who}`), RECORD, at(`got${who}`), 0]);
        w.compare(`got${who}`, 0, RECORD);
        w.jump('jnz', 'done');
        w.address('seen');
        // mov ecx, eax; the record's number in eax; lock inc dword [ecx + eax * 4]
        w.put(...w.long ? [0x48] : [], 0x89, 0xc1);
        w.load(`into${who}`);
        w.put(0xf0, 0xff, 0x04, 0x81);
        w.jump('jmp', 'next');
        w.label('done');
    } }])),
}, w=>{
    w.call('CreateFileA', [at('name'), READ, 3, 0, 3, 0, 0]);
    w.keep('file');
    for (const who of READERS)
    {
        w.call('CreateThread', [0, 0, at(`reads${who}`), 0, 0, 0]);
        w.keep(`thread${who}`);
    }
    w.store('turns', 0, 400);
    w.label('again');
    w.call('GetFileType', [held('file')]);
    w.call('SetFilePointer', [held('file'), 0, 0, 1]);
    w.call('GetFileSize', [held('file'), 0]);
    w.add('turns', -1);
    w.jump('jnz', 'again');
    READERS.forEach(who=>w.call('WaitForSingleObject', [held(`thread${who}`), 0xffffffff]));
    w.call('CreateFileA', [at('outName'), WRITE, 0, 0, 2, 0, 0]);
    w.keep('out');
    w.call('WriteFile', [held('out'), at('seen'), RECORDS * 4, at('wrote'), 0]);
    w.call('CloseHandle', [held('out')]);
    w.exit();
});

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const cores of [1, 2, 4])
    {
        test(`threads that share a handle have each record of its file once, at ${bits} bits on ${
            cores} executors`, { timeout: 120_000 }, async()=>{
            const words = new Uint32Array(RECORDS * RECORD / 4);
            for (let k = 0; k < RECORDS; k++)
            {
                words[k * RECORD / 4] = k;
            }
            const { bundle, cleanup } = await countedBundle({
                'records.bin': new Uint8Array(words.buffer) });
            const app = await createApp({ executable: sharing(bits), bundle, exitNotice: false,
                cpu: { cores } });
            try
            {
                await app.run({ timeoutMs: 90_000 });
                const seen = wordsOf(await app.files.read('C:\\seen.bin'));
                assert.equal(seen?.length, RECORDS);
                assert.deepEqual(seen?.map((times, k)=>[k, times]).filter(([, times])=>times !== 1)
                    .slice(0, 8), [], 'the records not had once, and how often each was');
            }
            finally
            {
                await app.dispose();
                await cleanup();
            }
        });
    }
}

const WORDS = 15_000;
/** Two threads that read one handle a word at a time, each into a room of its own.
 * @param {32 | 64} bits */
const sharedHandle = bits=>{
    const reads = (/** @type {any} */ w, /** @type {string} */ to, /** @type {string} */ room,
        /** @type {string} */ count)=>
    {
        w.address(room);
        w.keep(to);
        w.label(to);
        w.call('ReadFile', [held('file'), held(to), 4, at(count), 0]);
        w.add(to, 4);
        w.compare(count, 0, 0);
        w.jump('jnz', to);
    };
    return widthProgram(bits, {
        imports: { 'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'CreateFileA',
            'ReadFile', 'WriteFile', 'ExitProcess'] },
        data: { mine: 8, its: 8, thread: 8, file: 8, out: 8, done: 8, here: 8, there: 8,
            first: WORDS * 4 + 64, second: WORDS * 4 + 64 },
        text: { name: 'C:\\a.bin', journal: JOURNAL },
        routines: { other: { args: 1, body: w=>reads(w, 'its', 'second', 'there') } },
    }, w=>{
        w.call('CreateFileA', [at('name'), READ, 1, 0, 3, 0, 0]);
        w.keep('file');
        w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
        w.keep('thread');
        reads(w, 'mine', 'first', 'here');
        w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        w.call('CreateFileA', [at('journal'), WRITE, 0, 0, 2, 0, 0]);
        w.keep('out');
        w.call('WriteFile', [held('out'), at('first'), WORDS * 4, at('done'), 0]);
        w.call('WriteFile', [held('out'), at('second'), WORDS * 4, at('done'), 0]);
        w.exit();
    });
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    test('two threads on two executors read one handle: each word is one\'s alone, and a read that'
        + ` lost its place has written nothing, at ${bits} bits`, { timeout: 120_000 }, async()=>{
        const file = patterned(WORDS * 4);
        const order = (/** @type {number} */ a, /** @type {number} */ b)=>a - b;
        const wanted = /** @type {number[]} */ (wordsOf(file)).filter(one=>one !== 0).sort(order);
        let together = 0;
        // On a busy machine one thread may be through before the other begins.
        for (let turn = 0; turn < 12 && together < 4; turn++)
        {
            const { words } = await run(sharedHandle(bits), true, { 'a.bin': file },
                { cpu: { cores: 2, eager: true } });
            const rooms = [words?.slice(0, WORDS), words?.slice(WORDS)].map(room=>
                /** @type {number[]} */ (room).filter(one=>one !== 0));
            assert.deepEqual(rooms.flat().sort(order), wanted);
            together += rooms.every(room=>room.length > 20) ? 1 : 0;
        }
        assert.ok(together > 1, 'both read at once');
    });
}

const BIG = 8 * 1024 * 1024;
const SPAN = 256;
/** As much as a piece is filled for, near enough: a copy long enough to be stopped in. */
const LONG = 32_000;
/** A file whose every dword is its own number: more of it than the guest has pieces for. */
const numbered = ()=>new Uint8Array(new Uint32Array((BIG + LONG) / 4).map((_, k)=>k).buffer);
const FILE_CALLS = ['CreateFileA', 'ReadFile', 'SetFilePointer', 'ExitProcess', 'CreateThread',
    'WaitForSingleObject'];

/**
 * So many reads at places drawn one from another, each looked at whole by its first dword and its
 * last: `bad` counts those that were another place's, or of two.
 *
 * @param {any} w @param {string} who @param {string} loop @param {number} times  0 for ever
 * @param {number} [span]  how many bytes
 */
const readsAbout = (w, who, loop, times, span = SPAN)=>{
    times > 0 && w.store(`left${who}`, 0, times);
    w.label(loop);
    w.load(`draw${who}`);
    // imul eax, eax, 1664525; add eax, 1013904223
    w.put(0x69, 0xc0, 0x0d, 0x66, 0x19, 0x00, 0x05, 0x5f, 0xf3, 0x6e, 0x3c);
    w.keep(`draw${who}`);
    w.put(0xc1, 0xe8, 8, 0x25, 0xfc, 0xff, 0x7f, 0); // shr eax, 8; and eax, 7ffffch
    w.keep(`at${who}`);
    w.call('SetFilePointer', [held(`file${who}`), held(`at${who}`), 0, 0]);
    w.call('ReadFile', [held(`file${who}`), at(`into${who}`), span, at(`got${who}`), 0]);
    w.load(`at${who}`);
    w.put(0xc1, 0xe8, 2); // shr eax, 2
    w.keep(`want${who}`);
    w.compareWords(`want${who}`, `into${who}`);
    w.jump('jnz', `${loop}bad`);
    w.copy(`into${who}`, span - 4, `last${who}`);
    w.add(`want${who}`, span / 4 - 1);
    w.compareWords(`want${who}`, `last${who}`);
    w.jump('jz', `${loop}good`);
    w.label(`${loop}bad`);
    w.add(`bad${who}`, 1);
    w.label(`${loop}good`);
    if (times > 0)
    {
        w.add(`left${who}`, -1);
        w.jump('jnz', loop);
    }
    else
    {
        w.jump('jmp', loop);
    }
};
/** @param {string[]} all */
const wordsFor = all=>Object.fromEntries(all.flatMap((who, k)=>[
    ...['left', 'at', 'file', 'got', 'want', 'last', 'bad', 'thread'].map(name=>
        [`${name}${who}`, 8]),
    [`draw${who}`, [k * 77 + 5, 0, 0, 0, 0, 0, 0, 0]], [`into${who}`, LONG]]));
/** @param {any} w @param {string[]} all */
const openedFor = (w, all)=>all.forEach(who=>{
    w.call('CreateFileA', [at('name'), READ, 3, 0, 3, 0, 0]);
    w.keep(`file${who}`);
});

/** What the rows said of a program's run, and its exit code: how many reads were wrong.
 * @param {Uint8Array} executable @param {Record<string, Uint8Array>} files */
async function ranBeside(executable, files){
    const { bundle, cleanup } = await countedBundle(files);
    const app = await createApp({ executable, bundle, exitNotice: false,
        cpu: { cores: 2, eager: true } });
    try
    {
        const code = await app.run({ timeoutMs: 90_000 });
        const said = /"fileRows":(\{[^}]*\})/.exec(JSON.stringify(
            await app.diagnostics('win32')))?.[1];
        return { code, rows: JSON.parse(said ?? '{}') };
    }
    finally
    {
        await app.dispose();
        await cleanup();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test('pieces are found and given to others by two threads at once, one stopped now and then in'
        + ` its copy: each read is one place's, whole, at ${bits} bits`, { timeout: 120_000 },
    async()=>{
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': [...FILE_CALLS, 'SuspendThread', 'ResumeThread'] },
            data: { ...wordsFor(['A', 'B']), turns: 8 },
            text: { name: 'C:\\big.bin' },
            routines: { other: { args: 1, body: w=>readsAbout(w, 'B', 'theirs', 20_000, LONG) } },
        }, w=>{
            openedFor(w, ['A', 'B']);
            w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
            w.keep('threadB');
            w.store('turns', 0, 300);
            w.label('turn');
            w.call('SuspendThread', [held('threadB')]);
            readsAbout(w, 'A', 'mine', 40);
            w.call('ResumeThread', [held('threadB')]);
            readsAbout(w, 'A', 'beside', 20);
            w.add('turns', -1);
            w.jump('jnz', 'turn');
            w.call('WaitForSingleObject', [held('threadB'), 0xffffffff]);
            w.foldWord('badA');
            w.foldWord('badB');
            w.exit();
        });
        const { code, rows } = await ranBeside(executable, { 'big.bin': numbered() });
        assert.equal(code, 0, 'reads of another place, or of two');
        assert.ok(rows.filled > 1000, `${JSON.stringify(rows)}: pieces went from place to place`);
    });

    test(`threads ended in the middle of their reads keep no piece, at ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            const executable = widthProgram(bits, {
                imports: { 'KERNEL32.dll': [...FILE_CALLS, 'TerminateThread', 'CloseHandle'] },
                data: { ...wordsFor(['A', 'B']), turns: 8 },
                text: { name: 'C:\\big.bin' },
                routines: { other: { args: 1, body: w=>readsAbout(w, 'B', 'theirs', 0, LONG) } },
            }, w=>{
                openedFor(w, ['A', 'B']);
                w.store('turns', 0, 300);
                w.label('turn');
                w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
                w.keep('threadB');
                readsAbout(w, 'A', 'mine', 30);
                w.call('TerminateThread', [held('threadB'), 0]);
                w.call('WaitForSingleObject', [held('threadB'), 0xffffffff]);
                w.call('CloseHandle', [held('threadB')]);
                w.add('turns', -1);
                w.jump('jnz', 'turn');
                w.foldWord('badA');
                w.exit();
            });
            const { code, rows } = await ranBeside(executable, { 'big.bin': numbered() });
            assert.equal(code, 0, 'reads of another place, or of two');
            assert.ok(rows.filled > 500 && rows.waits < rows.filled / 20,
                `${JSON.stringify(rows)}: a piece is filled where it is asked for`);
        });

    test(`a file written and cut while it is read is as before or after, never of both, at ${bits}`
        + ' bits', { timeout: 120_000 }, async()=>{
        const LENGTH = 0x20000;
        // Across two pieces.
        const PLACE = 0x10000 - SPAN / 2;
        /** @param {any} w @param {string} who */
        const look = (w, who)=>{
            w.store(`got${who}`, 0, 0);
            w.call('SetFilePointer', [held(`file${who}`), PLACE, 0, 0]);
            w.call('ReadFile', [held(`file${who}`), at(`into${who}`), SPAN, at(`got${who}`), 0]);
        };
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': [...FILE_CALLS, 'WriteFile', 'SetEndOfFile',
                'RtlFillMemory'] },
            data: { ...wordsFor(['A', 'B', 'W']), bytes: LENGTH, turns: 8, over: 8,
                version: 8 },
            text: { name: 'C:\\told.bin' },
            routines: { other: { args: 1, body: w=>{
                w.label('again');
                look(w, 'B');
                w.compare('gotB', 0, SPAN);
                w.jump('jnz', 'short');
                w.copy('intoB', SPAN - 4, 'lastB');
                w.compareWords('intoB', 'lastB');
                w.jump('jz', 'short');
                w.add('badB', 1);
                w.label('short');
                w.add('leftB', 1);
                w.compare('over', 0, 0);
                w.jump('jz', 'again');
            } } },
        }, w=>{
            openedFor(w, ['A', 'B']);
            w.call('CreateFileA', [at('name'), READ + WRITE, 3, 0, 3, 0, 0]);
            w.keep('fileW');
            w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
            w.keep('threadB');
            w.store('turns', 0, 120);
            w.label('turn');
            for (let version = 1; version <= 3; version++)
            {
                w.add('version', 1);
                w.call('RtlFillMemory', [at('bytes'), LENGTH, held('version')]);
                w.call('SetFilePointer', [held('fileW'), 0, 0, 0]);
                version % 3 === 0 && w.call('SetEndOfFile', [held('fileW')]);
                w.call('WriteFile', [held('fileW'), at('bytes'), LENGTH, at('gotW'), 0]);
                // What was written before is what a read after it finds, by any handle.
                for (let time = 0; time < 3; time++)
                {
                    look(w, 'A');
                    w.compare('gotA', 0, SPAN);
                    w.jump('jnz', `stale${version}.${time}`);
                    w.compareWords('bytes', 'intoA');
                    w.jump('jnz', `stale${version}.${time}`);
                    w.copy('intoA', SPAN - 4, 'lastA');
                    w.compareWords('bytes', 'lastA');
                    w.jump('jz', `fresh${version}.${time}`);
                    w.label(`stale${version}.${time}`);
                    w.add('badA', 1);
                    w.label(`fresh${version}.${time}`);
                }
            }
            w.add('turns', -1);
            w.jump('jnz', 'turn');
            w.store('over', 0, 1);
            w.call('WaitForSingleObject', [held('threadB'), 0xffffffff]);
            w.foldWord('badA');
            w.foldWord('badB');
            w.exit();
        });
        const { code, rows } = await ranBeside(executable,
            { 'told.bin': new Uint8Array(LENGTH) });
        assert.equal(code, 0, 'reads of a file as it was before, or of two of its versions');
        assert.ok(rows.filled > 30, JSON.stringify(rows));
    });

    test('a file a view writes while it is read is never older than it was, and as the view has it'
        + ` once that is written, mapped and unmapped again and again, at ${bits} bits`,
    { timeout: 120_000 }, async()=>{
        const LENGTH = 0x20000;
        // Across two pieces.
        const PLACE = 0x10000 - SPAN / 2;
        /** @param {any} w @param {string} who */
        const look = (w, who)=>{
            w.store(`got${who}`, 0, 0);
            w.call('SetFilePointer', [held(`file${who}`), PLACE, 0, 0]);
            w.call('ReadFile', [held(`file${who}`), at(`into${who}`), SPAN, at(`got${who}`), 0]);
            w.copy(`into${who}`, SPAN - 4, `last${who}`);
        };
        /** Three reads, each of what the view was filled with. @param {any} w @param {string} when */
        const fresh = (w, when)=>{
            for (let time = 0; time < 3; time++)
            {
                look(w, 'A');
                w.compareWords('word', 'intoA');
                w.jump('jnz', `stale${when}${time}`);
                w.compareWords('word', 'lastA');
                w.jump('jz', `fresh${when}${time}`);
                w.label(`stale${when}${time}`);
                w.add('badA', 1);
                w.label(`fresh${when}${time}`);
            }
        };
        const executable = widthProgram(bits, {
            imports: { 'KERNEL32.dll': [...FILE_CALLS, 'CreateFileMappingA', 'MapViewOfFile',
                'UnmapViewOfFile', 'CloseHandle', 'RtlFillMemory'] },
            data: { ...wordsFor(['A', 'B', 'W']), turns: 8, over: 8, version: 8, word: 8,
                mapping: 8, view: 8, seenfirst: 8, seenlast: 8 },
            text: { name: 'C:\\told.bin' },
            routines: { other: { args: 1, body: w=>{
                w.label('again');
                look(w, 'B');
                for (const [end, seen] of [['intoB', 'seenfirst'], ['lastB', 'seenlast']])
                {
                    w.load(seen);
                    w.put(0x89, 0xc1); // mov ecx, eax
                    w.load(end);
                    w.put(0x29, 0xc8, 0xc1, 0xe8, 31); // sub eax, ecx; shr eax, 31
                    w.test();
                    w.jump('jz', `later${end}`);
                    w.add('badB', 1);
                    w.label(`later${end}`);
                    w.copy(end, 0, seen);
                }
                w.compare('over', 0, 0);
                w.jump('jz', 'again');
            } } },
        }, w=>{
            openedFor(w, ['A', 'B']);
            w.call('CreateFileA', [at('name'), READ + WRITE, 3, 0, 3, 0, 0]);
            w.keep('fileW');
            w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
            w.keep('threadB');
            w.store('turns', 0, 120);
            w.label('turn');
            w.add('version', 1);
            w.add('word', 0x01010101);
            w.call('CreateFileMappingA', [held('fileW'), 0, PAGE_READWRITE, 0, 0, 0]);
            w.keep('mapping');
            w.call('MapViewOfFile', [held('mapping'), 2, 0, 0, 0]); // FILE_MAP_WRITE
            w.keep('view');
            w.call('RtlFillMemory', [held('view'), LENGTH, held('version')]);
            fresh(w, 'mapped');
            w.call('UnmapViewOfFile', [held('view')]);
            w.call('CloseHandle', [held('mapping')]);
            fresh(w, 'unmapped');
            w.add('turns', -1);
            w.jump('jnz', 'turn');
            w.store('over', 0, 1);
            w.call('WaitForSingleObject', [held('threadB'), 0xffffffff]);
            w.foldWord('badA');
            w.foldWord('badB');
            w.exit();
        });
        const { code, rows } = await ranBeside(executable,
            { 'told.bin': new Uint8Array(LENGTH) });
        assert.equal(code, 0, 'reads of a file as it was before a view wrote it');
        assert.ok(rows.viewed > 0 && rows.filled > 30, JSON.stringify(rows));
    });

    test('a file deleted and made again by its name, or put in another\'s place, is another; and'
        + ` who may not read one reads none of its pieces, at ${bits} bits`, async()=>{
        /** @type {any[]} */
        const steps = [{ call: 'VirtualAlloc', with: [AREA, 4 * 4096, COMMIT, PAGE_READWRITE],
            into: 'area' }];
        const name = { text: 'C:\\d.bin' };
        const other = { text: 'C:\\e.bin' };
        const told = (/** @type {string} */ call, /** @type {any[]} */ args)=>steps.push(
            { call: 'SetLastError', with: [0] }, { call, with: args, into: 'answer' },
            { note: 'answer' }, { call: 'GetLastError', with: [], into: 'error' },
            { note: 'error' });
        const made = (/** @type {any} */ path, /** @type {number} */ value)=>{
            steps.push({ poke: 'area', at: 0, value },
                { call: 'CreateFileA', with: [path, WRITE, 0, 0, 2, 0, 0], into: 'out' },
                { call: 'WriteFile', with: [{ of: 'out' }, AREA, 4096, { to: 'v:count' }, 0] },
                { call: 'CloseHandle', with: [{ of: 'out' }] });
        };
        const read = (/** @type {any} */ path)=>{
            told('CreateFileA', [path, READ, 7, 0, 3, 0, 0]);
            steps.push({ call: 'CreateFileA', with: [path, READ, 7, 0, 3, 0, 0], into: 'in' });
            told('GetFileType', [{ of: 'in' }]);
            for (let time = 0; time < 3; time++)
            {
                told('SetFilePointer', [{ of: 'in' }, 0, 0, 0]);
                told('ReadFile', [{ of: 'in' }, AREA + 8192, 64, { to: 'v:count' }, 0]);
                steps.push({ note: 'count' }, { peek: 'area', at: 8192 });
            }
            steps.push({ call: 'CloseHandle', with: [{ of: 'in' }] });
        };
        for (let turn = 1; turn < 9; turn++)
        {
            made(name, turn);
            read(name);
            read(name);
            if (turn % 3 === 0)
            {
                made(other, turn * 1000);
                read(other);
                // MOVEFILE_REPLACE_EXISTING
                told('MoveFileExA', [other, name, 1]);
                read(name);
                read(other);
            }
            turn % 3 !== 1 && told('DeleteFileA', [name]);
            turn % 3 === 2 && read(name);
        }
        // With no right to read, and alone.
        made(name, 77);
        read(name);
        told('CreateFileA', [name, WRITE, 3, 0, 3, 0, 0]);
        steps.push({ call: 'CreateFileA', with: [name, WRITE, 3, 0, 3, 0, 0], into: 'in' });
        told('ReadFile', [{ of: 'in' }, AREA + 8192, 64, { to: 'v:count' }, 0]);
        steps.push({ call: 'CloseHandle', with: [{ of: 'in' }] },
            { call: 'CreateFileA', with: [name, READ, 0, 0, 3, 0, 0], into: 'in' });
        told('ReadFile', [{ of: 'in' }, AREA + 8192, 64, { to: 'v:count' }, 0]);
        steps.push({ peek: 'area', at: 8192 });
        told('CreateFileA', [name, READ, 7, 0, 3, 0, 0]);
        const executable = programOf(bits, steps);
        const [guest, host] = [await run(executable, true, filesOf()),
            await run(executable, false, filesOf())];
        assert.ok(guest.words && host.words);
        const word = guest.words.findIndex((one, k)=>one !== host.words?.[k]);
        assert.equal(word, -1, `word ${word}: ${guest.words[word]} by the guest, ${
            host.words[word]} by the host, at ${JSON.stringify(notedBy(steps, word))}`);
    });
}
