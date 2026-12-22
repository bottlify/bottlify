/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * FormatMessage's arguments in a program of each width: from an array and from a va_list, into
 * the program's buffer and into one made for it.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { callProgram } from '../../../tools/fixtures/call-program.mjs';
import { fixedPastFourGiB } from './fixed-base.fixture.js';

const FORMAT_MESSAGE_ALLOCATE_BUFFER = 0x100;
const FORMAT_MESSAGE_FROM_STRING = 0x400;
const FORMAT_MESSAGE_ARGUMENT_ARRAY = 0x2000;
const STD_OUTPUT_HANDLE = 0xfffffff5;

const text = (/** @type {string} */ value)=>[...value].map(c=>c.charCodeAt(0)).concat(0);

/** @param {32 | 64} bits @param {number} [imageBase] */
const messageProgram = (bits, imageBase)=>callProgram({
    bits,
    imageBase,
    imports: { 'KERNEL32.dll': ['FormatMessageA', 'GetStdHandle', 'WriteFile'] },
    cells: [],
    variables: ['length', 'output', 'made', 'list'],
    data: { format: text('<%1 %2!u! %3>'), one: text('one'), three: text('three'),
        arguments: new Array(24).fill(0), buffer: new Array(64).fill(0) },
    routines: {},
    main: p=>{
        const width = bits / 8;
        p.call('GetStdHandle', STD_OUTPUT_HANDLE);
        p.keep('output');
        p.store(p.at('arguments'), p.at('one'));
        p.store(p.at('arguments') + width, p.parameter(2));
        p.store(p.at('arguments') + 2 * width, p.at('three'));
        // What a program that does not clear it first has there.
        p.store(p.at('made'), p.parameter(5));
        p.call('FormatMessageA', FORMAT_MESSAGE_FROM_STRING | FORMAT_MESSAGE_ARGUMENT_ARRAY,
            p.at('format'), 0, 0, p.at('buffer'), 64, p.at('arguments'));
        p.keep('length');
        p.call('WriteFile', { of: 'output' }, p.at('buffer'), { of: 'length' }, p.at('length'), 0);
        p.store(p.at('list'), p.at('arguments'));
        p.call('FormatMessageA', FORMAT_MESSAGE_FROM_STRING | FORMAT_MESSAGE_ALLOCATE_BUFFER,
            p.at('format'), 0, 0, p.at('made'), 0, p.at('list'));
        p.keep('length');
        p.call('WriteFile', { of: 'output' }, { of: 'made' }, { of: 'length' }, p.at('length'), 0);
    },
});

for (const [name, executable] of /** @type {const} */ ([
    ['32-bit', messageProgram(32)],
    ['64-bit', messageProgram(64)],
    ['64-bit past 4 GiB', fixedPastFourGiB(messageProgram(64, 0x140000000))],
]))
{
    test(`FormatMessage takes its arguments at the program's width, ${name}`,
        { timeout: 60_000 }, async t=>{
            const app = await createApp({ executable });
            t.after(()=>app.dispose());
            /** @type {string[]} */
            const output = [];
            app.attachLog((/** @type {number} */ _handle, /** @type {string} */ said)=>
                output.push(said));
            await app.run({ timeoutMs: 20_000 });
            assert.equal(output.join(''), '<one 2 three><one 2 three>');
        });
}
