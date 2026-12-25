/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Views of files as a program has them, on the engine and at both widths: a page
 * comes at its first touch, whatever the file's size, and what a view, a handle
 * and another view of one file show is what Windows shows. The cases every way of running a
 * program answers alike are in the files beside it, a way each (`testViews`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { launched, tablesOfLaunched } from '../../../../../../tools/fixtures/launched-program.mjs';
import { createApp } from '../../../app.js';
import {
    JOURNAL, countedBundle, patterned, programOf, sweptOf, wordAt, wordsOf,
} from '../../../../../../tools/fixtures/file-programs.mjs';
import {
    MAP_READ, MAP_WRITE, MIB, NEW, PAGE_READONLY, PAGE_READWRITE, READ, WRITE, error, machine, map,
    open, overMade, peek, poke, section, unmap, writeWord,
} from '../../../../../../tools/fixtures/file-views.mjs';

/** @typedef {import('../../../../../../tools/fixtures/file-programs.mjs').Step} Step */

/** A program's options run as `how` says: on so many executors, or in a worker of its own.
 * @param {Record<string, any>} how */
const placed = how=>(/** @type {any} */ own)=>(how.across ? launched(own)
    : { ...own, ...how.cpu ? { cpu: how.cpu } : {} });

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
            const { frames } = app.debug.tables().find((/** @type {any} */ layer)=>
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
            const { filled } = app.debug.tables().find((/** @type {any} */ layer)=>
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
const copiedOf = app=>app.debug.tables().find((/** @type {any} */ layer)=>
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
        ['a worker of its own', { across: true }, ['read', 'read by a host call']]]))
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
                const app = await createApp(placed(options)({ ...machine(bits),
                    bundle: source.bundle,
                    executable: programOf(bits, [open('f', 'data.bin', READ | WRITE),
                        section('s', 'f', PAGE_READWRITE), map('v', 's', MAP_WRITE), { note: 'v' },
                        { catches: 'filter' }, step]) }));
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
        ['one executor', {}], ['a worker of its own', { across: true }]]))
    {
        const who = options.across ? 'CopyFile is'
            : 'CopyFile and a write of the page\'s own are';
        test(`${who} given the room of a view's clean frames:`
            + ` ${how} (${bits}-bit)`, { timeout: 60000 }, async t=>{
            // A process in a worker has some 27 MiB of the 128 less for its frames and files.
            const copied = patterned((options.across ? 32 : 40) * MIB);
            const source = await countedBundle({ 'data.bin': patterned(64 * MIB),
                'other.bin': copied });
            t.after(()=>source.cleanup());
            const run = (/** @type {Step[]} */ steps)=>createApp(placed(options)({
                ...machine(bits), memorySize: 128 * MIB, bundle: source.bundle,
                executable: programOf(bits, [
                    open('f', 'data.bin'), section('s', 'f'), map('v', 's'),
                    { sweep: 'v', at: 0, stride: 0x10000, count: 1024 }, ...steps]) }));
            const copying = await run([{ call: 'CopyFileA', into: 'ok',
                with: [{ text: 'C:\\other.bin' }, { text: 'C:\\out.bin' }, 0] }, { note: 'ok' }]);
            t.after(()=>copying.dispose());
            assert.equal(await copying.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await copying.files.read(JOURNAL)),
                [sweptOf(0, 0x10000, 1024), 1]);
            const out = await copying.files.read('C:\\out.bin');
            assert.ok(out && Buffer.compare(out, copied) === 0, 'the copy, byte for byte');

            if (options.across)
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
        ...(bits === 32 ? [44, 80] : [36, 48, 64]).map(size=>[size, 'one executor', {}]),
        [36, 'a worker of its own', { across: true }]]))
    {
        test(`a view of ${mib} MiB written out by the call that lets its frames go is written`
            + ` whole: ${how} (${bits}-bit)`, { timeout: 60000 }, async t=>{
            const size = mib * MIB;
            const data = patterned(size);
            const source = await countedBundle({ 'data.bin': data });
            t.after(()=>source.cleanup());
            const app = await createApp(placed(options)({ ...machine(bits), memorySize: 128 * MIB,
                bundle: source.bundle, executable: programOf(bits, [open('f', 'data.bin'),
                    section('s', 'f'), map('v', 's'),
                    { call: 'CreateFileA', into: 'o',
                        with: [{ text: 'C:\\out.bin' }, WRITE, 0, 0, 2, 0, 0] },
                    { call: 'WriteFile', into: 'ok',
                        with: [{ of: 'o' }, { of: 'v' }, size, { to: 'done' }, 0] },
                    { note: 'ok' }]) }));
            t.after(()=>app.dispose());
            const tables = options.across ? tablesOfLaunched(app) : null;
            assert.equal(await app.run({ timeoutMs: 50000 }), 0);
            assert.deepEqual(wordsOf(await app.files.read(JOURNAL)), [1]);
            const { trimmed } = (tables?.('cpu') ?? (await app.debug.tables()).find(
                (/** @type {any} */ layer)=>layer.name === 'cpu').metrics).frames;
            assert.ok(trimmed > 64, `${trimmed} frames let go of: the call met no pressure`);
            const out = await app.files.read('C:\\out.bin');
            assert.ok(out && Buffer.compare(out, data) === 0, 'the file is the view');
        });
    }
}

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
            const tables = await app.debug.tables();
            const metrics = (/** @type {string} */ name)=>tables.find(
                (/** @type {any} */ layer)=>layer.name === name).metrics;
            assert.equal(copiedOf(app), undefined, 'nothing read whole');
            const { frames } = metrics('cpu');
            assert.ok(frames.held <= 128, `${frames.held} frames held for four touched`);
            assert.equal(metrics('filesystem').pageFile.outstanding, 0, 'its pieces let go of');
            t.diagnostic(`${frames.held} frames held`);
        });
}
