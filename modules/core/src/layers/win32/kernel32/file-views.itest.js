/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Views of files as a program has them, on the engine and at both widths: a page
 * comes at its first touch, whatever the file's size, and what a view, a handle
 * and another view of one file show is what Windows shows.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../../app.js';
import {
    JOURNAL, countedBundle, patterned, programOf, sweptOf, wordAt, wordsOf,
} from '../../../../../../tools/fixtures/file-programs.mjs';
import { OTHER, randomPair, randomViews } from '../../../../../../tools/fixtures/random-views.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */
/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Operand} Operand */

const MIB = 1 << 20;
const READ = 0x80000000;
const WRITE = 0x40000000;
const PAGE_READONLY = 2;
const PAGE_READWRITE = 4;
const PAGE_WRITECOPY = 8;
const PAGE_EXECUTE_READ = 0x20;
const PAGE_EXECUTE_READWRITE = 0x40;
const MAXIMUM_ALLOWED = 0x02000000;
const MAP_COPY = 1;
const MAP_WRITE = 2;
const MAP_READ = 4;
const NEW = 0x5a5a1234;

/** @param {string} into @param {string} name @param {number} [access] @returns {Step} */
const open = (into, name, access = READ)=>({ call: 'CreateFileA',
    with: [{ text: `C:\\${name}` }, access | 0, 7, 0, 3, 0, 0], into });
/** @param {string} into @param {string} file @param {number} [page] @returns {Step} */
const section = (into, file, page = PAGE_READONLY)=>({ call: 'CreateFileMappingA',
    with: [{ of: file }, 0, page, 0, 0, 0], into });
/** @param {string} into @param {string} of @param {number} [access] @param {number} [offset]
 * @param {number} [length] @returns {Step} */
const map = (into, of, access = MAP_READ, offset = 0, length = 0)=>({ call: 'MapViewOfFile',
    with: [{ of }, access, 0, offset, length], into });
/** @param {string} view @returns {Step} */
const unmap = view=>({ call: 'UnmapViewOfFile', with: [{ of: view }] });
/** @param {string} what @returns {Step} */
const close = what=>({ call: 'CloseHandle', with: [{ of: what }] });
/** @param {string} pointer @param {number} at @returns {Step} */
const peek = (pointer, at)=>({ peek: pointer, at });
/** @param {string} pointer @param {number} at @param {number} [value] @returns {Step} */
const poke = (pointer, at, value = NEW)=>({ poke: pointer, at, value });
/** The error of the call before it, noted. @returns {Step[]} */
const error = ()=>[{ call: 'GetLastError', with: [], into: 'error' }, { note: 'error' }];
/** A word read through a handle, noted. @param {string} file @param {number} at @returns {Step[]} */
const readWord = (file, at)=>[
    { call: 'SetFilePointer', with: [{ of: file }, at, 0, 0] },
    { call: 'ReadFile', with: [{ of: file }, { to: 'v:word' }, 4, { to: 'done' }, 0] },
    { note: 'word' }];
/** A word written through a handle. @param {string} file @param {number} at @returns {Step[]} */
const writeWord = (file, at, value = NEW)=>[
    { call: 'MulDiv', with: [value, 1, 1], into: 'put' },
    { call: 'SetFilePointer', with: [{ of: file }, at, 0, 0] },
    { call: 'WriteFile', with: [{ of: file }, { to: 'v:put' }, 4, { to: 'done' }, 0] }];
/** Lets another process or turn go on. @returns {Step} */
const yielding = ()=>({ call: 'Sleep', with: [1] });

/**
 * `sees`: what the program's journal holds. `leaves`: words of the file once the program
 * has gone. `reads`: the most bytes read of the bundle.
 *
 * @typedef {{ name: string, size?: number, steps: Step[], sees: number[],
 *     leaves?: [number, number][], reads?: number }} Case
 */

/** @type {Case[]} */
const CASES = [
    { name: 'a view at an offset, across two blocks', size: 4 * MIB, reads: MIB,
        steps: [open('f', 'data.bin'), section('s', 'f'),
            map('v', 's', MAP_READ, 0x130000, 0x60000),
            peek('v', 0), peek('v', 0xfffc), peek('v', 0x10000), peek('v', 0x5fffc)],
        sees: [0x130000, 0x13fffc, 0x140000, 0x18fffc].map(wordAt) },
    { name: 'a tail shorter than a page reads zero past the file\'s end', size: 0x21234,
        steps: [open('f', 'data.bin'), section('s', 'f'), map('v', 's'),
            peek('v', 0x21230), peek('v', 0x21234), peek('v', 0x21ffc)],
        sees: [wordAt(0x21230), 0, 0] },
    { name: 'a file under 64 KiB', size: 5000,
        steps: [open('f', 'data.bin'), section('s', 'f'), map('v', 's'),
            peek('v', 0), peek('v', 4096), peek('v', 4996), peek('v', 5000)],
        sees: [wordAt(0), wordAt(4096), wordAt(4996), 0] },
    { name: 'a copy-on-write view keeps its writes to itself', size: MIB,
        steps: [open('f', 'data.bin'), section('s', 'f', PAGE_WRITECOPY),
            map('v', 's', MAP_COPY), map('w', 's'), poke('v', 0x20000),
            peek('v', 0x20000), peek('v', 0x20004), peek('w', 0x20000),
            ...readWord('f', 0x20000), unmap('v'), map('x', 's', MAP_COPY), peek('x', 0x20000)],
        sees: [NEW, wordAt(0x20004), ...new Array(3).fill(wordAt(0x20000))],
        leaves: [[0x20000, wordAt(0x20000)]] },
    { name: 'a copy-on-write view of a page not written shows what is written to the file',
        size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_WRITECOPY),
            map('v', 's', MAP_COPY), poke('v', 0x20000), peek('v', 0x31000),
            ...writeWord('f', 0x20000, 7), ...writeWord('f', 0x31000, 8),
            peek('v', 0x20000), peek('v', 0x31000)],
        sees: [wordAt(0x31000), NEW, 8], leaves: [[0x20000, 7], [0x31000, 8]] },
    { name: 'a writable view flushed, unmapped and read back', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's', MAP_WRITE), poke('v', 0x20000),
            { call: 'FlushViewOfFile', with: [{ of: 'v' }, 0], into: 'ok' }, { note: 'ok' },
            ...readWord('f', 0x20000), poke('v', 0xffffc, 9), unmap('v'),
            ...readWord('f', 0xffffc), map('w', 's'), peek('w', 0x20000), peek('w', 0xffffc)],
        sees: [1, NEW, 9, NEW, 9], leaves: [[0x20000, NEW], [0xffffc, 9], [4, wordAt(4)]] },
    { name: 'a read through a handle sees a view\'s store that nobody flushed', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's', MAP_WRITE), poke('v', 0x20000), ...readWord('f', 0x20000)],
        sees: [NEW], leaves: [[0x20000, NEW]] },
    { name: 'a view the program never unmapped is written back at its end', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's', MAP_WRITE), poke('v', 0x4321c)],
        sees: [], leaves: [[0x4321c, NEW], [0x43220, wordAt(0x43220)]] },
    { name: 'two views of one section show one file', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's', MAP_WRITE), map('w', 's', MAP_WRITE, 0x20000, 0x20000),
            peek('w', 0x100), poke('v', 0x20100), yielding(), peek('w', 0x100),
            poke('w', 0x104, 11), yielding(), peek('v', 0x20104), peek('v', 0x20100)],
        sees: [wordAt(0x20100), NEW, 11, NEW], leaves: [[0x20100, NEW], [0x20104, 11]] },
    { name: 'stores of two views among each other in one page all stay', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's', MAP_WRITE), map('w', 's', MAP_WRITE), poke('v', 0x20000, 1),
            poke('w', 0x20010, 2), poke('v', 0x20020, 3), poke('w', 0x20030, 4), yielding(),
            ...['v', 'w'].flatMap(view=>[0, 0x10, 0x20, 0x30].map(at=>peek(view, 0x20000 + at)))],
        sees: [1, 2, 3, 4, 1, 2, 3, 4], leaves: [[0x20010, 2], [0x20020, 3]] },
    { name: 'a write through a handle is in the views that stand', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's'), peek('v', 0x20000), ...writeWord('f', 0x20000),
            ...writeWord('f', 0x70000, 12), peek('v', 0x20000), peek('v', 0x70000),
            peek('v', 0x20004)],
        sees: [wordAt(0x20000), NEW, 12, wordAt(0x20004)] },
    { name: 'a file opened with no access, or for writing alone, has no section', size: MIB,
        steps: [0, WRITE, READ].flatMap((access, i)=>[open(`f${i}`, 'data.bin', access),
            ...[PAGE_READONLY, PAGE_WRITECOPY, PAGE_READWRITE].flatMap(page=>[
                section('s', `f${i}`, page), ...error(), close('s')]),
            { call: 'NtCreateSection', dll: 'ntdll.dll', into: 'status',
                with: [{ to: 'v:n' }, 5, 0, 0, PAGE_READONLY, 0x8000000, { of: `f${i}` }] },
            { note: 'status' }, close(`f${i}`)]),
        sees: [5, 5, 5, 0xc0000022, 5, 5, 5, 0xc0000022, 0, 0, 5, 0] },
    { name: 'a section larger than the file it writes makes the file as large', size: 0x1000,
        steps: [open('f', 'data.bin', READ | WRITE),
            ...[[PAGE_READONLY, 0x3000], [PAGE_READWRITE, 0x23456], [PAGE_READONLY, 0x3000]]
                .flatMap(([page, size])=>[
                    { call: 'CreateFileMappingA', with: [{ of: 'f' }, 0, page, 0, size, 0],
                        into: 's' }, ...error(), close('s'),
                    { call: 'GetFileSize', with: [{ of: 'f' }, 0], into: 'size' },
                    { note: 'size' }]),
            section('s', 'f'), map('v', 's'), peek('v', 0xffc), peek('v', 0x23400)],
        sees: [8, 0x1000, 0, 0x23456, 0, 0x23456, wordAt(0xffc), 0] },
    // The part added is zeros though what lay there before, another file's, was not.
    { name: 'a file grown by a section is as large to every handle, zeros where a deleted file was',
        size: 0x1000, steps: [
            { call: 'CreateFileA', into: 'old',
                with: [{ text: 'C:\\old.bin' }, (READ | WRITE) | 0, 7, 0, 2, 0, 0] },
            { call: 'CreateFileMappingA', with: [{ of: 'old' }, 0, PAGE_READWRITE, 0, 0x40000, 0],
                into: 'o' }, map('w', 'o', MAP_WRITE),
            ...[0, 0x1000, 0x10000, 0x23400, 0x3fffc].map(at=>poke('w', at)), unmap('w'),
            close('o'), close('old'),
            { call: 'DeleteFileA', with: [{ text: 'C:\\old.bin' }], into: 'ok' }, { note: 'ok' },
            open('g', 'data.bin'), open('f', 'data.bin', READ | WRITE),
            { call: 'CreateFileMappingA', with: [{ of: 'f' }, 0, PAGE_READWRITE, 0, 0x40000, 0],
                into: 's' },
            { call: 'GetFileSize', with: [{ of: 'g' }, 0], into: 'size' }, { note: 'size' },
            ...[0xffc, 0x1000, 0x10000, 0x23400, 0x3fffc].flatMap(at=>readWord('g', at))],
        sees: [1, 0x40000, wordAt(0xffc), 0, 0, 0, 0] },
    // Everything the file allows: a read-only one is opened, for all but its data's writing.
    ...[0x80, 1].map((attributes, i)=>({
        name: 'a file opened with MAXIMUM_ALLOWED is '
            + ['read, written and mapped', 'read-only'][i], size: MIB, steps: [
            { call: 'SetFileAttributesA', with: [{ text: 'C:\\data.bin' }, attributes] },
            open('f', 'data.bin', MAXIMUM_ALLOWED), ...readWord('f', 0x20000),
            { call: 'WriteFile', into: 'ok', with: [{ of: 'f' }, { to: 'v:word' }, 4,
                { to: 'done' }, 0] }, { note: 'ok' },
            ...[PAGE_READONLY, PAGE_WRITECOPY, PAGE_READWRITE, PAGE_EXECUTE_READ,
                PAGE_EXECUTE_READWRITE].flatMap(page=>[
                section('s', 'f', page), ...error(), close('s')])],
        sees: [wordAt(0x20000), ...[[1, 0, 0, 0, 0, 0], [0, 0, 0, 5, 0, 5]][i]] })),
    { name: 'a file opened by _lopen is mapped as it was opened', size: MIB,
        steps: [0, 1, 2].flatMap(how=>[
            { call: '_lopen', with: [{ text: 'C:\\data.bin' }, how], into: 'f' },
            ...[PAGE_READONLY, PAGE_READWRITE].flatMap(page=>[
                section('s', 'f', page), ...error(), close('s')]), close('f')]),
        sees: [0, 5, 5, 5, 0, 0] },
    { name: 'a mapped file is neither cut short nor deleted', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's'),
            { call: 'SetFilePointer', with: [{ of: 'f' }, 0x10000, 0, 0] },
            { call: 'SetEndOfFile', with: [{ of: 'f' }], into: 'cut' }, ...error(), { note: 'cut' },
            close('s'), close('f'),
            { call: 'DeleteFileA', with: [{ text: 'C:\\data.bin' }], into: 'gone' },
            { note: 'gone' }, peek('v', 0x80000)],
        sees: [1224, 0, 0, wordAt(0x80000)] },
    { name: 'views stand with their handles closed', size: MIB,
        steps: [open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's', MAP_WRITE), close('s'), close('f'), peek('v', 0x90000),
            poke('v', 0x90000), unmap('v'), open('g', 'data.bin'), ...readWord('g', 0x90000)],
        sees: [wordAt(0x90000), NEW], leaves: [[0x90000, NEW]] },
];

/** How a run is set up. @type {[string, Record<string, any>, { local?: boolean, blockSize?: number, store?: boolean }][]} */
const RUNS = [
    ['one executor', {}, {}],
    ['two executors', { cpu: { cores: 2, eager: true } }, {}],
    ['a worker of its own', { concurrency: 2 }, {}],
    ['compressed blocks', {}, { store: false }],
    ['a bundle that has to be waited for', {}, { local: false }],
];

/** @param {32 | 64} bits @returns {{ machine?: 'amd64' }} */
const machine = bits=>(bits === 64 ? { machine: 'amd64' } : {});

for (const [how, options, packing] of RUNS)
{
    for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
    {
        test(`views of files: ${how}, ${bits}-bit`, async group=>{
            for (const one of CASES)
            {
                await group.test(one.name, { timeout: 60000 }, async t=>{
                    const source = await countedBundle(
                        { 'data.bin': patterned(one.size ?? MIB) }, packing);
                    t.after(()=>source.cleanup());
                    const app = await createApp({ executable: programOf(bits, one.steps),
                        ...machine(bits), ...options, bundle: source.bundle });
                    t.after(()=>app.dispose());
                    const opened = source.read.bytes;
                    assert.equal(await app.run({ timeoutMs: 50000 }), 0);
                    assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), one.sees);
                    if (one.leaves)
                    {
                        const left = await app.files.read('C:\\data.bin');
                        const words = new DataView(left.buffer, left.byteOffset, left.byteLength);
                        assert.deepEqual(one.leaves.map(([at])=>[at, words.getUint32(at, true)]),
                            one.leaves);
                    }
                    if (one.reads !== undefined && packing.local !== false)
                    {
                        const read = source.read.bytes - opened;
                        assert.ok(read <= one.reads, `${read} bytes read`);
                    }
                });
            }
        });
    }
}

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a large file mapped and touched in a few pages is read there alone (${bits}-bit)`,
        { timeout: 60000 }, async t=>{
            const size = 64 * MIB;
            const touched = [0, 5 * MIB + 4096, 33 * MIB + 8, size - 4];
            const source = await countedBundle({ 'data.bin': patterned(size) });
            t.after(()=>source.cleanup());
            const app = await createApp({ ...machine(bits), bundle: source.bundle,
                executable: programOf(bits, [open('f', 'data.bin'), section('s', 'f'),
                    map('v', 's'), ...touched.map(at=>peek('v', at))]) });
            t.after(()=>app.dispose());
            const opened = source.read.bytes;
            assert.equal(await app.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), touched.map(wordAt));
            const read = source.read.bytes - opened;
            assert.ok(read <= 2 * MIB, `${read} bytes read for four pages touched`);
            const { frames } = app.diagnostics().find((/** @type {any} */ layer)=>
                layer.name === 'cpu').metrics;
            assert.ok(frames.held <= 128, `${frames.held} frames held for four touched`);
            t.diagnostic(`${read} bytes read, ${frames.held} frames held`);
        });

    test(`a view's clean pages are let go for others and come back (${bits}-bit)`,
        { timeout: 60000 }, async t=>{
            const size = 88 * MIB;
            const frames = size / 0x10000;
            const passes = 4;
            // What a handle wrote is no longer what the bundle has: its frames stay.
            const written = Array.from({ length: 16 }, (_, k)=>k * 0x10000 + 0x2340);
            const source = await countedBundle({ 'data.bin': patterned(size),
                'small.bin': patterned(MIB) });
            t.after(()=>source.cleanup());
            const app = await createApp({ ...machine(bits), bundle: source.bundle,
                memorySize: 128 * MIB, pageFile: false,
                executable: programOf(bits, [open('g', 'small.bin', READ | WRITE),
                    section('r', 'g'), map('w', 'r'), ...written.map(at=>peek('w', at)),
                    ...written.flatMap(at=>writeWord('g', at)),
                    open('f', 'data.bin'), section('s', 'f'), map('v', 's'),
                    ...new Array(passes).fill({ sweep: 'v', at: 0x2340, stride: 0x10000,
                        count: frames }),
                    ...written.map(at=>peek('w', at))]) });
            t.after(()=>app.dispose());
            const opened = source.read.bytes;
            assert.equal(await app.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [...written.map(wordAt),
                ...new Array(passes).fill(sweptOf(0x2340, 0x10000, frames)),
                ...written.map(()=>NEW)]);
            const read = source.read.bytes - opened;
            const { filled } = app.diagnostics().find((/** @type {any} */ layer)=>
                layer.name === 'cpu').metrics.frames;
            assert.ok(filled > frames + 64, `${filled} frames filled: none was let go of`);
            t.diagnostic(`${read} bytes read, ${filled} frames filled`);
        });

    test(`a file larger than the machine is mapped whole and read through (${bits}-bit)`,
        { timeout: 60000 }, async t=>{
            const size = 96 * MIB;
            const count = size / 0x10000;
            const source = await countedBundle({ 'data.bin': patterned(size) });
            t.after(()=>source.cleanup());
            // Of a section that could be written too: the view only reads.
            for (const [access, page] of [[READ, PAGE_READONLY], [READ | WRITE, PAGE_READWRITE]])
            {
                const app = await createApp({ ...machine(bits), bundle: source.bundle,
                    memorySize: 64 * MIB, pageFile: false,
                    executable: programOf(bits, [open('f', 'data.bin', access),
                        section('s', 'f', page), map('v', 's'),
                        { sweep: 'v', at: 0x2340, stride: 0x10000, count }]) });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 50000 }), 0);
                assert.deepEqual(wordsOf(await app.files.read(JOURNAL)),
                    [sweptOf(0x2340, 0x10000, count)]);
            }
        });

    test(`a process's child maps its section by name, and each sees the other's writes`
        + ` (${bits}-bit)`, { timeout: 60000 }, async t=>{
        const name = 'Local\\file_views';
        const source = await countedBundle({ 'data.bin': patterned(MIB) });
        t.after(()=>source.cleanup());
        const child = programOf(bits, [
            { call: 'OpenFileMappingA', with: [6, 0, { text: name }], into: 's' },
            map('v', 's', MAP_WRITE), peek('v', 0x20000), peek('v', 0x20004),
            poke('v', 0x30000, 21), unmap('v')], 'C:\\child.txt');
        const app = await createApp({ ...machine(bits), bundle: source.bundle,
            files: [{ path: 'C:\\App\\child.exe', bytes: child }],
            executable: programOf(bits, [open('f', 'data.bin', READ | WRITE),
                { call: 'CreateFileMappingA', with: [{ of: 'f' }, 0, PAGE_READWRITE, 0, 0,
                    { text: name }], into: 's' },
                map('v', 's', MAP_WRITE), poke('v', 0x20000, 20),
                { call: 'CreateProcessA', with: [{ text: 'C:\\App\\child.exe' }, 0, 0, 0, 0, 0,
                    0, 0, { to: 'v:start' }, { to: 'v:made' }], into: 'ok' },
                { note: 'ok' }, { call: 'WaitForSingleObject', with: [{ of: 'made' }, -1] },
                peek('v', 0x30000), peek('v', 0x30004)]) });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 50000 }), 0);
        assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [1, 21, wordAt(0x30004)]);
        assert.deepEqual(wordsOf(await app.files.read('C:\\child.txt')), [20, wordAt(0x20004)]);
    });
}

test('a view there is no address space for answers ERROR_NOT_ENOUGH_MEMORY, and one let go'
    + ' makes room', { timeout: 60000 }, async t=>{
    const source = await countedBundle({ 'data.bin': patterned(64 * MIB) });
    t.after(()=>source.cleanup());
    const views = Array.from({ length: 34 }, (_, k)=>map(`v${k}`, 's'));
    const app = await createApp({ bundle: source.bundle,
        executable: programOf(32, [open('f', 'data.bin'), section('s', 'f'), ...views,
            ...error(), { note: 'v33' }, unmap('v3'), map('w', 's'), peek('w', 0x123450)]) });
    t.after(()=>app.dispose());
    assert.equal(await app.run({ timeoutMs: 50000 }), 0);
    assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [8, 0, wordAt(0x123450)]);
});

/** What a run counted of the views it read whole, by why. @param {any} app */
const copiedOf = app=>app.diagnostics().find((/** @type {any} */ layer)=>
    layer.name === 'win32').metrics.mappings?.copied;

test('a run counts the views read whole, by why', { timeout: 60000 }, async t=>{
    /** @param {boolean} local */
    const counts = async local=>{
        const source = await countedBundle({ 'data.bin': patterned(MIB),
            'other.bin': patterned(MIB) }, { local });
        t.after(()=>source.cleanup());
        const app = await createApp({ bundle: source.bundle, executable: programOf(32, [
            open('f', 'data.bin', READ | WRITE), section('s', 'f', PAGE_READWRITE),
            map('v', 's'), map('w', 's', MAP_READ, 0, 0x1000), ...writeWord('f', 0), map('x', 's'),
            open('g', 'other.bin'), section('t', 'g'), map('y', 't'), peek('y', 0x40000)]) });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 50000 }), 0);
        assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [wordAt(0x40000)]);
        return copiedOf(app);
    };
    assert.deepEqual(await counts(true), { small: 1 });
    assert.deepEqual(await counts(false), { awaited: 2, small: 1 });
});

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a view of a bundle that cannot be read any more never shows zeros (${bits}-bit)`,
        { timeout: 60000 }, async t=>{
            const steps = [open('f', 'data.bin'), section('s', 'f'), map('v', 's'), { note: 'v' },
                ...error()];
            /** @param {boolean} local @param {Step[]} more @param {number} timeoutMs */
            const run = async(local, more, timeoutMs)=>{
                const source = await countedBundle({ 'data.bin': patterned(MIB) }, { local });
                t.after(()=>source.cleanup());
                const app = await createApp({ ...machine(bits), bundle: source.bundle,
                    executable: programOf(bits, [...steps, ...more]) });
                t.after(()=>app.dispose());
                /** @type {string[]} */
                const losses = [];
                app.on('loss', (/** @type {any} */ loss)=>losses.push(loss.detail));
                source.read.broken = true;
                await app.run({ timeoutMs }).catch(()=>{});
                return { journal: wordsOf(await app.files.read(JOURNAL)), losses };
            };
            // Waited for as it is mapped, its failure is the call's: ERROR_IO_DEVICE.
            const awaited = await run(false, [], 40000);
            assert.deepEqual(awaited.journal, [0, 1117]);
            assert.match(awaited.losses.join(), /did not arrive/);
            // Mapped at once, the access stands until its block is read: it is not gone past.
            const touched = await run(true, [peek('v', 0x20000)], 3000);
            assert.equal(touched.journal, null);
            assert.match(touched.losses.join(), /block 0 not read again for a page mapped from it/);
        });

    test(`a view past the first 4 GiB of a file is that part of it, and written there (${
        bits}-bit)`, { timeout: 60000 }, async t=>{
        // Sparse: its end alone is written, 64 KiB past 4 GiB.
        /** @type {Step[]} */
        const steps = [{ call: 'MulDiv', with: [1, 1, 1], into: 'one' },
            { call: 'CreateFileA', into: 'f',
                with: [{ text: 'C:\\big.bin' }, READ | WRITE, 0, 0, 2, 0, 0] },
            { call: 'SetFilePointer', with: [{ of: 'f' }, 0x10000, { to: 'v:one' }, 0] },
            { call: 'WriteFile', with: [{ of: 'f' }, { text: 'far away' }, 8, { to: 'done' }, 0] },
            section('s', 'f', PAGE_READWRITE),
            { call: 'MapViewOfFile', into: 'v', with: [{ of: 's' }, MAP_WRITE, 1, 0x10000, 0] },
            peek('v', 0), peek('v', 4), poke('v', 4, 0x21212121),
            { call: 'UnmapViewOfFile', with: [{ of: 'v' }] },
            { call: 'MapViewOfFile', into: 'w', with: [{ of: 's' }, MAP_READ, 1, 0, 0] },
            peek('w', 0x10004), peek('w', 0)];
        const app = await createApp({ ...machine(bits), executable: programOf(bits, steps) });
        t.after(()=>app.dispose());
        assert.equal(await app.run({ timeoutMs: 40000 }), 0);
        const word = (/** @type {string} */ text)=>Buffer.from(text).readUInt32LE(0);
        assert.deepEqual(wordsOf(await app.files.read(JOURNAL)),
            [word('far '), word('away'), 0x21212121, 0]);
    });

    // Windows' EXCEPTION_IN_PAGE_ERROR for a page whose bytes cannot be read: the kind of
    // access, the address, the status.
    for (const [how, options, whats] of /** @type {[string, Record<string, any>, string[]][]} */ ([
        ['one executor', {}, ['read', 'read by a host call', 'written']],
        ['two executors', { cpu: { cores: 2, eager: true } }, ['read', 'written']],
        ['a worker of its own', { concurrency: 2 }, ['read', 'read by a host call']]]))
    {
        for (const what of whats)
        {
            test(`a page of a view that cannot be brought, ${what}, is an in-page error: ${how}`
                + ` (${bits}-bit)`, { timeout: 60000 }, async t=>{
                const source = await countedBundle({ 'data.bin': patterned(MIB) },
                    { retry: { attempts: 1 } });
                t.after(()=>source.cleanup());
                const step = what === 'read' ? peek('v', 0x20000)
                    : what === 'written' ? poke('v', 0x20000)
                        : { call: 'MultiByteToWideChar', with: [0, 0, { of: 'v', plus: 0x20000 },
                            4, { to: 'v:wide' }, 8] };
                const app = await createApp({ ...machine(bits), ...options, bundle: source.bundle,
                    executable: programOf(bits, [open('f', 'data.bin', READ | WRITE),
                        section('s', 'f', PAGE_READWRITE), map('v', 's', MAP_WRITE), { note: 'v' },
                        { catches: 'filter' }, step]) });
                t.after(()=>app.dispose());
                source.read.broken = true;
                assert.equal(await app.run({ timeoutMs: 30000 }), 0);
                const [view, ...caught] = wordsOf(await app.files.read(JOURNAL)) ?? [];
                assert.deepEqual(caught.slice(0, 5),
                    [0xc0000006, 3, what === 'written' ? 1 : 0, view + 0x20000, 0xc0000185]);
            });
        }
    }

    // Whoever writes is given the room of a view's clean frames: a copy of a file, whose bytes
    // are the cache's, and the page, writing beside the program between two of its turns.
    for (const [how, options] of /** @type {[string, Record<string, any>][]} */ ([
        ['one executor', {}], ['a worker of its own', { concurrency: 2 }]]))
    {
        const who = options.concurrency ? 'CopyFile is'
            : 'CopyFile and a write of the page\'s own are';
        test(`${who} given the room of a view's clean frames:`
            + ` ${how} (${bits}-bit)`, { timeout: 60000 }, async t=>{
            // A process in a worker has some 27 MiB of the 128 less for its frames and files.
            const copied = patterned((options.concurrency ? 32 : 40) * MIB);
            const source = await countedBundle({ 'data.bin': patterned(64 * MIB),
                'other.bin': copied });
            t.after(()=>source.cleanup());
            const run = (/** @type {Step[]} */ steps)=>createApp({ ...machine(bits), ...options,
                memorySize: 128 * MIB, bundle: source.bundle, executable: programOf(bits, [
                    open('f', 'data.bin'), section('s', 'f'), map('v', 's'),
                    { sweep: 'v', at: 0, stride: 0x10000, count: 1024 }, ...steps]) });
            const copying = await run([{ call: 'CopyFileA', into: 'ok',
                with: [{ text: 'C:\\other.bin' }, { text: 'C:\\out.bin' }, 0] }, { note: 'ok' }]);
            t.after(()=>copying.dispose());
            assert.equal(await copying.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await copying.files.read(JOURNAL)),
                [sweptOf(0, 0x10000, 1024), 1]);
            const out = await copying.files.read('C:\\out.bin');
            assert.ok(out && Buffer.compare(out, copied) === 0, 'the copy, byte for byte');

            if (options.concurrency)
            {
                // The page writes no file of a process in a worker.
                return;
            }
            const beside = await run([{ call: 'CreateDirectoryA', with: [{ text: 'C:\\here' }, 0] },
                { call: 'Sleep', with: [5000] }]);
            t.after(()=>beside.dispose());
            const running = beside.run({ timeoutMs: 40000 });
            while (!beside.files.list('C:\\').some((/** @type {any} */ entry)=>entry.name === 'here'))
            {
                await new Promise(resolve=>setTimeout(resolve, 20));
            }
            await beside.files.write('C:\\page.bin', copied);
            const page = await beside.files.read('C:\\page.bin');
            assert.ok(page && Buffer.compare(page, copied) === 0, 'the page\'s, byte for byte');
            assert.equal(await running, 0);
        });
    }

    // The page file is short of a run of pages while the view's clean frames could go. 80 MiB
    // at 32 bits is the case where room made in the middle of the write - the shortcut -
    // answered success with two frames of another's bytes in the file.
    for (const [mib, how, options] of /** @type {[number, string, Record<string, any>][]} */ ([
        ...(bits === 32 ? [36, 80] : [36, 48, 64]).map(size=>[size, 'one executor', {}]),
        [36, 'a worker of its own', { concurrency: 2 }]]))
    {
        test(`a view of ${mib} MiB written out by the call that lets its frames go is written`
            + ` whole: ${how} (${bits}-bit)`, { timeout: 60000 }, async t=>{
            const size = mib * MIB;
            const data = patterned(size);
            const source = await countedBundle({ 'data.bin': data });
            t.after(()=>source.cleanup());
            const app = await createApp({ ...machine(bits), ...options, memorySize: 128 * MIB,
                bundle: source.bundle, executable: programOf(bits, [open('f', 'data.bin'),
                    section('s', 'f'), map('v', 's'),
                    { call: 'CreateFileA', into: 'o',
                        with: [{ text: 'C:\\out.bin' }, WRITE, 0, 0, 2, 0, 0] },
                    { call: 'WriteFile', into: 'ok',
                        with: [{ of: 'o' }, { of: 'v' }, size, { to: 'done' }, 0] },
                    { note: 'ok' }]) });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [1]);
            const { trimmed } = app.diagnostics().find((/** @type {any} */ layer)=>
                layer.name === 'cpu').metrics.frames;
            assert.ok(trimmed > 64, `${trimmed} frames let go of: the call met no pressure`);
            const out = await app.files.read('C:\\out.bin');
            assert.ok(out && Buffer.compare(out, data) === 0, 'the file is the view');
        });
    }
}

/** `steps` over a file the program makes itself first, a copy of the bundle's.
 * @param {Step[]} steps @returns {Step[]} */
const overMade = steps=>[{ call: 'CopyFileA',
    with: [{ text: 'C:\\data.bin' }, { text: 'C:\\made.bin' }, 0] },
...steps.map(step=>(!('call' in step) ? step : { ...step, with: step.with.map(one=>(
    typeof one === 'object' && 'text' in one && one.text === 'C:\\data.bin'
        ? { text: 'C:\\made.bin' } : one)) }))];

for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
{
    test(`a large file the program made is mapped without reading it whole (${bits}-bit)`,
        { timeout: 60000 }, async t=>{
            const size = 32 * MIB;
            const touched = [0, 5 * MIB + 4096, 17 * MIB + 8, size - 4];
            const source = await countedBundle({ 'data.bin': patterned(size) });
            t.after(()=>source.cleanup());
            const app = await createApp({ ...machine(bits), bundle: source.bundle,
                executable: programOf(bits, overMade([open('f', 'data.bin', READ | WRITE),
                    section('s', 'f', PAGE_READWRITE), map('v', 's'),
                    ...touched.map(at=>peek('v', at)), ...writeWord('f', 5 * MIB + 4096),
                    peek('v', 5 * MIB + 4096), peek('v', 5 * MIB + 4100), unmap('v')])) });
            t.after(()=>app.dispose());
            assert.equal(await app.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await app.files.read(JOURNAL)),
                [...touched.map(wordAt), NEW, wordAt(5 * MIB + 4100)]);
            const metrics = (/** @type {string} */ name)=>app.diagnostics().find(
                (/** @type {any} */ layer)=>layer.name === name).metrics;
            assert.equal(copiedOf(app), undefined, 'nothing read whole');
            const { frames } = metrics('cpu');
            assert.ok(frames.held <= 128, `${frames.held} frames held for four touched`);
            assert.equal(metrics('filesystem').pageFile.outstanding, 0, 'its pieces let go of');
            t.diagnostic(`${frames.held} frames held`);
        });
}

for (const [how, options, packing] of RUNS.slice(0, 4))
{
    for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
    {
        test(`random programs over a file and its views see what Windows shows: ${how},`
            + ` ${bits}-bit`, { timeout: 120000 }, async t=>{
            // The last six over a file the program made.
            for (let seed = 1; seed <= 12; seed++)
            {
                const made = seed > 6;
                const { original, steps, sees, left } = randomViews(made ? seed - 6 : seed);
                assert.ok(sees.length > 20, 'the program looks at what it did');
                const source = await countedBundle({ 'data.bin': original }, packing);
                t.after(()=>source.cleanup());
                const app = await createApp({ ...machine(bits), ...options, bundle: source.bundle,
                    executable: programOf(bits, made ? overMade(steps) : steps) });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 50000 }), 0, `seed ${seed}`);
                assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), sees, `seed ${seed}`);
                const now = Buffer.from(await app.files.read(
                    made ? 'C:\\made.bin' : 'C:\\data.bin'));
                assert.ok(now.equals(left), `seed ${seed}: the file as the program left it`);
            }
        });
    }
}

for (const [how, options, packing] of RUNS)
{
    for (const bits of /** @type {(32 | 64)[]} */ ([32, 64]))
    {
        test(`two processes taking turns over a file, grown and cut between them, see one file:`
            + ` ${how}, ${bits}-bit`, { timeout: 120000 }, async t=>{
            const apart = options.concurrency !== undefined;
            const happened = { grown: 0, cut: 0, refused: 0 };
            for (let seed = 1; seed <= (apart ? 3 : 6); seed++)
            {
                const { original, programs: [first, second], left, ends } = randomPair(seed,
                    { apart });
                happened.grown += ends.grown;
                happened.cut += ends.cut;
                happened.refused += ends.refused;
                const source = await countedBundle({ 'data.bin': original }, packing);
                t.after(()=>source.cleanup());
                const app = await createApp({ executable: programOf(bits, first.steps),
                    files: [{ path: OTHER.path,
                        bytes: programOf(bits, second.steps, OTHER.journal) }],
                    ...machine(bits), ...options, bundle: source.bundle });
                t.after(()=>app.dispose());
                assert.equal(await app.run({ timeoutMs: 50000 }), 0, `seed ${seed}`);
                assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), first.sees,
                    `seed ${seed}: the first process`);
                assert.deepEqual(wordsOf(await app.files.read(OTHER.journal)), second.sees,
                    `seed ${seed}: the second`);
                const now = Buffer.from(await app.files.read('C:\\data.bin'));
                assert.ok(now.equals(left), `seed ${seed}: the file as they left it`);
            }
            assert.ok(Math.min(...Object.values(happened)) > 0, JSON.stringify(happened));
        });
    }
}
