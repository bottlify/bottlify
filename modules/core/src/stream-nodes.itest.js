/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime's streams over what is no file of the volume's: a pipe of its own, at once and
 * written piece by piece as it is read, and the standard input. A stream reads ahead and asks what
 * tells of a change of its file, which neither has: asked of a pipe, the question ended the run.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { JOURNAL, programOf, wordsOf } from '../../../tools/fixtures/file-programs.mjs';

const [O_BINARY, O_TEXT] = [0x8000, 0x4000];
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

/** @type {Record<string, (j: Journal) => void>} */
const PROGRAMS = {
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
                    body(j);
                    const app = await createApp({ executable: programOf(bits, j.steps),
                        exitNotice: false, cpu: { cores: 1 },
                        ...streamWords ? {} : { win32: { handleWords: false } } });
                    try
                    {
                        await app.run({ timeoutMs: 30_000 });
                        const words = /** @type {number[]} */ (
                            wordsOf(await app.files.read(JOURNAL)));
                        assert.deepEqual(j.expected.map(([what], k)=>[what, words[k]]),
                            j.expected);
                    }
                    finally
                    {
                        await app.dispose();
                    }
                });
        }
    }
}
