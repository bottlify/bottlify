/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime's streams over what is no file of the volume's: a pipe of its own, at once and
 * written piece by piece as it is read, the standard input, and the devices opened by their names:
 * the null one, which takes every write and has nothing to read, and the console. A stream reads
 * ahead and asks what tells of a change of its file, which none has: asked of a pipe, the question
 * ended the run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { JOURNAL, programOf, wordsOf } from '../../../tools/fixtures/file-programs.mjs';

const [O_RDWR, O_BINARY, O_TEXT] = [2, 0x8000, 0x4000];
const [GENERIC_WRITE, OPEN_EXISTING, FILE_TYPE_CHAR] = [0x40000000, 3, 2];
/** The program's memory: what is read, and past it a pipe's two ends. */
const GOT = 0x20000000;
const ENDS = GOT + 0x800;
const text = (/** @type {string} */ value)=>({ text: value });
const four = (/** @type {string} */ value)=>[...value.padEnd(4, '\0')].reduce((word, c, k)=>
    word | c.charCodeAt(0) << 8 * k, 0) >>> 0;

/** A program's steps, and what it notes of them. */
function journal(dll = 'msvcrt.dll'){
    /** @type {any[]} */
    const steps = [{ call: 'VirtualAlloc', with: [GOT, 0x8000, 0x3000, 4], into: 'area' }];
    /** @type {[string, number][]} */
    const expected = [];
    const call = (/** @type {string} */ name, /** @type {any[]} */ args, into = 'answer')=>
        void steps.push({ call: name, dll, with: args, into });
    /** The call, and its answer's low dword. @param {string} name @param {any[]} args
     * @param {number} answer */
    const told = (name, args, answer)=>{
        call(name, args);
        steps.push({ note: 'answer' });
        expected.push([name, answer >>> 0]);
    };
    /** What the buffer holds from its start. @param {string} bytes */
    const got = bytes=>{
        for (let at = 0; at < bytes.length; at += 4)
        {
            steps.push({ peek: 'area', at });
            expected.push([`the bytes at ${at}`, four(bytes.slice(at, at + 4))]);
        }
    };
    return { steps, expected, call, told, got };
}
/** @typedef {ReturnType<typeof journal>} Journal */

/** A pipe's two ends, the reading one a stream's. @param {Journal} j @param {number} mode
 * @param {string} how */
const piped = ({ call, told }, mode, how)=>{
    told('_pipe', [ENDS, 256, mode], 0);
    call('_fdopen', [3, text(how)], 'file');
};
const FILE = { of: 'file' };

/** What each says on the console, where it says something. @type {Record<string, string>} */
const SAID = {
    'the output sent to the null device and back': 'seen again and again',
};
/** The null device by every kind of name it has. */
const NULS = ['NUL', 'nul', '\\\\.\\NUL', 'C:\\no such folder\\nul.txt'];

/** @type {Record<string, (j: Journal, bits: 32 | 64) => void>} */
const PROGRAMS = {
    ...Object.fromEntries(NULS.map(name=>[`a stream on ${name}`, (/** @type {Journal} */ j)=>{
        const { told, call } = j;
        for (const mode of ['wb', 'w', 'ab', 'r+b'])
        {
            call('fopen', [text(name), text(mode)], 'file');
            told('fwrite', [text('hello world'), 1, 11, FILE], 11);
            told('fflush', [FILE], 0);
            told('ferror', [FILE], 0);
            told('fclose', [FILE], 0);
        }
        call('fopen', [text(name), text('rb')], 'file');
        told('fread', [GOT, 1, 4, FILE], 0);
        told('feof', [FILE], 0x10);
        told('getc', [FILE], 0xffffffff);
        told('fgets', [GOT, 8, FILE], 0);
        told('fclose', [FILE], 0);
    }])),
    'a descriptor on the null device'(j){
        const { told } = j;
        told('_open', [text('NUL'), O_RDWR | O_BINARY], 3);
        told('_write', [3, text('hello'), 5], 5);
        told('_write', [3, text('hello'), 5], 5);
        told('_read', [3, GOT, 5], 0);
        told('_isatty', [3], 0x40);
        told('_dup', [3], 4);
        told('_close', [3], 0);
        told('_write', [4, text('hello'), 5], 5);
        told('_close', [4], 0);
        told('_write', [4, text('hello'), 5], 0xffffffff);
    },
    'the null device handed between the runtime and kernel32'(j){
        const { told, call, steps, expected } = j;
        /** @param {string} name @param {any[]} args @param {number} answer */
        const system = (name, args, answer)=>{
            steps.push({ call: name, with: args, into: 'answer' }, { note: 'answer' });
            expected.push([name, answer]);
        };
        told('_open', [text('NUL'), O_RDWR | O_BINARY], 3);
        call('_get_osfhandle', [3], 'handle');
        system('GetFileType', [{ of: 'handle' }], FILE_TYPE_CHAR);
        system('WriteFile', [{ of: 'handle' }, text('hello'), 5, GOT, 0], 1);
        told('_write', [3, text('hello'), 5], 5);
        told('_close', [3], 0);
        system('WriteFile', [{ of: 'handle' }, text('hello'), 5, GOT, 0], 0);
        steps.push({ call: 'CreateFileA', with: [text('NUL'), GENERIC_WRITE, 0, 0, OPEN_EXISTING,
            0, 0], into: 'handle' });
        told('_open_osfhandle', [{ of: 'handle' }, 0], 3);
        told('_write', [3, text('hello'), 5], 5);
        told('_close', [3], 0);
        system('WriteFile', [{ of: 'handle' }, text('hello'), 5, GOT, 0], 0);
    },
    'a pipe of kernel32\'s and a socket, which the runtime makes no descriptor of'(j){
        const { told, steps, expected } = j;
        // That each is a handle its own close says.
        const closed = (/** @type {any} */ call, /** @type {number} */ answer)=>{
            steps.push({ ...call, with: [{ of: 'end' }], into: 'made' }, { note: 'made' });
            expected.push([call.call, answer]);
        };
        steps.push({ call: 'CreatePipe', with: [ENDS, ENDS + 8, 0, 0], into: 'made' },
            { call: 'MulDiv', with: [0, 1, 1], into: 'end' },
            { call: 'RtlMoveMemory', with: [{ to: 'v:end' }, ENDS, 4], into: 'made' });
        told('_open_osfhandle', [{ of: 'end' }, 0], 0xffffffff);
        closed({ call: 'CloseHandle' }, 1);
        steps.push({ call: 'WSAStartup', dll: 'WS2_32.dll', with: [0x202, GOT], into: 'made' },
            { call: 'socket', dll: 'WS2_32.dll', with: [2, 1, 6], into: 'end' });
        told('_open_osfhandle', [{ of: 'end' }, 0], 0xffffffff);
        closed({ call: 'closesocket', dll: 'WS2_32.dll' }, 0);
    },
    'the output sent to the null device and back'(j, bits){
        const { told, call } = j;
        const printed = (/** @type {string} */ value)=>told('printf', [text(value)], value.length);
        call('__iob_func', [], 'iob');
        printed('seen');
        for (const [name, mode, value] of [['NUL', 'w', 'hidden'], ['CONOUT$', 'w', ' again'],
            ['nul', 'w', 'hidden'], ['CON', 'wt', ' and again']])
        {
            call('freopen', [text(name), text(mode), { of: 'iob', plus: bits === 32 ? 32 : 48 }],
                'again');
            printed(value);
        }
    },
    'a pipe read by fread, to its end'(j){
        const { told, got, call } = j;
        piped(j, O_BINARY, 'rb');
        told('_write', [4, text('hello world'), 11], 11);
        told('_close', [4], 0);
        told('fread', [GOT, 1, 4, FILE], 4);
        got('hell');
        told('fread', [GOT, 1, 64, FILE], 7);
        got('o wo');
        told('feof', [FILE], 0x10);
        told('fread', [GOT, 1, 4, FILE], 0);
        call('fclose', [FILE]);
    },
    'a pipe read by getc, ungetc and fgets'(j){
        const { told, got } = j;
        piped(j, O_BINARY, 'rb');
        told('_write', [4, text('one\ntwo\nend'), 11], 11);
        told('getc', [FILE], 0x6f);
        told('ungetc', [0x6f, FILE], 0x6f);
        told('_close', [4], 0);
        j.call('fgets', [GOT, 32, FILE]);
        got('one\n');
        j.call('fgets', [GOT, 32, FILE]);
        got('two\n');
        j.call('fgets', [GOT, 32, FILE]);
        got('end');
        told('fgets', [GOT, 32, FILE], 0);
        told('getc', [FILE], 0xffffffff);
    },
    'a pipe written piece by piece as it is read'(j){
        const { told, got, call } = j;
        piped(j, O_BINARY, 'rb');
        told('_write', [4, text('abcde'), 5], 5);
        told('getc', [FILE], 0x61);
        told('_write', [4, text('fghij'), 5], 5);
        told('fread', [GOT, 1, 4, FILE], 4);
        got('bcde');
        told('fread', [GOT, 1, 5, FILE], 5);
        got('fghi');
        told('fread', [GOT, 1, 4, FILE], 0);
        told('_write', [4, text('klmn'), 4], 4);
        call('clearerr', [FILE]);
        told('fread', [GOT, 1, 4, FILE], 4);
        got('klmn');
    },
    'a pipe of more than is read ahead at once'(j){
        const { told, got, call } = j;
        piped(j, O_BINARY, 'rb');
        for (const byte of [0x61, 0x62, 0x63])
        {
            call('memset', [GOT + 0x1000, byte, 5000]);
            told('_write', [4, GOT + 0x1000, 5000], 5000);
        }
        told('fread', [GOT + 0x1000, 1, 4998, FILE], 4998);
        told('fread', [GOT, 1, 8, FILE], 8);
        got('aabbbbbb');
        told('fread', [GOT + 0x1000, 4, 1248, FILE], 1248);
        told('fread', [GOT, 1, 4, FILE], 4);
        got('bbcc');
        told('fread', [GOT + 0x1000, 1, 20_000, FILE], 4998);
        told('getc', [FILE], 0xffffffff);
    },
    'a text pipe\'s lines'(j){
        const { told, got } = j;
        piped(j, O_TEXT, 'rt');
        told('_setmode', [4, O_BINARY], O_TEXT);
        told('_write', [4, text('a\r\nb\r\n'), 6], 6);
        told('_close', [4], 0);
        j.call('fgets', [GOT, 32, FILE]);
        got('a\n');
        told('getc', [FILE], 0x62);
        told('getc', [FILE], 0x0a);
        told('getc', [FILE], 0xffffffff);
    },
    'the standard input with nothing there'(j){
        const { told, call } = j;
        call('__iob_func', [], 'file');
        told('fread', [GOT, 1, 4, FILE], 0);
        told('getc', [FILE], 0xffffffff);
        told('fgets', [GOT, 8, FILE], 0);
    },
};

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const [name, body] of Object.entries(PROGRAMS))
    {
        for (const streamWords of [true, false])
        {
            test(`${name}, ${bits} bits, ${streamWords ? 'the guest reading' : 'the host alone'}`,
                { timeout: 60_000 }, async()=>{
                    const j = journal();
                    body(j, bits);
                    const app = await createApp({ executable: programOf(bits, j.steps),
                        exitNotice: false, cpu: { cores: 1 },
                        ...streamWords ? {} : { win32: { handleWords: false } } });
                    /** @type {string[]} */
                    const output = [];
                    app.on('output', (/** @type {any} */ payload)=>void output.push(payload.text));
                    try
                    {
                        await app.run({ timeoutMs: 30_000 });
                        const words = /** @type {number[]} */ (
                            wordsOf(await app.files.read(JOURNAL)));
                        assert.deepEqual(j.expected.map(([what], k)=>[what, words[k]]),
                            j.expected);
                        assert.equal(output.join(''), SAID[name] ?? '');
                        for (const made of ['C:\\NUL', 'C:\\CON', 'C:\\CONOUT$'])
                        {
                            assert.equal(await app.files.read(made), null, `${made} is no file`);
                        }
                    }
                    finally
                    {
                        await app.dispose();
                    }
                });
        }
    }
}
