/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library a program first asks for late has its code, its x86 routines with
 * it, before the first call into it - by LoadLibrary and GetProcAddress, and
 * through a delay-load table, bound before the program runs. One whose code
 * does not come is a load that fails, said as a loss: never a library whose
 * functions are not there.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { createApp } from './app.js';
import { libraryPlaces } from './process/library-layout.js';
import { parsePe, rvaToFileOffset } from './layers/loader/internal/pe.js';
import { guidBytes } from './system/guid.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

const LIBRARY = 'd3dx9_30.dll';
/** D3DXVec3Normalize(out, vector): a routine of the guest's own at both widths. */
const NORMALIZE = 'D3DXVec3Normalize';
const VECTOR = [3, 0, 4];
/** The first of its answer's three floats, as the program's exit code gives it. */
const ANSWER = new Uint32Array(Float32Array.of(0.6).buffer)[0];
const ERROR_MOD_NOT_FOUND = 126;
const DIR_IMPORT = 1;
const DIR_DELAY_IMPORT = 13;

/** @param {number} value */
const u32 = value=>[value & 0xff, value >>> 8 & 0xff, value >>> 16 & 0xff, value >>> 24 & 0xff];
/** @param {string} text */
const cString = text=>[...text].map(c=>c.charCodeAt(0)).concat(0);

/**
 * A program that normalizes a vector through the late library and exits with
 * the first float - or, where the library does not load, with GetLastError.
 *
 * @param {32 | 64} bits @param {'LoadLibrary' | 'delay'} how
 */
function program(bits, how){
    /** Where the delay-load table goes. */
    let table = 0;
    const executable = buildExe({
        bits, codeSize: 0x120,
        imports: { 'KERNEL32.dll': ['LoadLibraryA', 'GetProcAddress', 'GetLastError',
            'ExitProcess'], ...how === 'delay' ? { [LIBRARY]: [NORMALIZE] } : {} },
        data: { library: cString(LIBRARY), name: cString(NORMALIZE),
            vector: [...new Uint8Array(Float32Array.from(VECTOR).buffer)],
            out: new Array(16).fill(0), routine: new Array(8).fill(0),
            delay: new Array(64).fill(0), handle: new Array(8).fill(0) },
        code: ({ iat, at, code })=>{
            table = at('delay');
            /** @type {number[]} */
            const bytes = [];
            /** @param {number[]} op @param {number} to  An operand at an address. */
            const with_ = (op, to)=>void bytes.push(...op, ...u32(bits === 32 ? to
                : to - (code(bytes.length) + op.length + 4)));
            /** The first two arguments' addresses. @param {number} first @param {number} [second] */
            const pass = (first, second)=>{
                if (bits === 32)
                {
                    bytes.push(...second === undefined ? [] : [0x68, ...u32(second)],
                        0x68, ...u32(first));
                    return;
                }
                with_([0x48, 0x8d, 0x0d], first);
                if (second !== undefined)
                {
                    with_([0x48, 0x8d, 0x15], second);
                }
            };
            if (bits === 64)
            {
                bytes.push(0x48, 0x83, 0xec, 0x28);
            }
            if (how === 'LoadLibrary')
            {
                pass(at('library'));
                with_([0xff, 0x15], iat('LoadLibraryA'));
                bytes.push(...bits === 64 ? [0x48] : [], 0x85, 0xc0, 0x75, 0); // jnz found
                const jump = bytes.length;
                with_([0xff, 0x15], iat('GetLastError'));
                bytes.push(...bits === 32 ? [0x50] : [0x89, 0xc1]);
                with_([0xff, 0x15], iat('ExitProcess'));
                bytes[jump - 1] = bytes.length - jump;
                if (bits === 32)
                {
                    bytes.push(0x68, ...u32(at('name')), 0x50);
                }
                else
                {
                    bytes.push(0x48, 0x89, 0xc1);
                    with_([0x48, 0x8d, 0x15], at('name'));
                }
                with_([0xff, 0x15], iat('GetProcAddress'));
                with_(bits === 32 ? [0xa3] : [0x48, 0x89, 0x05], at('routine'));
            }
            pass(at('out'), at('vector'));
            with_([0xff, 0x15], how === 'delay' ? iat(NORMALIZE) : at('routine'));
            with_(bits === 32 ? [0xff, 0x35] : [0x8b, 0x0d], at('out'));
            with_([0xff, 0x15], iat('ExitProcess'));
            return bytes;
        },
    });
    return how === 'delay' ? delayed(executable, bits, table) : executable;
}

/**
 * The image with its last library imported through a delay-load table: the
 * same name, thunks and slots, named by a descriptor of the other kind.
 *
 * @param {Uint8Array} file @param {32 | 64} bits
 * @param {number} table  Room for the table, by its address.
 */
function delayed(file, bits, table){
    const image = parsePe(file, { bits });
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const offsetOf = (/** @type {number} */ rva)=>rvaToFileOffset(image, rva);
    const second = offsetOf(image.directories[DIR_IMPORT].address) + 20;
    const [thunks, name, slots] = [0, 12, 16].map(at=>view.getUint32(second + at, true));
    const at = table - image.imageBase;
    const directory = view.getUint32(0x3c, true) + 24 + (bits === 64 ? 112 : 96)
        + DIR_DELAY_IMPORT * 8;
    view.setUint32(directory, at, true);
    view.setUint32(directory + 4, 64, true);
    // grAttrs dlattrRva, szName, phmod (past the table's two entries), pIAT, pINT.
    [1, name, at + 64, slots, thunks].forEach((word, i)=>
        view.setUint32(offsetOf(at) + i * 4, word, true));
    file.fill(0, second, second + 20);
    return file;
}

for (const bits of /** @type {const} */ ([32, 64]))
{
    for (const how of /** @type {const} */ (['LoadLibrary', 'delay']))
    {
        for (const concurrency of /** @type {const} */ ([1, 2]))
        {
            test(`${bits}-bit: a library first reached by ${how} has its code, executors: ${
                concurrency}`, { timeout: 60000 }, async t=>{
                const app = await createApp({ executable: program(bits, how), concurrency });
                t.after(()=>app.dispose());
                assert.equal((await app.run({ timeoutMs: 30000 })) >>> 0, ANSWER);
            });
        }
    }

    test(`${bits}-bit: a library whose code does not come fails to load, and the journal says so`,
        { timeout: 60000 }, async t=>{
            /** @type {any[]} */
            const lost = [];
            const app = await createApp(/** @type {any} */ ({
                executable: program(bits, 'LoadLibrary'),
                libraryPlaces: { ...libraryPlaces(bits), measure: (/** @type {any[]} */ all)=>{
                    all.filter(({ name })=>name === LIBRARY).forEach(record=>{
                        record.bring = ()=>Promise.reject(new Error('the network is gone'));
                    });
                } },
            }));
            t.after(()=>app.dispose());
            app.on('loss', (/** @type {any} */ payload)=>lost.push(payload));
            assert.equal(await app.run({ timeoutMs: 30000 }), ERROR_MOD_NOT_FOUND);
            assert.equal(lost.length, 1);
            assert.match(lost[0].detail, /d3dx9_30\.dll.*the network is gone/);
        });
}

/** REGDB_E_CLASSNOTREG. */
const ABSENT = 0x80040154;
const UNKNOWN = guidBytes('{00000000-0000-0000-C000-000000000046}');

/** A program that exits with what CoCreateInstance of a class answers. @param {string} clsid */
const creates = clsid=>buildExe({
    imports: { 'KERNEL32.dll': ['ExitProcess'], 'ole32.dll': ['CoInitialize', 'CoCreateInstance'] },
    data: { clsid: [...guidBytes(clsid)], iid: [...UNKNOWN], out: new Array(8).fill(0) },
    code: ({ iat, at })=>[
        0x6a, 0, 0xff, 0x15, ...u32(iat('CoInitialize')),
        0x68, ...u32(at('out')), 0x68, ...u32(at('iid')), 0x6a, 1, 0x6a, 0,
        0x68, ...u32(at('clsid')), 0xff, 0x15, ...u32(iat('CoCreateInstance')),
        0x50, 0xff, 0x15, ...u32(iat('ExitProcess')),
    ],
});

test('urlmon\'s managers are made by their classes, in a program that never loaded it', async()=>{
    for (const clsid of ['{7B8A2D94-0AC9-11D1-896C-00C04FB6BFC4}',
        '{7B8A2D95-0AC9-11D1-896C-00C04FB6BFC4}'])
    {
        const app = await createApp(/** @type {any} */ ({ executable: creates(clsid) }));
        try
        {
            assert.equal(await app.run({ timeoutMs: 30000 }) >>> 0, 0, clsid);
        }
        finally
        {
            await app.dispose();
        }
    }
});

test('a class of a later Windows is not registered, and its server is not asked for', async()=>{
    /** @type {string[]} */
    const loaded = [];
    const hooks = registerHooks({ load(url, context, next){
        loaded.push(url);
        return next(url, context);
    } });
    try
    {
        // MMDevAPI's enumerator and the Games Explorer came with Vista, the firewall's manager
        // with XP.
        for (const [clsid, server, windows, answer] of /** @type {const} */ ([
            ['{BCDE0395-E52F-467C-8E3D-C4579291692E}', '/mmdevapi.js', 'winxp', ABSENT],
            ['{BCDE0395-E52F-467C-8E3D-C4579291692E}', '/mmdevapi.js', 'win7', 0],
            ['{304CE942-6E39-40D8-943A-B913C40C9CD4}', '/hnetcfg/functions.js', 'win2000', ABSENT],
            ['{304CE942-6E39-40D8-943A-B913C40C9CD4}', '/hnetcfg/functions.js', 'winxp', 0],
            ['{9A5EA990-3034-4D6F-9128-01F3C61022BC}', '/gameux/functions.js', 'winxp', ABSENT],
            ['{9A5EA990-3034-4D6F-9128-01F3C61022BC}', '/gameux/functions.js', 'win10', 0]]))
        {
            const app = await createApp(/** @type {any} */ ({ executable: creates(clsid),
                windows }));
            /** @type {any[]} */
            const lost = [];
            app.on('loss', (/** @type {any} */ payload)=>lost.push(payload));
            try
            {
                assert.equal(await app.run({ timeoutMs: 30000 }) >>> 0, answer, windows);
            }
            finally
            {
                await app.dispose();
            }
            assert.deepEqual(lost, [], windows);
            assert.equal(loaded.filter(url=>url.endsWith(server)).length, answer === 0 ? 1 : 0,
                `${server} on ${windows}`);
        }
    }
    finally
    {
        hooks.deregister();
    }
});
