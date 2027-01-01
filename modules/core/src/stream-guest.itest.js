/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The streams the guest reads by itself (`msvcrt/inguest-streams.js`) against the host alone:
 * seeded programs of either width down both roads, compared by all a program can see - each
 * answer, errno, the place, the flags and the buffers. What takes a stream back is in them: its
 * descriptor read or moved by itself, another that writes the file, bytes given back that the
 * file has not, a handle or a second descriptor on it, text with line ends and a ^Z. And two
 * threads on one stream: a call that lost its place to the other has written nothing.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { countedBundle, patterned, programOf, wordsOf }
    from '../../../tools/fixtures/file-programs.mjs';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const AREA = 0x20000000;
const [COMMIT, PAGE_READWRITE] = [0x3000, 4];
const JOURNAL = 'C:\\journal.bin';
const SEEDS = 24;
/** Where errno is, its dword noted after each call. */
const NAMES = /^(fread|fgetc|getc|_filbuf|fgets|ungetc|fseek|_fseeki64|ftell|_ftelli64|rewind)$/;

/** Text of every kind of line end, now and then a CR by itself and, in `z.txt`, a ^Z. */
const textOf = (/** @type {number} */ length, /** @type {boolean} */ ends)=>{
    const bytes = new Uint8Array(length);
    for (let to = 0, k = 1; to < length; to++, k = Math.imul(k, 48271) % 0x7fffffff)
    {
        const kind = Math.abs(k) % 29;
        bytes[to] = kind === 0 ? 13 : kind === 1 ? 10 : 0x30 + kind;
        if (kind === 2 && to + 1 < length)
        {
            bytes.set([13, 10], to++);
        }
    }
    // A line's two ends parted by the end of what is read ahead, at either of its first lengths.
    for (const end of [4095, 12_287])
    {
        end + 1 < length && bytes.set([13, 10], end);
    }
    ends && bytes.fill(26, length - 700, length - 699);
    return bytes;
};
const filesOf = ()=>({ 'a.bin': patterned(60_000), 'b.bin': patterned(9_001),
    't.txt': textOf(20_000, false), 'z.txt': textOf(6_000, true) });

/** @param {number} seed */
const drawsOf = seed=>{
    let state = seed * 7919 + 1;
    return (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return Math.floor(state / 2 ** 32 * below);
    };
};

/** @param {number} seed @param {32 | 64} bits */
function stepsOf(seed, bits){
    const draw = drawsOf(seed);
    // A later runtime ends the process for an argument it does not take, where no handler is set.
    const dll = ['msvcrt.dll', 'msvcrt.dll', 'MSVCR80.dll', 'ucrtbase.dll'][seed % 4];
    const strict = dll !== 'msvcrt.dll';
    /** @type {any[]} */
    const steps = [];
    const text = (/** @type {string} */ value)=>({ text: value });
    /** A call, its answer and errno noted. @param {string} call @param {any[]} args */
    const told = (call, args, into = 'answer')=>{
        steps.push({ call, dll, with: args, into }, { note: into }, { peek: 'errno', at: 0 });
    };
    /** @type {Record<string, { name: string, text: boolean, writes: boolean } | null>} */
    const open = { f0: null, f1: null, f2: null };
    const opened = (/** @type {string} */ stream)=>{
        const name = ['a.bin', 'a.bin', 'b.bin', 't.txt', 'z.txt'][draw(5)];
        const isText = name.endsWith('.txt') && draw(4) > 0;
        const writes = !isText && draw(4) === 0;
        steps.push({ call: 'fopen', dll, with: [text(`C:\\${name}`),
            text(`r${writes ? '+' : ''}${isText ? 't' : 'b'}`)], into: stream });
        open[stream] = { name, text: isText, writes };
    };
    steps.push({ call: 'MulDiv', with: [0, 1, 1], into: 'by' },
        { call: 'VirtualAlloc', with: [AREA, 0x8000, COMMIT, PAGE_READWRITE], into: 'area' },
        { call: '_errno', dll, with: [], into: 'errno' });
    opened('f0');
    opened('f1');
    const sweep = ()=>steps.push({ sweep: 'area', at: 0, stride: 4, count: 200 },
        { sweep: 'area', at: 200 * 4, stride: 128, count: 200 });
    for (let turn = 0; turn < 110; turn++)
    {
        const live = Object.keys(open).filter(one=>open[one] !== null);
        const stream = live[draw(live.length)];
        if (stream === undefined)
        {
            opened('f0');
            continue;
        }
        const of = { of: stream };
        const what = draw(60);
        if (what < 14)
        {
            const [size, count] = [[1, 1], [4, 1], [1, 4], [12, 3], [1, 100], [4, 90], [1, 4095],
                [1, 4096], [2, 5000], [7, 11], [0, 4], [1, 20_000]][draw(12)];
            told('fread', [AREA + draw(8) * 4, size, count, of]);
            sweep();
        }
        else if (what < 20)
        {
            for (let k = draw(5); k >= 0; k--)
            {
                told(['fgetc', 'getc'][draw(2)], [of], 'c');
            }
            // Given back: the byte read, or another; and now and then two.
            for (let k = draw(3); k > 0; k--)
            {
                told('ungetc', [draw(3) > 0 ? { of: 'c' } : 0x41 + draw(5), of]);
            }
        }
        else if (what < 26)
        {
            told('fgets', [AREA, [2, 5, 80, 300, 5000][draw(5)], of]);
            sweep();
        }
        else if (what < 36)
        {
            const size = { 'a.bin': 60_000, 'b.bin': 9_001, 't.txt': 20_000, 'z.txt': 6_000 }[
                /** @type {'a.bin'} */ (/** @type {any} */ (open[stream]).name)];
            const method = draw(3);
            const by = method === 0 ? [0, draw(size), draw(size + 40), 4, strict ? 4 : -5][draw(5)]
                : method === 1 ? [0, 0, strict ? 5 : -draw(300), draw(300),
                    strict ? 3 : -draw(size), draw(size)][draw(6)]
                    : [0, -draw(size), -draw(200), 7, strict ? 0 : -size - 1][draw(5)];
            if (draw(3) === 0)
            {
                steps.push({ call: 'MulDiv', with: [by >>> 0, 1, 1], into: 'by' });
                told('_fseeki64', bits === 64 ? [of, { of: 'by' }, method]
                    : [of, by >>> 0, by < 0 ? 0xffffffff : 0, method]);
            }
            else
            {
                told('fseek', [of, by >>> 0, method]);
            }
            draw(2) && told('ftell', [of]);
        }
        else if (what < 40)
        {
            told(['ftell', '_ftelli64', 'feof', 'ferror'][draw(4)], [of]);
        }
        else if (what === 40)
        {
            told('rewind', [of], 'nothing');
            steps.splice(-2, 1);
        }
        else if (what < 43)
        {
            const free = ['f0', 'f1', 'f2'].find(one=>open[one] === null);
            if (free)
            {
                opened(free);
            }
            else
            {
                told('fclose', [of]);
                open[stream] = null;
            }
        }
        else if (what < 46)
        {
            // By its descriptor, which has the one place.
            told('_fileno', [of], 'fd');
            told('_tell', [{ of: 'fd' }]);
            draw(2) && told('_read', [{ of: 'fd' }, AREA, 1 + draw(200)]);
            draw(2) && told('_lseek', [{ of: 'fd' }, draw(5000), 0]);
            sweep();
            draw(16) === 0 && bits === 32 && told('_get_osfhandle', [{ of: 'fd' }], 'handle');
        }
        else if (what === 46)
        {
            told('fflush', [of]);
        }
        else if (what === 47)
        {
            told('clearerr', [of], 'nothing');
            steps.splice(-2, 1);
        }
        else if (what === 48)
        {
            told('_getw', [of]);
        }
        else if (what === 49 && /** @type {any} */ (open[stream]).name.endsWith('.txt'))
        {
            // What the scan did not want of the line is given back, whole.
            told('fscanf', [of, text('%3x'), { to: 'v:by' }]);
            steps.push({ note: 'by' });
            told('ftell', [of]);
            told('fgetc', [of]);
        }
        else if (what < 54)
        {
            // Written by another or by the stream itself, and looked at again.
            const name = /** @type {any} */ (open[stream]).name;
            const place = draw(5000);
            const look = ()=>{
                told('fseek', [of, place, 0]);
                told('fread', [AREA, 1, 64, of]);
                sweep();
            };
            look();
            steps.push({ poke: 'area', at: 256, value: 0x41414141 + draw(9) });
            if (/** @type {any} */ (open[stream]).writes)
            {
                told('fseek', [of, place + draw(40), 0]);
                told('fwrite', [AREA + 256, 1, 4, of]);
            }
            else
            {
                steps.push({ call: 'fopen', dll, with: [text(`C:\\${name}`), text('r+b')],
                    into: 'w' });
                told('fseek', [{ of: 'w' }, place + draw(40), 0]);
                told('fwrite', [AREA + 256, 1, 4, { of: 'w' }]);
                // What was read ahead is as it was, until the stream seeks.
                told('fgetc', [of]);
                draw(2) && look();
                told('fclose', [{ of: 'w' }]);
            }
            look();
            look();
        }
        else if (what === 54)
        {
            told('_fileno', [of], 'fd');
            told('_dup', [{ of: 'fd' }], 'twin');
            told('fgetc', [of]);
            told('_read', [{ of: 'twin' }, AREA, 40]);
            told('fgetc', [of]);
            told('_close', [{ of: 'twin' }]);
        }
        else if (what === 55)
        {
            steps.push({ call: 'freopen', dll, with: [text('C:\\b.bin'), text('rb'), of],
                into: stream });
            open[stream] = { name: 'b.bin', text: false, writes: false };
            told('fgetc', [of]);
        }
        else
        {
            // Many small ones in a row, as a parser reads.
            for (let k = 0; k < 12; k++)
            {
                told('fread', [AREA, 1, 1 + draw(6), of]);
                steps.push({ peek: 'area', at: 0 });
            }
        }
    }
    return steps;
}

/** The step a word of the journal is of, and the calls before it.
 * @param {any[]} steps @param {number} word */
function notedBy(steps, word){
    let noted = -1;
    const step = steps.findIndex(one=>('call' in one || 'poke' in one ? false : ++noted === word));
    return steps.slice(Math.max(0, step - 20), step + 1).filter(one=>'call' in one || one === steps[
        step]);
}

/** @param {Uint8Array} executable @param {boolean} guest
 * @param {Record<string, Uint8Array>} [files] */
async function run(executable, guest, files = filesOf()){
    const { bundle, cleanup } = await countedBundle(files);
    const app = await createApp({ executable, bundle, exitNotice: false, windows: 'win10',
        ...guest ? {} : { win32: { handleWords: false } } });
    try
    {
        await app.run({ timeoutMs: 60_000 });
        const { crtHanded } = /** @type {any[]} */ (await app.diagnostics('win32'))
            .find(layer=>layer.name === 'win32').metrics;
        return { words: wordsOf(await app.files.read(JOURNAL)),
            handed: countsOf(crtHanded), lines: crtHanded };
    }
    finally
    {
        await app.dispose();
        await cleanup();
    }
}

/** How many of each reason the calls the guest answers came to the host for, by the report's
 * lines. @param {Record<string, string>} lines @returns {Record<string, number>} */
function countsOf(lines){
    /** @type {Record<string, number>} */
    const counts = {};
    for (const reason of Object.entries(lines).filter(([name])=>NAMES.test(name))
        .flatMap(([, line])=>line.split('; ')))
    {
        const [, why, count] = /** @type {RegExpExecArray} */ (/^(.*) (\d+)$/.exec(reason));
        counts[why] = (counts[why] ?? 0) + Number(count);
    }
    return counts;
}

const sumOf = (/** @type {Record<string, number>} */ handed)=>Object.values(handed)
    .reduce((sum, count)=>sum + count, 0);

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`seeded programs read and move streams by the guest as by the host alone, at ${bits} bits`,
        { timeout: 300_000 }, async()=>{
            const came = { guest: 0, host: 0 };
            /** @type {Record<string, number>} */
            const reasons = {};
            for (let seed = 1; seed <= SEEDS; seed++)
            {
                const steps = stepsOf(seed, bits);
                const executable = programOf(bits, steps);
                const guest = await run(executable, true);
                const host = await run(executable, false);
                assert.ok(guest.words && host.words, `seed ${seed}: it ran to its end`);
                const word = guest.words.findIndex((one, k)=>one !== host.words?.[k]);
                assert.equal(word, -1, `seed ${seed}: word ${word}: ${
                    guest.words[word]} by the guest, ${host.words[word]} by the host, at ${
                    JSON.stringify(notedBy(steps, word))}`);
                came.guest += sumOf(guest.handed);
                came.host += sumOf(host.handed);
                for (const [why, count] of Object.entries(guest.handed))
                {
                    reasons[why] = (reasons[why] ?? 0) + count;
                }
            }
            assert.ok(came.host > SEEDS * 100 && came.guest * 2 < came.host,
                `${came.guest} calls of ${came.host} came to the host: the guest answers the rest`);
            assert.ok(['past the window', 'bytes given back', 'the file has another holder']
                .every(why=>Object.keys(reasons).some(one=>one.startsWith(why))),
            JSON.stringify(reasons));
        });
}

/** One stream read to its end, `size` bytes at a time. @param {32 | 64} bits @param {number} size
 * @param {number} times */
const readThrough = (bits, size, times)=>widthProgram(bits, {
    imports: { 'msvcrt.dll': ['fopen', 'fread', 'malloc'], 'KERNEL32.dll': ['ExitProcess'] },
    data: { stream: 8, left: 8, buffer: 8 },
    text: { name: 'C:\\a.bin', mode: 'rb' },
}, w=>{
    w.call('malloc', [size]);
    w.keep('buffer');
    w.call('fopen', [at('name'), at('mode')]);
    w.keep('stream');
    w.store('left', 0, times);
    w.label('again');
    w.call('fread', [held('buffer'), 1, size, held('stream')]);
    w.put(...bits === 32 ? [0x83, 0xc4, 0x10] : []); // add esp, 16
    w.add('left', -1);
    w.compare('left', 0, 0);
    w.jump('jnz', 'again');
    w.exit();
});

test('a stream read on is read ahead further, whatever the size of its reads', async()=>{
    const FILE = 1 << 20;
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        // 4096 is a whole number of some of them and of others not.
        for (const size of [16, 1000, 1024, 3000, 5000])
        {
            const { handed } = await run(readThrough(bits, size, Math.floor(FILE / size)), true,
                { 'a.bin': patterned(FILE) });
            assert.ok(sumOf(handed) < 30, `${bits} bits, by ${size}: ${JSON.stringify(handed)}`);
            assert.ok(Object.keys(handed).every(why=>/, on, |^no row|elsewhere.* KB$/.test(why)),
                JSON.stringify(handed));
        }
    }
});

/** A stream read on by 1000 bytes, its file written by a handle five and ten kilobytes past
 * it, and read on over both places. @param {32 | 64} bits */
const writtenAhead = bits=>widthProgram(bits, {
    imports: { 'msvcrt.dll': ['fopen', 'fread'],
        'KERNEL32.dll': ['CreateFileA', 'SetFilePointer', 'WriteFile', 'ExitProcess'] },
    data: { stream: 8, left: 8, to: 8, buffer: 1000, writer: 8, done: 8, out: 8, read: 60_000,
        mark: [0xee, 0xee, 0xee, 0xee] },
    text: { name: 'C:\\a.bin', mode: 'rb', journal: JOURNAL },
}, w=>{
    w.call('fopen', [at('name'), at('mode')]);
    w.keep('stream');
    w.store('left', 0, 40);
    w.label('again');
    w.call('fread', [at('buffer'), 1, 1000, held('stream')]);
    w.add('left', -1);
    w.compare('left', 0, 0);
    w.jump('jnz', 'again');
    w.call('CreateFileA', [at('name'), 0x40000000, 7, 0, 3, 0, 0]);
    w.keep('writer');
    for (const place of [40_000 + 5000, 40_000 + 10_000])
    {
        w.call('SetFilePointer', [held('writer'), place, 0, 0]);
        w.call('WriteFile', [held('writer'), at('mark'), 4, at('done'), 0]);
    }
    w.address('read');
    w.keep('to');
    w.store('left', 0, 60);
    w.label('on');
    w.call('fread', [held('to'), 1, 1000, held('stream')]);
    w.add('to', 1000);
    w.add('left', -1);
    w.compare('left', 0, 0);
    w.jump('jnz', 'on');
    w.call('CreateFileA', [at('journal'), 0x40000000, 0, 0, 2, 0, 0]);
    w.keep('out');
    w.call('WriteFile', [held('out'), at('read'), 60_000, at('done'), 0]);
    w.exit();
});

test('bytes written past the four kilobytes a stream holds on Windows are read as written',
    async()=>{
        const file = patterned(1 << 20);
        const wanted = Buffer.from(file.slice(40_000, 100_000));
        wanted.fill(0xee, 5000, 5004);
        wanted.fill(0xee, 10_000, 10_004);
        for (const bits of /** @type {const} */ ([32, 64]))
        {
            for (const guest of [true, false])
            {
                const { words } = await run(writtenAhead(bits), guest, { 'a.bin': file });
                const read = Buffer.from(Uint32Array.from(/** @type {number[]} */ (words)).buffer);
                const where = read.findIndex((byte, k)=>byte !== wanted[k]);
                assert.equal(where, -1, `${bits} bits, ${guest ? 'the guest' : 'the host'}`);
                assert.equal(read.length, wanted.length);
            }
        }
    });

test('a report says how many of the files asked for were opened', async()=>{
    for (const bits of /** @type {const} */ ([32, 64]))
    {
        const executable = widthProgram(bits, {
            imports: { 'msvcrt.dll': ['fopen', '_wfopen'], 'KERNEL32.dll': ['ExitProcess'] },
            text: { name: 'C:\\a.bin', none: 'C:\\none.bin', mode: 'rb' },
            data: { wide: [0x6e, 0, 0x6f, 0, 0, 0] },
        }, w=>{
            w.call('fopen', [at('none'), at('mode')]);
            w.call('fopen', [at('name'), at('mode')]);
            w.call('_wfopen', [at('wide'), at('wide')]);
            w.call('fopen', [at('none'), at('mode')]);
            w.exit();
        });
        const { lines } = await run(executable, true, { 'a.bin': patterned(64) });
        // A mode that is none asks for no file.
        assert.equal(lines.fopen, 'not opened 2; opened 1', `${bits} bits`);
    }
});

const WORDS = 15_000;
/** Two threads that read one stream a word at a time, each into a room of its own.
 * @param {32 | 64} bits */
const sharedStream = bits=>{
    const reads = (/** @type {any} */ w, /** @type {string} */ to, /** @type {string} */ room)=>{
        w.address(room);
        w.keep(to);
        w.label(to);
        w.call('fread', [held(to), 4, 1, held('stream')]);
        w.add(to, 4);
        w.test();
        w.jump('jnz', to);
    };
    return widthProgram(bits, {
        imports: { 'msvcrt.dll': ['fopen', 'fread', 'ftell'],
            'KERNEL32.dll': ['CreateThread', 'WaitForSingleObject', 'CreateFileA', 'WriteFile',
                'ExitProcess'] },
        data: { mine: 8, its: 8, thread: 8, stream: 8, out: 8, done: 8, end: 8,
            first: WORDS * 4 + 64, second: WORDS * 4 + 64 },
        text: { name: 'C:\\a.bin', mode: 'rb', journal: JOURNAL },
        routines: { other: { args: 1, body: w=>{
            w.put(...bits === 32 ? [0x55, 0x89, 0xe5] : []); // push ebp; mov ebp, esp
            reads(w, 'its', 'second');
            w.put(...bits === 32 ? [0xc9] : []); // leave
        } } },
    }, w=>{
        w.call('fopen', [at('name'), at('mode')]);
        w.keep('stream');
        w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
        w.keep('thread');
        reads(w, 'mine', 'first');
        w.call('WaitForSingleObject', [held('thread'), 0xffffffff]);
        w.call('ftell', [held('stream')]);
        w.keep('end');
        w.call('CreateFileA', [at('journal'), 0x40000000, 0, 0, 2, 0, 0]);
        w.keep('out');
        for (const [name, bytes] of /** @type {const} */ ([['first', WORDS * 4],
            ['second', WORDS * 4], ['end', 4]]))
        {
            w.call('WriteFile', [held('out'), at(name), bytes, at('done'), 0]);
        }
        w.exit();
    });
};

/** What each thread read of `file`, once the program is over. @param {32 | 64} bits
 * @param {Uint8Array} file @returns {Promise<number[][]>} */
async function readByTwo(bits, file){
    const { bundle, cleanup } = await countedBundle({ 'a.bin': file });
    const app = await createApp({ executable: sharedStream(bits), bundle, exitNotice: false,
        cpu: { cores: 2, eager: true } });
    try
    {
        await app.run({ timeoutMs: 50_000 });
        const words = /** @type {number[]} */ (wordsOf(await app.files.read(JOURNAL)));
        assert.equal(words.pop(), WORDS * 4, 'the stream is at its end');
        return [words.slice(0, WORDS), words.slice(WORDS)].map(list=>list.filter(one=>one !== 0));
    }
    finally
    {
        await app.dispose();
        await cleanup();
    }
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`two threads on two executors read one stream, each word one's alone, at ${bits} bits`,
        { timeout: 120_000 }, async()=>{
            const file = patterned(WORDS * 4);
            const order = (/** @type {number} */ a, /** @type {number} */ b)=>a - b;
            const wanted = /** @type {number[]} */ (wordsOf(file)).filter(one=>one !== 0)
                .sort(order);
            let together = 0;
            // On a busy machine one thread may be through before the other begins.
            for (let turn = 0; turn < 10 && together < 2; turn++)
            {
                const [first, second] = await readByTwo(bits, file);
                assert.deepEqual([...first, ...second].sort(order), wanted);
                together += first.length > 20 && second.length > 20 ? 1 : 0;
            }
            assert.equal(together, 2, 'both read at once');
        });
}
