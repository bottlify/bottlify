/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A pointer-sized integer a 64-bit program passes comes back as it went in,
 * all of it: a completion key of -1, the mark many a pool stops its threads by,
 * and one no double holds. Where the call keeps a UINT of it, a menu item's
 * id, it is the low dword.
 *
 * The program checks one property per bit of its exit code.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from './app.js';
import { buildExe } from '../../../tools/fixtures/make-pe.mjs';

/** @param {number} value */
const u32 = value=>[value & 255, value >>> 8 & 255, value >>> 16 & 255, value >>> 24 & 255];
/** @param {bigint} value */
const u64 = value=>Array.from({ length: 8 }, (_, at)=>Number(value >> BigInt(at * 8) & 0xffn));

const ALL_ONES = 2n ** 64n - 1n;
const ODD = 0xffffffffdeadbeefn;
/** A number of the program's own, no address. */
const TAG = 0x8000123456789abdn;
const CHECKS = ['a key of -1', 'its OVERLAPPED past 4 GiB', 'a key a file handle is bound by',
    'a native packet\'s key', 'its context', 'its information', 'a menu item\'s id appended',
    'modified', 'and inserted'];

const program = ()=>buildExe({
    bits: 64, codeSize: 0x800,
    imports: {
        'KERNEL32.dll': ['CreateIoCompletionPort', 'PostQueuedCompletionStatus',
            'GetQueuedCompletionStatus', 'ExitProcess', 'CreateFileA', 'WriteFile'],
        'ntdll.dll': ['NtSetIoCompletion', 'NtRemoveIoCompletion'],
        'USER32.dll': ['CreateMenu', 'AppendMenuA', 'ModifyMenuA', 'InsertMenuA', 'GetMenuItemID'],
    },
    data: { port: u64(0n), menu: u64(0n), file: u64(0n), bytes: u64(0n), key: u64(0n),
        over: u64(0n),
        iosb: new Array(16).fill(0), overlapped: new Array(32).fill(0), bits: u32(0),
        zero: u64(0n), text: [0x78, 0], name: [...'C:\\x.bin\0'].map(c=>c.charCodeAt(0)) },
    code: ({ iat, at, code })=>{
        /** @type {number[]} */
        const bytes = [];
        /** `mov rcx, rax` and on: the four registers of a call's first arguments. */
        const FROM_RAX = [[0x48, 0x89, 0xc1], [0x48, 0x89, 0xc2], [0x49, 0x89, 0xc0],
            [0x49, 0x89, 0xc1]];
        /** mov rax, [name] @param {string} name */
        const quad = name=>void bytes.push(0x48, 0xb8, ...u64(BigInt(at(name))), 0x48, 0x8b, 0x00);
        /** @param {string} name @param {(bigint | string)[]} args  a string: that quadword */
        const call = (name, args)=>{
            args.forEach((arg, index)=>{
                if (typeof arg === 'string')
                {
                    quad(arg);
                }
                else
                {
                    bytes.push(0x48, 0xb8, ...u64(arg));
                }
                bytes.push(...FROM_RAX[index] ?? [0x48, 0x89, 0x44, 0x24, index * 8]);
            });
            bytes.push(0xff, 0x15, ...u32(iat(name) - (code(bytes.length) + 6)));
        };
        /** mov [name], rax @param {string} name */
        const keep = name=>void bytes.push(0x48, 0x89, 0xc3, 0x48, 0xb8, ...u64(BigInt(at(name))),
            0x48, 0x89, 0x18);
        let bit = 0;
        /** Sets the next bit where rax is `value`. @param {bigint} value */
        const is = value=>{
            const set = [0x48, 0xb8, ...u64(BigInt(at('bits'))), 0x81, 0x08, ...u32(1 << bit++)];
            bytes.push(0x48, 0xbb, ...u64(value), 0x48, 0x39, 0xd8, 0x75, set.length, ...set);
        };
        /** @param {string} name */
        const to = name=>BigInt(at(name));
        bytes.push(0x48, 0x83, 0xec, 0x48);
        call('CreateIoCompletionPort', [ALL_ONES, 0n, 0n, 0n]);
        keep('port');
        const take = ()=>call('GetQueuedCompletionStatus', ['port', to('bytes'), to('key'),
            to('over'), 0n]);
        call('PostQueuedCompletionStatus', ['port', 1n, ALL_ONES, 0x1234567890n]);
        take();
        quad('key');
        is(ALL_ONES);
        quad('over');
        is(0x1234567890n);
        // A file written through FILE_FLAG_OVERLAPPED, bound under a key no double holds.
        call('CreateFileA', [to('name'), 0x40000000n, 0n, 0n, 2n, 0x40000000n, 0n]);
        keep('file');
        call('CreateIoCompletionPort', ['file', 'port', ODD, 0n]);
        call('WriteFile', ['file', to('text'), 1n, 0n, to('overlapped')]);
        take();
        quad('key');
        is(ODD);
        call('NtSetIoCompletion', ['port', ODD, TAG, 0n, ODD - 1n]);
        call('NtRemoveIoCompletion', ['port', to('key'), to('over'), to('iosb'), to('zero')]);
        quad('key');
        is(ODD);
        quad('over');
        is(TAG);
        bytes.push(0x48, 0xb8, ...u64(to('iosb') + 8n), 0x48, 0x8b, 0x00);
        is(ODD - 1n);
        call('CreateMenu', []);
        keep('menu');
        call('AppendMenuA', ['menu', 0n, 0xffffffff00000007n, to('text')]);
        call('GetMenuItemID', ['menu', 0n]);
        is(7n);
        call('ModifyMenuA', ['menu', 0n, 0x400n, 0xffffffff00000008n, to('text')]);
        call('GetMenuItemID', ['menu', 0n]);
        is(8n);
        call('InsertMenuA', ['menu', 0n, 0x400n, 0xffffffff00000009n, to('text')]);
        call('GetMenuItemID', ['menu', 0n]);
        is(9n);
        call('ExitProcess', ['bits']);
        return bytes;
    },
});

test('a 64-bit program\'s pointer-sized integers come back whole', { timeout: 120_000 }, async t=>{
    const app = await createApp({ executable: program(), imagePath: 'C:\\App\\whole.exe' });
    t.after(()=>app.dispose());
    const bits = await app.run({ timeoutMs: 60_000 });
    assert.deepEqual(CHECKS.filter((_, at)=>(bits & 1 << at) === 0), []);
});
