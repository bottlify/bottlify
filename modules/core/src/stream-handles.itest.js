/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime over a pipe of CreatePipe's (`_open_osfhandle`), as a program reads what another
 * writes: a thread here, or a child process, a piece at a time. A stream waits for what it was
 * asked for and no more - a line that is there is answered though the pipe is open yet - and
 * `_read` takes what there is.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

/** @typedef {import('../../../tools/fixtures/width-program.mjs').Writer} Writer */
/** @typedef {import('../../../tools/fixtures/width-program.mjs').Argument} Argument */

const JOURNAL = 'C:\\journal.bin';
const [O_BINARY, O_TEXT] = [0x8000, 0x4000];
const EPIPE = 32;
const INFINITE = 0xffffffff;
const [STD_OUTPUT_HANDLE, HANDLE_FLAG_INHERIT] = [-11, 1];
const CHILD = 'C:\\App\\child.exe';
const NONE = 0xffffffff;
const [LINE, MOST] = [32, 24];

/**
 * What a program notes, and what it read: main reads, or asks and reads, and `other` writes.
 *
 * @param {32 | 64} bits @param {Record<string, string>} text
 * @param {(w: Writer) => void} other
 * @param {(p: { w: Writer, told: (name: string, args: Argument[]) => void,
 *     call: Writer['call'] }) => void} main
 * @param {Record<string, any>} [options]  of the app
 */
async function run(bits, text, other, main, options = {}){
    let noted = 0;
    const lines = Array.from({ length: 6 }, (_, k)=>`line${k}`);
    const executable = widthProgram(bits, {
        imports: {
            'msvcrt.dll': ['_open_osfhandle', '_get_osfhandle', '_fdopen', 'fgets', 'fread', 'getc',
                'feof', 'fclose', '_read', '_write', '_close', '_errno', 'memcmp'],
            'KERNEL32.dll': ['CreatePipe', 'CreateThread', 'WaitForSingleObject', 'Sleep',
                'ReadFile', 'WriteFile', 'CloseHandle', 'CreateFileA', 'SetHandleInformation',
                'CreateProcessA', 'ExitProcess'] },
        data: { reads: 8, writes: 8, asks: 8, asked: 8, file: 8, fd: 8, thread: 8, out: 8, done: 8,
            errno: 8, its: 64, startup: 104, info: 24, notes: 8 * MOST,
            ...Object.fromEntries(lines.map(name=>[name, LINE])) },
        text: { journal: JOURNAL, rt: 'rt', rb: 'rb', ...text },
        routines: { other: { args: 1, body: w=>{
            w.put(...bits === 32 ? [0x55, 0x89, 0xe5] : []); // push ebp; mov ebp, esp
            other(w);
            w.put(...bits === 32 ? [0xc9] : []); // leave
        } } },
    }, w=>{
        w.call('CreatePipe', [at('reads'), at('writes'), 0, 0]);
        w.call('CreatePipe', [at('asked'), at('asks'), 0, 0]);
        w.call('CreateThread', [0, 0, at('other'), 0, 0, 0]);
        w.keep('thread');
        main({ w, call: w.call, told(name, args){
            w.call(name, args);
            w.keep('notes', 8 * noted++);
            assert.ok(noted <= MOST);
        } });
        w.call('CreateFileA', [at('journal'), 0x40000000, 0, 0, 2, 0, 0]);
        w.keep('out');
        for (const [name, bytes] of /** @type {[string, number][]} */ ([['notes', 8 * MOST],
            ...lines.map(one=>[one, LINE])]))
        {
            w.call('WriteFile', [held('out'), at(name), bytes, at('done'), 0]);
        }
        w.call('CloseHandle', [held('out')]);
        w.exit();
    });
    const app = await createApp({ executable, exitNotice: false, ...options });
    try
    {
        await app.run({ timeoutMs: 20_000 });
        const bytes = /** @type {Uint8Array} */ (await app.files.read(JOURNAL));
        const view = new DataView(bytes.buffer, bytes.byteOffset);
        return { notes: Array.from({ length: noted }, (_, k)=>view.getUint32(8 * k, true)),
            lines: lines.map((_, k)=>String.fromCharCode(...bytes.subarray(8 * MOST + LINE * k,
                8 * MOST + LINE * (k + 1))).replace(/\0[^]*$/, '')) };
    }
    finally
    {
        await app.dispose();
    }
}

const PIECES = { p0: 'on', p1: 'e\ntw', p2: 'o\r', p3: '\nend' };
const WHOLE = Object.values(PIECES).join('');
/** The pieces a while apart. @param {Writer} w */
const written = w=>{
    for (const [name, text] of Object.entries(PIECES))
    {
        w.call('Sleep', [10]);
        w.call('WriteFile', [held('writes'), at(name), text.length, at('done'), 0]);
    }
};
/** And the end. @param {Writer} w */
const inPieces = w=>{
    written(w);
    w.call('CloseHandle', [held('writes')]);
};
/** @param {Writer} w @param {number} mode @param {string} how */
const opened = (w, mode, how)=>{
    w.call('_open_osfhandle', [held('reads'), mode]);
    w.keep('fd');
    w.call('_fdopen', [held('fd'), at(how)]);
    w.keep('file');
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    const options = { timeout: 60_000 };
    test(`a stream's lines come as they are written, text at ${bits} bits`, options, async()=>{
        const { notes, lines } = await run(bits, PIECES, inPieces, ({ w, told, call })=>{
            opened(w, O_TEXT, 'rt');
            for (let k = 0; k < 3; k++)
            {
                call('fgets', [at(`line${k}`), LINE, held('file')]);
            }
            told('fgets', [at('line3'), LINE, held('file')]);
            told('feof', [held('file')]);
            told('getc', [held('file')]);
            told('fclose', [held('file')]);
        });
        assert.deepEqual(lines.slice(0, 4), ['one\n', 'two\n', 'end', '']);
        assert.deepEqual(notes, [0, 0x10, NONE, 0]);
    });

    test(`fread waits for all it was asked for, getc for a byte, at ${bits} bits`, options,
        async()=>{
            const { notes, lines } = await run(bits, PIECES, inPieces, ({ w, told })=>{
                opened(w, O_BINARY, 'rb');
                told('getc', [held('file')]);
                told('fread', [at('line0'), 1, 7, held('file')]);
                told('fread', [at('line1'), 1, 30, held('file')]);
                told('feof', [held('file')]);
            });
            assert.deepEqual(lines.slice(0, 2), [WHOLE.slice(1, 8), WHOLE.slice(8)]);
            assert.deepEqual(notes, [WHOLE.charCodeAt(0), 7, WHOLE.length - 8, 0x10]);
        });

    test(`_read takes what there is, and nothing at the end, at ${bits} bits`, options, async()=>{
        const { notes, lines } = await run(bits, PIECES, inPieces, ({ w, told, call })=>{
            call('_open_osfhandle', [held('reads'), O_BINARY]);
            w.keep('fd');
            for (let k = 0; k < 5; k++)
            {
                told('_read', [held('fd'), at(`line${k}`), LINE]);
            }
            told('_close', [held('fd')]);
            told('CloseHandle', [held('reads')]);
        });
        assert.deepEqual(lines.slice(0, 5), [...Object.values(PIECES), '']);
        assert.deepEqual(notes, [...Object.values(PIECES).map(one=>one.length), 0, 0, 0],
            'the descriptor owned the handle');
    });

    test(`an answer is read while its writer waits for the next question, at ${bits} bits`,
        options, async()=>{
            const { notes, lines } = await run(bits, { question: 'ask\n', answer: 'yes\r\n',
                epipe: `${String.fromCharCode(EPIPE)}\0\0\0` }, w=>{
                for (let k = 0; k < 2; k++)
                {
                    w.call('ReadFile', [held('asked'), at('its'), 64, at('done'), 0]);
                    w.call('WriteFile', [held('writes'), at('answer'), 5, at('done'), 0]);
                }
                w.call('CloseHandle', [held('asked')]);
                w.call('CloseHandle', [held('writes')]);
            }, ({ w, told, call })=>{
                opened(w, O_TEXT, 'rt');
                call('_open_osfhandle', [held('asks'), O_BINARY]);
                w.keep('fd');
                for (let k = 0; k < 2; k++)
                {
                    told('_write', [held('fd'), at('question'), 4]);
                    call('fgets', [at(`line${k}`), LINE, held('file')]);
                }
                told('fgets', [at('line2'), LINE, held('file')]);
                call('WaitForSingleObject', [held('thread'), INFINITE]);
                // Nobody reads the questions now.
                told('_write', [held('fd'), at('question'), 4]);
                call('_errno');
                w.keep('errno');
                told('memcmp', [held('errno'), at('epipe'), 4]);
                told('_close', [held('fd')]);
            });
            assert.deepEqual(lines.slice(0, 3), ['yes\n', 'yes\n', '']);
            assert.deepEqual(notes, [4, 4, 0, NONE, 0, 0]);
        });

    for (const concurrency of /** @type {const} */ ([1, 2]))
    {
        test(`what a child prints is read to its end, at ${bits} bits, concurrency ${concurrency}`,
            options, async()=>{
                const child = widthProgram(bits, { imports: { 'KERNEL32.dll': ['GetStdHandle',
                    'WriteFile', 'Sleep', 'ExitProcess'] }, text: PIECES,
                data: { writes: 8, done: 8 } }, w=>{
                    w.call('GetStdHandle', [STD_OUTPUT_HANDLE]);
                    w.keep('writes');
                    written(w);
                    w.exit();
                });
                const { notes, lines } = await run(bits, { child: CHILD }, ()=>{},
                    ({ w, told, call })=>{
                        call('SetHandleInformation', [held('writes'), HANDLE_FLAG_INHERIT,
                            HANDLE_FLAG_INHERIT]);
                        // STARTUPINFO: its size, STARTF_USESTDHANDLES and hStdOutput.
                        const [size, flags, output] = bits === 32 ? [68, 44, 60] : [104, 60, 88];
                        w.store('startup', 0, size);
                        w.store('startup', flags, 0x100);
                        w.address('startup');
                        w.keep('its');
                        w.copyThrough('its', output, 'writes');
                        told('CreateProcessA', [at('child'), 0, 0, 0, 1, 0, 0, 0, at('startup'),
                            at('info')]);
                        call('CloseHandle', [held('writes')]);
                        opened(w, O_TEXT, 'rt');
                        for (let k = 0; k < 3; k++)
                        {
                            call('fgets', [at(`line${k}`), LINE, held('file')]);
                        }
                        told('fgets', [at('line3'), LINE, held('file')]);
                        told('feof', [held('file')]);
                    }, { concurrency, imagePath: 'C:\\App\\parent.exe',
                        files: [{ path: CHILD, bytes: child }] });
                assert.deepEqual(lines.slice(0, 4), ['one\n', 'two\n', 'end', '']);
                assert.deepEqual(notes, [1, 0, 0x10]);
            });
    }
}
