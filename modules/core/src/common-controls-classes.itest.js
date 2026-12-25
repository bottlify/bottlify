/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program that never loads comctl32 finds its window classes all the same, as every
 * process here does: a window of one, made by the class's own name or by a class of the
 * program's over its procedure, hears and answers what it would with the library loaded,
 * though the controls' code comes with that window's first message.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {string} text */
const ansi = text=>[...text].map(unit=>unit.charCodeAt(0)).concat(0);

const PBM_SETPOS = 0x0402;
const PBM_GETPOS = 0x0408;
/** WNDCLASSA's lpszClassName. */
const CLASS_NAME = 36;

/**
 * Exits with the position a progress bar was set to.
 *
 * @param {{ own?: boolean, late?: boolean }} how  `own`, by a class of the program's own;
 *     `late`, comctl32 loaded once the window stands
 */
const program = ({ own, late })=>buildExe({
    codeSize: 0x100,
    imports: { 'USER32.dll': ['CreateWindowExA', 'SendMessageA', 'GetClassInfoA',
        'RegisterClassA'], 'KERNEL32.dll': ['ExitProcess', 'LoadLibraryA'] },
    data: { bar: ansi('msctls_progress32'), mine: ansi('Mine'), dll: ansi('comctl32.dll'),
        info: new Array(40).fill(0) },
    code: ({ iat, at })=>[
        ...own ? [
            0x68, ...u32(at('info')), 0x68, ...u32(at('bar')), 0x6a, 0x00,
            0xff, 0x15, ...u32(iat('GetClassInfoA')),
            0xc7, 0x05, ...u32(at('info') + CLASS_NAME), ...u32(at('mine')),
            0x68, ...u32(at('info')), 0xff, 0x15, ...u32(iat('RegisterClassA')),
        ] : [],
        ...new Array(9).fill([0x6a, 0x00]).flat(), // lpParam .. dwStyle, lpWindowName: 0
        0x68, ...u32(at(own ? 'mine' : 'bar')), 0x6a, 0x00,
        0xff, 0x15, ...u32(iat('CreateWindowExA')),
        0x89, 0xc6, //                                mov esi, eax
        ...late ? [0x68, ...u32(at('dll')), 0xff, 0x15, ...u32(iat('LoadLibraryA'))] : [],
        0x6a, 0x00, 0x6a, 30, 0x68, ...u32(PBM_SETPOS), 0x56,
        0xff, 0x15, ...u32(iat('SendMessageA')),
        0x6a, 0x00, 0x6a, 0x00, 0x68, ...u32(PBM_GETPOS), 0x56,
        0xff, 0x15, ...u32(iat('SendMessageA')),
        0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

/** @param {Uint8Array} executable */
const exitOf = async executable=>{
    const app = await createApp({ executable });
    try
    {
        return await app.run({ timeoutMs: 30_000 }) >>> 0;
    }
    finally
    {
        await app.dispose();
    }
};

for (const [how, said] of /** @type {const} */ ([[{}, ''], [{ own: true }, ' of the program\'s '
    + 'own class over its procedure'], [{ late: true }, ' made before comctl32 is loaded']]))
{
    test(`a progress bar${said} works in a program that does not import comctl32`,
        { timeout: 60_000 }, async()=>assert.equal(await exitOf(program(how)), 30));
}

const WM_CREATE = 0x01;
const WM_GETMINMAXINFO = 0x24;
const WM_NCCREATE = 0x81;
const WM_NCCALCSIZE = 0x83;
/** What the programs below fold a list of numbers into. @param {number[]} numbers */
const folded = numbers=>numbers.reduce((sum, one)=>Math.imul(sum, 31) + one | 0, 0) >>> 0;
/** WNDCLASSA's lpfnWndProc, and the numbers of it that are the class's own. */
const PROCEDURE = 4;
const OWN_FIELDS = [0, 8, 12, 28]; // style, cbClsExtra, cbWndExtra, hbrBackground

/**
 * Exits with the messages a progress bar hears while CreateWindowEx makes it, folded,
 * through a procedure of the program's put over the class's own.
 *
 * @param {boolean} loads  Whether the program imports comctl32.
 */
const listening = loads=>buildExe({
    codeSize: 0x180,
    imports: { 'USER32.dll': ['CreateWindowExA', 'CallWindowProcA', 'GetClassInfoA',
        'RegisterClassA'], 'KERNEL32.dll': ['ExitProcess'],
    ...loads ? { 'COMCTL32.dll': ['InitCommonControls'] } : {} },
    data: { bar: ansi('msctls_progress32'), mine: ansi('Mine'), info: new Array(40).fill(0),
        heard: u32(0), own: u32(0) },
    code: ({ iat, at })=>{
        const procedure = [
            0x55, 0x89, 0xe5, //                      push ebp / mov ebp, esp
            0xa1, ...u32(at('heard')), 0x6b, 0xc0, 31, // imul eax, [heard], 31
            0x03, 0x45, 0x0c, 0xa3, ...u32(at('heard')), // add eax, [message] / store
            0xff, 0x75, 0x14, 0xff, 0x75, 0x10, 0xff, 0x75, 0x0c, 0xff, 0x75, 0x08,
            0xff, 0x35, ...u32(at('own')), 0xff, 0x15, ...u32(iat('CallWindowProcA')),
            0x5d, 0xc2, 16, 0, //                     pop ebp / ret 16
        ];
        return [
            0x68, ...u32(at('info')), 0x68, ...u32(at('bar')), 0x6a, 0x00,
            0xff, 0x15, ...u32(iat('GetClassInfoA')),
            0xa1, ...u32(at('info') + PROCEDURE), 0xa3, ...u32(at('own')),
            0xe8, ...u32(procedure.length), ...procedure, // call past it: its address pushed
            0x8f, 0x05, ...u32(at('info') + PROCEDURE), // pop [info.lpfnWndProc]
            0xc7, 0x05, ...u32(at('info') + CLASS_NAME), ...u32(at('mine')),
            0x68, ...u32(at('info')), 0xff, 0x15, ...u32(iat('RegisterClassA')),
            ...new Array(9).fill([0x6a, 0x00]).flat(),
            0x68, ...u32(at('mine')), 0x6a, 0x00,
            0xff, 0x15, ...u32(iat('CreateWindowExA')),
            0xff, 0x35, ...u32(at('heard')), 0xff, 0x15, ...u32(iat('ExitProcess')),
        ];
    },
});

/** Exits with what GetClassInfo says of a toolbar before any window, folded. @param {boolean} loads */
const asking = loads=>buildExe({
    codeSize: 0x100,
    imports: { 'USER32.dll': ['GetClassInfoA'], 'KERNEL32.dll': ['ExitProcess'],
        ...loads ? { 'COMCTL32.dll': ['InitCommonControls'] } : {} },
    data: { bar: ansi('ToolbarWindow32'), info: new Array(40).fill(0) },
    code: ({ iat, at })=>[
        0x68, ...u32(at('info')), 0x68, ...u32(at('bar')), 0x6a, 0x00,
        0xff, 0x15, ...u32(iat('GetClassInfoA')),
        0xf7, 0xd8, 0x19, 0xc0, 0xf7, 0xd8, //        eax = there is one
        ...OWN_FIELDS.flatMap(field=>[0x6b, 0xc0, 31, 0x03, 0x05, ...u32(at('info') + field)]),
        0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

test('a control hears its creation in Windows\' order',
    { timeout: 60_000 }, async()=>{
        const windows = folded([WM_GETMINMAXINFO, WM_NCCREATE, WM_NCCALCSIZE, WM_CREATE]);
        assert.deepEqual([await exitOf(listening(false)), await exitOf(listening(true))],
            [windows, windows]);
    });

test('GetClassInfo knows a control\'s class before any window and without comctl32',
    { timeout: 60_000 }, async()=>{
        const FACE_BRUSH = 16; // COLOR_BTNFACE + 1
        const known = folded([1, 0, 0, 0, FACE_BRUSH]);
        assert.deepEqual([await exitOf(asking(false)), await exitOf(asking(true))],
            [known, known]);
    });
