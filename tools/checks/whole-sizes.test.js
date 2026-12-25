/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every function that takes a size whole (`wholeSizes`), called through a 64-bit process's
 * win32 layer as the bridge calls it: once with a page, once with a page and 4 GiB. Taken by its
 * low half the second would answer as the first, so each case says what the second answers
 * instead, and a function with no case fails.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HIGH, layerAt } from './check-wide-addresses.mjs';
import { longCall } from '../../modules/core/src/layers/win32/common/long-call.fixture.js';

const PAGE = 0x1000;
const PAST = 2 ** 32 + PAGE;
const SELF = 0xffffffffffffffffn;
const [MEM_COMMIT, MEM_RESERVE, MEM_DECOMMIT, MEM_WRITE_WATCH] = [0x1000, 0x2000, 0x4000, 0x200000];
const PAGE_READWRITE = 4;
const ERROR_INVALID_PARAMETER = 87n;

const layer = await layerAt(HIGH);
/** @type {Record<string, any>} */
const functions = { ...layer.libraries['ntdll.dll'], ...layer.libraries['KERNEL32.dll'] };
/** RAX of a call. @param {string} name @param {any[]} args */
const call = async(name, ...args)=>longCall(functions[name], args);
/** @param {number} type */
const allocated = async(type = MEM_COMMIT | MEM_RESERVE)=>
    Number(await call('VirtualAlloc', 0, 0x10000, type, PAGE_READWRITE));
const block = await allocated();
const watched = await allocated(MEM_COMMIT | MEM_RESERVE | MEM_WRITE_WATCH);
const section = await call('CreateFileMappingA', SELF, 0, PAGE_READWRITE, 0, 0x2000, 0);
const FILE_MAP_WRITE = 2;
const view = Number(await call('MapViewOfFile', section, FILE_MAP_WRITE, 0, 0, 0));
const out = block + 0x8000;
const [COUNT, GRANULARITY] = [out + 0x100, out + 0x108];

const copy = (/** @type {number} */ size)=>[SELF, block, block + 0x2000, size, out];
const range = (/** @type {number} */ size)=>[block, size];
const watch = (/** @type {number} */ size)=>{
    // The addresses the program has room for, which each call answers over.
    layer.window[COUNT - layer.base] = 8;
    return [0, watched, size, out + 0x200, COUNT, GRANULARITY];
};
const nonZero = (/** @type {bigint} */ answer)=>answer !== 0n;
const zero = (/** @type {bigint} */ answer)=>answer === 0n;
const refusedAs = (/** @type {bigint} */ code)=>(/** @type {bigint} */ answer)=>
    BigInt.asUintN(32, answer) === code;
const [PARTIAL_COPY, ILLEGAL_PARAMETER, ALL_ONES] = [0x8000000dn, 0xc000000dn, 0xffffffffn];

/**
 * The arguments for a size, what a page answers, and what a page and 4 GiB does; `same` says why
 * where both answer alike.
 *
 * @type {Record<string, { args: (size: number) => any[], page: (answer: bigint) => boolean,
 *     past?: (answer: bigint) => boolean, same?: string }>}
 */
const CASES = {
    VirtualAlloc: { args: size=>[0, size, MEM_RESERVE, PAGE_READWRITE], page: nonZero, past: zero },
    VirtualAllocEx: { args: size=>[SELF, 0, size, MEM_RESERVE, PAGE_READWRITE],
        page: nonZero, past: zero },
    VirtualAlloc2: { args: size=>[0, 0, size, MEM_RESERVE, PAGE_READWRITE, 0, 0],
        page: nonZero, past: zero },
    VirtualFree: { args: size=>[block + 0x4000, size, MEM_DECOMMIT], page: nonZero, past: zero },
    VirtualFreeEx: { args: size=>[SELF, block + 0x5000, size, MEM_DECOMMIT],
        page: nonZero, past: zero },
    VirtualProtect: { args: size=>[...range(size), PAGE_READWRITE, out],
        page: nonZero, past: zero },
    VirtualProtectEx: { args: size=>[SELF, ...range(size), PAGE_READWRITE, out],
        page: nonZero, past: zero },
    VirtualLock: { args: range, page: nonZero, past: zero },
    VirtualUnlock: { args: range, page: nonZero, same: 'nothing here is locked, nor refused' },
    DiscardVirtualMemory: { args: range, page: zero, past: refusedAs(ERROR_INVALID_PARAMETER) },
    OfferVirtualMemory: { args: size=>[...range(size), 1],
        page: zero, past: refusedAs(ERROR_INVALID_PARAMETER) },
    ReclaimVirtualMemory: { args: range, page: zero, past: refusedAs(ERROR_INVALID_PARAMETER) },
    GetWriteWatch: { args: watch, page: zero, past: refusedAs(ALL_ONES) },
    NtGetWriteWatch: { args: size=>[SELF, ...watch(size)],
        page: zero, past: refusedAs(ILLEGAL_PARAMETER) },
    ResetWriteWatch: { args: size=>[watched, size], page: zero, past: refusedAs(ALL_ONES) },
    NtResetWriteWatch: { args: size=>[SELF, watched, size],
        page: zero, past: refusedAs(ILLEGAL_PARAMETER) },
    MapViewOfFile: { args: size=>[section, FILE_MAP_WRITE, 0, 0, size],
        page: nonZero, past: zero },
    MapViewOfFileEx: { args: size=>[section, FILE_MAP_WRITE, 0, 0, size, 0],
        page: nonZero, past: zero },
    // Its ULONG64 offset, two dwords as the handler has it.
    MapViewOfFile3: { args: size=>[section, SELF, 0, 0, 0, size, 0, PAGE_READWRITE, 0, 0],
        page: nonZero, past: zero },
    FlushViewOfFile: { args: size=>[view, size], page: nonZero,
        same: 'as much of it as the view holds (mapping.test.js says which bytes)' },
    ReadProcessMemory: { args: copy, page: nonZero, past: zero },
    WriteProcessMemory: { args: copy, page: nonZero, past: zero },
    NtReadVirtualMemory: { args: copy, page: zero, past: refusedAs(PARTIAL_COPY) },
    NtWriteVirtualMemory: { args: copy, page: zero, past: refusedAs(PARTIAL_COPY) },
    HeapCreate: { args: size=>[0, 0, size], page: nonZero,
        same: 'a maximum is what the heap may grow to (heap.test.js)' },
};

const taking = [...new Set(Object.values(layer.libraries).flatMap(table=>
    Object.entries(table ?? {}).filter(([, spec])=>/** @type {any} */ (spec)?.wholeSizes)
        .map(([name])=>name)))]
    // The same function under another name.
    .filter(name=>!name.startsWith('Zw') && name !== 'VirtualAlloc2FromApp');

test('each function that takes a size whole has its case, and no other', ()=>{
    assert.deepEqual(taking.sort(), Object.keys(CASES).sort());
});

for (const [name, { args, page, past, same }] of Object.entries(CASES))
{
    test(`${name} takes a size past 4 GiB whole`, async()=>{
        const small = await call(name, ...args(PAGE));
        assert.ok(page(small), `a page answers 0x${small.toString(16)}`);
        const large = await call(name, ...args(PAST));
        assert.ok((past ?? page)(large),
            `a page and 4 GiB answers 0x${large.toString(16)}${same ? `: ${same}` : ''}`);
    });
}
