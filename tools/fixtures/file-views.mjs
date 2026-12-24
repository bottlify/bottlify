/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the tests of views of files share (`file-views*.itest.js`): the steps a program is made
 * of, the cases and the ways to run them.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createApp } from '../../modules/core/src/app.js';
import {
    JOURNAL, countedBundle, patterned, programOf, wordAt, wordsOf,
} from './file-programs.mjs';
import { OTHER, randomPair, randomViews } from './random-views.mjs';

/** @typedef {import('./file-programs.mjs').Step} Step */
/** @typedef {import('./file-programs.mjs').Operand} Operand */

export const MIB = 1 << 20;
export const READ = 0x80000000;
export const WRITE = 0x40000000;
export const PAGE_READONLY = 2;
export const PAGE_READWRITE = 4;
const PAGE_WRITECOPY = 8;
const PAGE_EXECUTE_READ = 0x20;
const PAGE_EXECUTE_READWRITE = 0x40;
const MAXIMUM_ALLOWED = 0x02000000;
const MAP_COPY = 1;
export const MAP_WRITE = 2;
export const MAP_READ = 4;
export const NEW = 0x5a5a1234;

/** @param {string} into @param {string} name @param {number} [access] @returns {Step} */
export const open = (into, name, access = READ)=>({ call: 'CreateFileA',
    with: [{ text: `C:\\${name}` }, access | 0, 7, 0, 3, 0, 0], into });
/** @param {string} into @param {string} file @param {number} [page] @returns {Step} */
export const section = (into, file, page = PAGE_READONLY)=>({ call: 'CreateFileMappingA',
    with: [{ of: file }, 0, page, 0, 0, 0], into });
/** @param {string} into @param {string} of @param {number} [access] @param {number} [offset]
 * @param {number} [length] @returns {Step} */
export const map = (into, of, access = MAP_READ, offset = 0, length = 0)=>({ call: 'MapViewOfFile',
    with: [{ of }, access, 0, offset, length], into });
/** @param {string} view @returns {Step} */
export const unmap = view=>({ call: 'UnmapViewOfFile', with: [{ of: view }] });
/** @param {string} what @returns {Step} */
const close = what=>({ call: 'CloseHandle', with: [{ of: what }] });
/** @param {string} pointer @param {number} at @returns {Step} */
export const peek = (pointer, at)=>({ peek: pointer, at });
/** @param {string} pointer @param {number} at @param {number} [value] @returns {Step} */
export const poke = (pointer, at, value = NEW)=>({ poke: pointer, at, value });
/** The error of the call before it, noted. @returns {Step[]} */
export const error = ()=>[{ call: 'GetLastError', with: [], into: 'error' }, { note: 'error' }];
/** A word read through a handle, noted. @param {string} file @param {number} at @returns {Step[]} */
const readWord = (file, at)=>[
    { call: 'SetFilePointer', with: [{ of: file }, at, 0, 0] },
    { call: 'ReadFile', with: [{ of: file }, { to: 'v:word' }, 4, { to: 'done' }, 0] },
    { note: 'word' }];
/** A word written through a handle. @param {string} file @param {number} at @returns {Step[]} */
export const writeWord = (file, at, value = NEW)=>[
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

/** `steps` over a file the program makes itself first, a copy of the bundle's.
 * @param {Step[]} steps @returns {Step[]} */
export const overMade = steps=>[{ call: 'CopyFileA',
    with: [{ text: 'C:\\data.bin' }, { text: 'C:\\made.bin' }, 0] },
...steps.map(step=>(!('call' in step) ? step : { ...step, with: step.with.map(one=>(
    typeof one === 'object' && 'text' in one && one.text === 'C:\\data.bin'
        ? { text: 'C:\\made.bin' } : one)) }))];

/** How a run is set up. @type {[string, Record<string, any>, { local?: boolean, blockSize?: number, store?: boolean }][]} */
const RUNS = [
    ['one executor', {}, {}],
    ['two executors', { cpu: { cores: 2, eager: true } }, {}],
    ['a worker of its own', { concurrency: 2 }, {}],
    ['compressed blocks', {}, { store: false }],
    ['a bundle that has to be waited for', {}, { local: false }],
];

/** @param {32 | 64} bits @returns {{ machine?: 'amd64' }} */
export const machine = bits=>(bits === 64 ? { machine: 'amd64' } : {});

/**
 * The tests of views on one way of running a program: every case, random programs over a file
 * and its views, and two processes taking turns over one. A way a file, or a width of it where
 * node compiles the engine again for each worker: a file is one processor.
 *
 * @param {string[]} ways  names of `RUNS` @param {(32 | 64)[]} [widths]
 */
export function testViews(ways, widths = [32, 64]){
    const chosen = ways.map(way=>RUNS.find(([how])=>how === way)
        ?? assert.fail(`no way '${way}' to run a program`));
    for (const [how, options, packing] of chosen)
    {
        for (const bits of widths)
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
                            const words = new DataView(left.buffer, left.byteOffset,
                                left.byteLength);
                            assert.deepEqual(one.leaves.map(([at])=>
                                [at, words.getUint32(at, true)]),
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

    // Those that read a bundle where it lies.
    for (const [how, options, packing] of chosen.filter(([, , { local }])=>local !== false))
    {
        for (const bits of widths)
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
                    const app = await createApp({ ...machine(bits), ...options,
                        bundle: source.bundle,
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

    for (const [how, options, packing] of chosen)
    {
        for (const bits of widths)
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
}
