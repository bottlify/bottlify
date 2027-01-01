/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The C runtime's file and name functions called by a running program over a volume, narrow and
 * wide by the same steps, in a 32- and a 64-bit process.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { at, held, widthProgram } from '../../../tools/fixtures/width-program.mjs';

const [ENOENT, EBADF, EACCES, EINVAL, ERANGE] = [2, 9, 13, 22, 34];
const [SH_DENYRW, SH_DENYWR, SH_DENYNO] = [0x10, 0x20, 0x40];
const [O_RDWR_CREAT, READ_WRITE] = [0x102, 0x180];
const DWORD = 0xffffffff;

/**
 * @typedef {[expected: number | 'some', name: string, ...args: any[]]} Step  A call and its
 *     answer's low dword; `some` for a pointer, which is kept as `stream`.
 *
 * @param {import('node:test').TestContext} t @param {32 | 64} bits @param {boolean} wide
 * @param {Record<string, number>} buffers @param {Record<string, string>} strings
 * @param {Step[]} steps  A name and its wide twin, or one both runs call.
 */
async function agrees(t, bits, wide, buffers, strings, steps){
    const list = steps.map(([expected, name, ...args])=>{
        const [narrow, other = narrow] = name.split(' ');
        return { expected, name: wide ? other : narrow, args };
    });
    const encoded = (/** @type {string} */ text)=>[...`${text}\0`].flatMap(char=>
        (wide ? [char.charCodeAt(0) & 255, char.charCodeAt(0) >> 8] : [char.charCodeAt(0)]));
    const program = widthProgram(bits, {
        imports: { 'ucrtbase.dll': [...new Set(['_set_invalid_parameter_handler',
            ...list.map(({ name })=>name)])],
        'msvcrt.dll': ['printf'], 'KERNEL32.dll': ['ExitProcess'] },
        data: { answer: 8, stream: 8, ...buffers, ...Object.fromEntries(
            Object.entries(strings).map(([name, text])=>[name, encoded(text)])) },
        text: { format: '%d ' },
        // Told of what a function refuses; without one the runtime ends the process.
        routines: { told: { args: 0, body: ()=>{} } },
    }, w=>{
        w.call('_set_invalid_parameter_handler', [at('told')]);
        for (const { name, args, expected } of list)
        {
            w.call(name, args.map(arg=>(typeof arg === 'string' ? at(arg) : arg)));
            w.keep(expected === 'some' ? 'stream' : 'answer');
            if (expected !== 'some')
            {
                w.call('printf', [at('format'), held('answer')]);
            }
        }
        w.exit();
    });
    const app = await createApp({ executable: program, imagePath: 'C:\\game\\program.exe',
        windows: 'win10', exitNotice: false,
        files: [{ path: 'C:\\game\\old.txt', bytes: new TextEncoder().encode('one\ntwo\n') }] });
    t.after(()=>app.dispose());
    let said = '';
    app.attachLog((/** @type {number} */ _handle, /** @type {string} */ text)=>{
        said += text;
    });
    await app.run({ timeoutMs: 50_000 });
    const answers = said.trim().split(' ').map(Number);
    const asked = list.filter(({ expected })=>expected !== 'some');
    const shown = (/** @type {any} */ value)=>(value === undefined ? 'none' : Number(value) >>> 0);
    assert.deepEqual(asked.map(({ name }, i)=>`${i} ${name}: ${shown(answers[i])}`),
        asked.map(({ name, expected }, i)=>`${i} ${name}: ${shown(expected)}`));
}

const STRINGS = { old: 'old.txt', missing: 'missing.txt', fresh: 'fresh.txt', read: 'r',
    write: 'w', template: 'nameXXXXXX', plain: 'name.txt',
    stem: '\\s1c.', folder: 'C:\\game' };

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const wide of [false, true])
    {
        const title = `${bits}-bit, ${wide ? 'wide' : 'narrow'}`;
        test(`names, folders and access: ${title}`, { timeout: 60_000 }, t=>agrees(t, bits, wide,
            { made: 64, room: 600 }, STRINGS, [
                [0, '_access_s _waccess_s', 'old', 4],
                [ENOENT, '_access_s _waccess_s', 'missing', 0],
                [EINVAL, '_access_s _waccess_s', 'old', 1],
                [EINVAL, '_access_s _waccess_s', 0, 0],
                [0, '_chmod _wchmod', 'old', READ_WRITE],
                [DWORD, '_chmod _wchmod', 'missing', READ_WRITE],
                // A name of the template's length needs its terminator's room.
                [EINVAL, '_mktemp_s _wmktemp_s', 'plain', 9],
                [0, 'strlen wcslen', 'plain'],
                [0, '_mktemp_s _wmktemp_s', 'template', 11],
                [10, 'strlen wcslen', 'template'],
                [ERANGE, 'tmpnam_s _wtmpnam_s', 'made', 5],
                [EINVAL, 'tmpnam_s _wtmpnam_s', 0, 20],
                [0, 'tmpnam_s _wtmpnam_s', 'made', 20],
                [0, 'strncmp wcsncmp', 'made', 'stem', 5],
                [3, '_getdrive'],
                [0, '_chdrive', 3],
                [DWORD, '_chdrive', 0],
                [DWORD, '_chdrive', 26],
                ['some', '_getdcwd _wgetdcwd', 3, 'room', 260],
                [0, 'strcmp wcscmp', 'room', 'folder'],
                [0, '_getdcwd _wgetdcwd', 0, 'room', 3],
                [0, '_getdcwd _wgetdcwd', 26, 'room', 260],
                ['some', '_findfirst32 _wfindfirst32', 'old', 'room'],
                [DWORD, '_findnext32 _wfindnext32', { of: 'stream' }, 'room'],
                [DWORD, '_findfirst32i64 _wfindfirst32i64', 'missing', 'room'],
                [DWORD, '_findfirst64i32 _wfindfirst64i32', 'missing', 'room'],
            ]));

        test(`streams opened again, refused and temporary: ${title}`, { timeout: 60_000 },
            t=>agrees(t, bits, wide, { other: 8, line: 64 }, STRINGS, [
                ['some', 'fopen _wfopen', 'old', 'read'],
                [0, 'freopen_s _wfreopen_s', 'other', 'old', 'read', { of: 'stream' }],
                [0, 'clearerr_s', { of: 'stream' }],
                [EINVAL, 'clearerr_s', 0],
                [EINVAL, 'freopen_s _wfreopen_s', 0, 'old', 'read', { of: 'stream' }],
                [ENOENT, 'freopen_s _wfreopen_s', 'other', 'missing', 'read', { of: 'stream' }],
                [0, 'tmpfile_s', 'other'],
                [EINVAL, 'tmpfile_s', 0],
                [1, '_rmtmp'],
                [0, '_rmtmp'],
                // stdin is the file: its lines come without their ends, and then none.
                ['some', '__acrt_iob_func', 0],
                [0, 'freopen_s _wfreopen_s', 'other', 'old', 'read', { of: 'stream' }],
                [0, 'gets_s _getws_s', 'line', 3],
                [0, 'strlen wcslen', 'line'],
            ]));

        test(`a file is shared as its open says: ${title}`, { timeout: 60_000 },
            t=>agrees(t, bits, wide, { other: 8, fd: 8 }, { ...STRINGS, both: 'r+' }, [
                // fopen lets others read and write; fopen_s of a file to write, neither.
                ['some', 'fopen _wfopen', 'old', 'read'],
                [0, 'fopen_s _wfopen_s', 'other', 'old', 'read'],
                [0, 'fclose', { of: 'other' }],
                ['some', 'fopen _wfopen', 'old', 'both'],
                [EACCES, 'fopen_s _wfopen_s', 'other', 'old', 'both'],
                [0, 'fclose', { of: 'stream' }],
                [0, '_sopen_s _wsopen_s', 'fd', 'old', 0, SH_DENYWR, 0],
                [0, 'fopen _wfopen', 'old', 'both'],
                ['some', 'fopen _wfopen', 'old', 'read'],
                [0, '_close', { of: 'fd' }],
                ['some', '_fsopen _wfsopen', 'old', 'both', SH_DENYNO],
                [0, '_fsopen _wfsopen', 'old', 'read', SH_DENYRW],
                [0, '_fsopen _wfsopen', 'old', 'read', 0],
            ]));

        test(`descriptors sized, masked and described: ${title}`, { timeout: 60_000 },
            t=>agrees(t, bits, wide, { fd: 8, other: 8, record: 600, mask: 8 }, STRINGS, [
                [EINVAL, '_sopen_dispatch _wsopen_dispatch', 'fresh', O_RDWR_CREAT, 0x40, 0xff,
                    'fd', 1],
                [0, '_sopen_dispatch _wsopen_dispatch', 'fresh', O_RDWR_CREAT, 0x40, 0xff, 'fd', 0],
                [0, '_chsize_s', { of: 'fd' }, 100, ...bits === 32 ? [0] : []],
                [EINVAL, '_sopen_s _wsopen_s', 'other', 'fresh', O_RDWR_CREAT, 0x40, 0xff],
                [0, '_commit', { of: 'fd' }],
                [EBADF, '_chsize_s', 77, 100, ...bits === 32 ? [0] : []],
                [DWORD, '_commit', 77],
                [0, '_stat32 _wstat32', 'fresh', 'record'],
                [0, '_stat32i64 _wstat32i64', 'fresh', 'record'],
                [0, '_fstat32i64', { of: 'fd' }, 'record'],
                [0, '_umask_s', READ_WRITE, 'mask'],
                [READ_WRITE, '_umask', 0],
                [EINVAL, '_umask_s', 1, 'mask'],
                [EINVAL, '_umask_s', 0, 0],
            ]));
    }
}
