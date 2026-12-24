/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every form of printf and scanf over its limits (`test/fixtures/src/textforms.c`): the answer,
 * errno, how often the invalid-parameter handler ran, and what is left in the buffer, `.` a
 * terminator and `#` what was there before. The forms of one kind answer alike, narrow and wide,
 * a list or a locale taken or not; the values below are what a 2013 runtime answers.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createApp } from './app.js';

const NAME = /^_*(v?)(sn|sc|[fsc]?)(w?)(printf|scanf)(?:_([spc]))?(_l)?$/;

/** A buffer's printers, "%d|%s|%.2f" of 42, "text" and 1.5: the calls, then each one's line. */
const TO_BUFFER = {
    s: {
        'room for 32': '12 0 0 42|text|1.50.',
        'no format': '-1 22 1 ',
        'a conversion of no kind, %y': '-1 22 1 .',
        'room for the text and its terminator': '12 0 0 42|text|1.50.',
        'room for the text alone': '-1 34 1 .2|text|1.5.',
        'room for 5': '-1 34 1 .2|t.',
        'room for 1': '-1 34 1 .',
        'room for none': '-1 22 1 ',
        'no buffer of 32': '-1 22 1 ',
        'no buffer of none': '-1 22 1 ',
    },
    p: {
        'room for 32': '12 0 0 42|text|1.50.',
        'by position, "%2$s|%1$d|%3$.2f"': '12 0 0 text|42|1.50.',
        'no format': '-1 22 1 ',
        'a conversion of no kind': '-1 22 1 ',
        'one of two by position': '-1 22 1 ',
        'the third alone': '-1 22 1 ',
        'by position, room for the terminator': '12 0 0 text|42|1.50.',
        'by position, room for the text alone': '-1 34 0 text|42|1.5.',
        'by position, room for 5': '-1 34 0 text.',
        'by position, room for 1': '-1 34 0 .',
        'by position, room for none': '-1 34 0 ',
        'no buffer of 32': '-1 22 1 ',
        'no buffer of none: the length': '12 0 0 ',
    },
    c: {
        'room for 32': '12 0 0 42|text|1.50.',
        'no format': '-1 22 1 ',
        'a conversion of no kind': '4 0 0 y|42.',
        'room for the text and its terminator': '12 0 0 42|text|1.50.',
        'room for the text alone': '-1 34 0 42|text|1.5.',
        'room for 5': '-1 34 0 42|t.',
        'room for 1': '-1 34 0 .',
        'room for none': '-1 34 0 ',
        'no buffer of 32': '-1 22 1 ',
        'no buffer of none: the length': '12 0 0 ',
    },
    '': {
        'room for 32': '12 0 0 42|text|1.50.',
        'no format': '-1 22 1 ',
        'a conversion of no kind': '4 0 0 y|42.',
        'room for the text and its terminator': '12 0 0 42|text|1.50.',
        'room for the text alone': '12 34 0 42|text|1.50',
        'room for 5': '-1 34 0 42|te',
        'room for 1': '-1 34 0 4',
        'room for none': '-1 34 0 ',
        'no buffer of 32': '-1 22 1 ',
        'no buffer of none: the length': '12 0 0 ',
    },
};

/** `_snprintf_s`, which takes a count beside the room; `_TRUNCATE` where none is said. */
const COUNTED = {
    'room for 32, 31 at most': '12 0 0 42|text|1.50.',
    'no format': '-1 22 1 ',
    'a conversion of no kind': '-1 22 1 .',
    'room for the text and its terminator': '12 0 0 42|text|1.50.',
    'room for the text alone': '-1 0 0 42|text|1.5.',
    'room for 5': '-1 0 0 42|t.',
    'room for 1': '-1 0 0 .',
    'room for none': '-1 22 1 ',
    'no buffer of 32': '-1 22 1 ',
    'no buffer of none, none at most': '0 0 0 ',
    'room for 32, 3 at most': '-1 0 0 42|.',
    'room for 5, 3 at most': '-1 0 0 42|.',
    'room for 5, 4 at most': '-1 0 0 42|t.',
    'room for 5, 5 at most': '-1 34 1 .2|t.',
    'room for 5, 31 at most': '-1 34 1 .2|t.',
    'room for 32, none at most': '-1 0 0 .',
    'room for none, none at most': '-1 22 1 ',
};

/** `_swprintf_c` and `_snprintf_c` with neither a list nor a locale empty a buffer too small. */
const EMPTIED = { ...TO_BUFFER.c, 'room for the text alone': '-1 34 0 .2|text|1.50',
    'room for 5': '-1 34 0 .2|te', 'room for 1': '-1 34 0 .', 'room for none': '-1 34 0 .' };

/** The scans, by "%d %s %lf" where no other format is said: what is stored in each after. */
const SCANS = {
    '42 text 1.5': '3 0 0 42 150 text.',
    'room for 5, or 9 characters read': '3 0 0 42 150 text.',
    'room for 4, or 5 characters read': '3 0 0 42 150 text.',
    'nothing to read': '-1 0 0 -1 -100 ',
    'no number': '0 0 0 -1 -100 ',
    '%3c, room for 3': '2 0 0 42 -100 tex',
    '%3c, room for 2': '2 0 0 42 -100 tex',
    '%[a-t]': '2 0 0 42 -100 te.',
    'no format': '-1 22 1 -1 -100 ',
};
const SECURE_SCANS = { ...SCANS, 'room for 4, or 5 characters read': '1 12 0 42 -100 .ex',
    '%3c, room for 2': '1 12 0 42 -100 .e' };
const CUT_SCANS = { 'room for 5, or 9 characters read': '3 0 0 42 100 text.',
    'room for 4, or 5 characters read': '2 0 0 42 -100 te.' };

/**
 * What a form answers, call by call.
 *
 * @param {string} name @returns {Record<string, string>}
 */
function wantedOf(name){
    const [, list, at, , verb, how = '', locale] = /** @type {RegExpExecArray} */ (NAME.exec(name));
    const kind = /** @type {keyof typeof TO_BUFFER} */ (how);
    if (verb === 'scanf')
    {
        return { ...how === 's' ? SECURE_SCANS : SCANS, ...at === 'sn' ? CUT_SCANS : {} };
    }
    if ((at === 'sn' || at === 's') && (at === 'sn' || how !== ''))
    {
        return at === 'sn' && how === 's' ? COUNTED
            : how === 'c' && !list && !locale ? EMPTIED : TO_BUFFER[kind];
    }
    // No room to be short of: the calls that give the text and a format to refuse. What only
    // counts leaves nothing in the buffer, a file has the text and no terminator.
    const calls = Object.entries(TO_BUFFER[kind]).slice(0, how === 'p' ? 6 : 3);
    return Object.fromEntries(calls.map(([call, line])=>[call, at === 's' ? line
        : at === 'sc' ? line.replace(/[^ ]*$/, '') : line.replace(/\.$/, '')]));
}

/**
 * What another runtime answers where 2013's gives a line. A text cut short is told by errno in
 * 2013's alone, as far as is known; msvcrt.dll has no handler of invalid parameters, and its
 * wide scans of a string answer none assigned for the end of the input.
 *
 * @param {string} library @param {string} form @param {string} line
 */
function asOf(library, form, line){
    if (library === 'MSVCR120.dll')
    {
        return line;
    }
    const told = /^_?v?snw?printf(_l)?$/.test(form) ? line.replace(/^(\S+) 34/, '$1 0') : line;
    return library !== 'msvcrt.dll' ? told : told.replace(/^(\S+ \S+) \d/, '$1 0')
        .replace(/^-1 0 0 -1/, /^_?sn?wscanf/.test(form) ? '0 0 0 -1' : '$&');
}

for (const [library, exported] of /** @type {const} */ (
    [['MSVCR120.dll', 144], ['MSVCR90.dll', 142], ['MSVCR80.dll', 142], ['msvcrt.dll', 119]]))
{
    for (const [name, bits] of /** @type {const} */ ([['textforms', 32], ['textforms64', 64]]))
    {
        test(`every printf and scanf of ${library} over its limits, ${bits} bits`,
            { timeout: 60000 }, async t=>{
                const app = await createApp({ commandLine: `forms.exe ${library}`,
                    executable: new Uint8Array(await readFile(
                        new URL(`../test/fixtures/${name}.exe`, import.meta.url))) });
                t.after(()=>app.dispose());
                let output = '';
                app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
                    output += text;
                });
                assert.equal(await app.run({ timeoutMs: 50000 }), 0);
                /** @type {Map<string, string[]>} */
                const answered = new Map();
                for (const line of output.split('\r\n').filter(Boolean))
                {
                    const [form] = line.split(' ');
                    answered.set(form, [...answered.get(form) ?? [],
                        line.slice(form.length + 1).replace(/#+$/, '')]);
                }
                assert.equal(answered.size, exported, 'the names the library exports');
                for (const [form, lines] of answered)
                {
                    const wanted = Object.entries(wantedOf(form)).map(([call, line])=>[call,
                        asOf(library, form, line)]);
                    assert.deepEqual(lines.map((line, at)=>[wanted[at]?.[0], line]), wanted, form);
                }
            });
    }
}
