/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { account, accountedLines, compact, diffLines, footprintOf,
    memoryLines, protections, smapsRegions, summariseMemory,
    systemOf } from './memory-dump.mjs';

const MB = 1 << 20;
const hex = (/** @type {number} */ n)=>({ units: 'bytes', value: n.toString(16) });
const sized = (/** @type {number} */ size, effective = size)=>({ attrs: { size: hex(size),
    effective_size: hex(effective) } });

test('a process\'s totals and allocators are joined, parents made, the rest outside', ()=>{
    const trace = { traceEvents: [
        { ph: 'M', pid: 1, name: 'process_name', args: { name: 'Renderer' } },
        // Chrome sends the totals in an event apart from the allocators.
        { ph: 'v', pid: 1, args: { dumps: { process_totals: {
            private_footprint_bytes: (900 * MB).toString(16) } } } },
        { ph: 'v', pid: 1, args: { dumps: { allocators: {
            'malloc': sized(50 * MB, 20 * MB),
            'malloc/allocated_objects': sized(40 * MB, 10 * MB),
            // Only the leaves dumped: `v8` and `v8/workers/heap` are made from them.
            'v8/workers/heap/code_space': sized(10 * MB),
            'v8/workers/heap/old_space': sized(6 * MB),
            'global/g': sized(16 * MB),
        } } } },
    ], footprint: { 1: systemOf({ footprint: 900 * MB,
        categories: { 'app-specific tag 16': { dirty: 600 * MB, swapped: 50 * MB } },
        regions: [
            // One wasm memory: regions of 128 MB side by side, one span.
            ...[0, 1, 2, 3].map(at=>({ name: 'app-specific tag 16',
                addr: 0x300000000 + at * 128 * MB, vsize: 128 * MB,
                dirty: at < 3 ? 128 * MB : 0 })),
            // Not adjacent: a span of its own, too small to list alone.
            { name: 'app-specific tag 16', addr: 0x400000000, vsize: 256 << 10, dirty: 3 * MB },
            { name: 'app-specific tag 16', addr: 0x500000000, vsize: 256 << 10, dirty: 3 * MB },
            // A region's compressed pages are held too.
            { name: 'app-specific tag 14', addr: 0x400040000, vsize: 16 * MB, dirty: 5 * MB,
                swapped: 4 * MB },
            // macOS lists the page tables as a region with no address.
            { name: 'page table', vsize: 8 * MB, dirty: 8 * MB },
        ] }) } };
    const [renderer] = summariseMemory(trace);
    const of = (/** @type {string} */ name)=>renderer.allocators.find(a=>a.name === name);
    assert.equal(renderer.name, 'Renderer');
    assert.equal(renderer.footprint, 900 * MB);
    assert.deepEqual(of('malloc'), { name: 'malloc', size: 50 * MB, effective: 20 * MB });
    assert.deepEqual(of('v8'), { name: 'v8', size: 16 * MB, effective: 16 * MB });
    assert.equal(of('v8/workers/heap')?.size, 16 * MB);
    const lines = memoryLines([renderer]);
    assert.match(lines[0],
        /private footprint 900 MB, allocators 36 MB effective, outside every allocator 864 MB$/);
    assert.ok(lines.includes('       20 MB     50 MB  malloc'), lines.join('\n'));
    assert.ok(lines.includes('      600 MB  app-specific tag 16 (V8)'), lines.join('\n'));
    assert.ok(lines.includes('  largest spans of adjacent regions (held of reserved, where;'
        + ' all spans 407 MB of the footprint):'), lines.join('\n'));
    assert.ok(lines.includes('        8 MB of     8 MB  page table with no address, 1 region(s)'),
        lines.join('\n'));
    assert.ok(lines.includes('      384 MB of   512 MB  app-specific tag 16 at 0x300000000,'
        + ' 4 region(s)'), lines.join('\n'));
    assert.ok(lines.includes('        9 MB of    16 MB  app-specific tag 14 at 0x400040000,'
        + ' 1 region(s)'), lines.join('\n'));
    assert.ok(lines.includes('        6 MB in 2 smaller spans of app-specific tag 16, most of'
        + ' 256 KB'), lines.join('\n'));
});

test('the footprints of a light dump: the largest renderer, the GPU process and all of them', ()=>{
    const named = (/** @type {number} */ pid, /** @type {string} */ name, /** @type {number} */ mb)=>[
        { ph: 'M', pid, name: 'process_name', args: { name } },
        { ph: 'v', pid, args: { dumps: { process_totals: {
            private_footprint_bytes: (mb * MB).toString(16) } } } }];
    const browser = named(1, 'Browser', 40);
    assert.deepEqual(footprintOf([...browser, ...named(2, 'Renderer', 30),
        ...named(3, 'Renderer', 900), ...named(4, 'GPU Process', 200)]),
    { renderer: 900 * MB, gpu: 200 * MB, all: 1170 * MB });
    assert.deepEqual(footprintOf(browser), { renderer: null, gpu: null, all: 40 * MB });
    assert.throws(()=>footprintOf([]), /named no process/);
});

test('a process without the system\'s view says so; allocators past it are not "outside"', ()=>{
    const [gpu] = summariseMemory({ traceEvents: [
        { ph: 'v', pid: 2, args: { dumps: { process_totals: {
            private_footprint_bytes: (100 * MB).toString(16) },
        allocators: { gpu: sized(150 * MB) } } } },
    ] });
    assert.equal(gpu.system, 'not measured: no system view was taken');
    const lines = memoryLines([gpu]);
    assert.match(lines[0], /allocators past the footprint by 50 MB$/);
    assert.ok(lines.includes('  by tag: not measured: no system view was taken'));
});

test('the footprint is split by owner: code by protection, a wasm memory by its size', ()=>{
    const names = ['app-specific tag 16', 'app-specific tag 14', 'stack'];
    /** @type {[number, number, number, number, string][]} */
    const rows = [
        // Executable: JS code (the dump's code space, 20 MB) and wasm code.
        [0x100000000, 128 * MB, 30 * MB, 0, 'rwx'],
        // A 64 MiB wasm memory and its guard, 8 GiB as V8 reserves one, then another
        // reservation's pages beside it.
        [0x200000000, 64 * MB, 40 * MB, 0, 'rw-'],
        [0x204000000, 8 * 1024 * MB - 64 * MB, 0, 0, '---'],
        [0x400000000, 32 * MB, 65 * MB, 0, 'rw-'],
        // Pages a heap let go: inaccessible, still held.
        [0x402000000, 16 * MB, 5 * MB, 0, '---'],
        [0x500000000, 512 * MB, 100 * MB, 1, 'rw-'],
        [0x600000000, 1 * MB, 1 * MB, 2, 'rw-'],
    ];
    // V8's isolates claim 30 MB of malloc they made: malloc's effective size drops by
    // it, its own size does not, and none of it lies on V8's tag.
    const allocators = [['v8', 90], ['v8/workers/heap', 60], ['v8/workers/heap/code_space', 20],
        ['v8/workers/malloc', 30], ['blink_gc', 5], ['malloc', 70, 40],
        ['malloc/allocated_objects', 50, 20], ['partition_alloc', 20],
        ['partition_alloc/allocated_objects', 15]]
        .map(([name, mb, effective = mb])=>({ name: String(name), size: Number(mb) * MB,
            effective: Number(effective) * MB }));
    const accounted = account({ footprint: 241 * MB, names, rows }, allocators,
        [{ label: '/a/worker.js', before: { usedSize: 30 * MB, totalSize: 40 * MB,
            backingStorageSize: 2 * MB }, after: { usedSize: 10 * MB, totalSize: 12 * MB,
            backingStorageSize: MB } },
        { label: 'missing', before: { usedSize: MB, totalSize: MB }, after: null },
        { label: 'empty', before: null, after: { usedSize: MB, totalSize: MB,
            backingStorageSize: 0 } }],
        null, [{ name: 'the guest\'s', bytes: 64 * MB }, { name: 'another', bytes: 8 * MB }]);
    const of = Object.fromEntries(accounted.owners.map(o=>[o.owner, o.bytes / MB]));
    assert.deepEqual(of, {
        'JS code (V8 code space)': 20,
        'wasm code (executable pages past JS code)': 10,
        'wasm memory: the guest\'s': 40,
        'wasm memory: another, no reservation of its size': 0,
        'V8 heaps but code (old, new, large, trusted)': 40,
        'Oilpan (Blink GC)': 5,
        'V8 pages made inaccessible, still held': 5,
        'V8 tag, rest (no heap or memory counts it)': 20,
        'malloc, live': 50,
        'malloc, allocator overhead (free slots, metadata)': 20,
        'Blink partitions (buffers, array buffers, strings), live': 15,
        'Blink partitions, allocator overhead': 5,
        'PartitionAlloc tag, rest (no allocator counts it)': 10,
        'system: the rest (libraries\' data, stacks, page tables, smaller tags)': 1,
    });
    // Every region's bytes go to one row.
    assert.equal(accounted.owners.reduce((s, o)=>s + o.bytes, 0), 241 * MB);
    // A trace that kept what was compressed splits the inaccessible pages by it.
    const split = account({ footprint: 241 * MB, names, rows: rows.map(r=>[...r,
        r[4] === '---' && r[2] > 0 ? 3 * MB : 0]) }, allocators, [], null,
    [{ name: 'the guest\'s', bytes: 64 * MB }]);
    const parts = Object.fromEntries(split.owners.map(o=>[o.owner, o.bytes / MB]));
    assert.equal(parts['V8 pages made inaccessible, still held, compressed'], 3);
    assert.equal(parts['V8 pages made inaccessible, still held, resident'], 2);
    assert.equal(parts['V8 pages made inaccessible, still held'], undefined);
    assert.equal(split.owners.reduce((s, o)=>s + o.bytes, 0), 241 * MB);
    const lines = accountedLines(accounted);
    assert.ok(lines.includes('       30 MB  not accounted'), lines.join('\n'));
    assert.ok(lines.includes('       30 of 40 MB ->      10 of 12 MB, buffers 2 MB -> 1 MB'
        + '  /a/worker.js'), lines.join('\n'));
    assert.ok(lines.some(line=>line.endsWith('buffers not measured -> not measured  missing')));
    assert.ok(lines.some(line=>line.endsWith('buffers not measured -> 0 MB  empty')));
    const note = lines.find(line=>line.includes('executable pages (JS code, wasm code)'));
    assert.match(String(note), /every thread's together/);
    assert.match(String(note), /`held by the process`/);
    assert.ok(!accountedLines({ ...accounted, owners: accounted.owners.filter(o=>
        !o.owner.startsWith('wasm code')) }).some(line=>line.includes('executable pages (JS')));
    // Once collected, each owner beside its figure in play; one gone entirely reads 0.
    const after = account({ footprint: 236 * MB, names, rows: rows.filter(r=>r[2] !== 5 * MB
        || r[4] !== '---') }, allocators, [], null);
    const both = accountedLines({ ...accounted, collected: after });
    assert.ok(both.includes('      241 MB     236 MB  footprint'), both.join('\n'));
    assert.ok(both.includes('        5 MB       0 MB  V8 pages made inaccessible, still held'
        + ' (measured)'), both.join('\n'));
    // After a pressure signal, a third column: malloc's free slots given back.
    const purged = account({ footprint: 226 * MB, names, rows: rows.filter(r=>r[2] !== 5 * MB
        || r[4] !== '---') }, allocators.map(a=>(a.name === 'malloc'
        ? { ...a, size: 60 * MB } : a)), [], null);
    const three = accountedLines({ ...accounted, collected: after, purged });
    assert.ok(three.includes('      241 MB     236 MB     226 MB  footprint'), three.join('\n'));
    assert.ok(three.includes('       20 MB      20 MB      10 MB  malloc, allocator overhead'
        + ' (free slots, metadata) (from the dump)'), three.join('\n'));
});

test('Linux\'s map is accounted without tags: code by protection, the rest by the dump', ()=>{
    const one = (/** @type {string} */ range, /** @type {string} */ prot,
        /** @type {number} */ anonymous, /** @type {number} */ swap = 0, name = '')=>
        `${range} ${prot} 00000000 00:00 0 ${name}\nSize: 4 kB\nRss: 999999 kB\n`
        + `Anonymous: ${anonymous * 1024} kB\nSwap: ${swap * 1024} kB\nVmFlags: rd wr\n`;
    const view = smapsRegions([
        // The run's memory, 64 MiB of a reservation, and its guard.
        one('200000000-204000000', 'rw-p', 38, 2), one('204000000-400000000', '---p', 0),
        // Heaps and partitions, untold from each other; code; a library's own pages.
        one('500000000-520000000', 'rw-p', 100), one('600000000-608000000', 'rwxp', 30),
        one('700000000-700100000', 'r--p', 1, 0, '/lib/libc.so.6')].join(''));
    assert.equal(view.footprint, 171 * MB);
    const allocators = [['v8', 60], ['v8/workers/heap', 50], ['v8/workers/heap/code_space', 20],
        ['blink_gc', 5], ['malloc', 30], ['malloc/allocated_objects', 24], ['partition_alloc', 10],
        ['partition_alloc/allocated_objects', 9]].map(([name, mb])=>({ name: String(name),
        size: Number(mb) * MB, effective: Number(mb) * MB }));
    const { owners } = account(compact(view), allocators, [], null,
        [{ name: 'the guest\'s', bytes: 64 * MB }]);
    assert.deepEqual(Object.fromEntries(owners.map(o=>[o.owner, o.bytes / MB])), {
        'JS code (V8 code space)': 20,
        'wasm code (executable pages past JS code)': 10,
        'wasm memory: the guest\'s': 40,
        'V8 heaps but code (old, new, large, trusted)': 30,
        'Oilpan (Blink GC)': 5,
        'malloc, live': 24,
        'malloc, allocator overhead (free slots, metadata)': 6,
        'Blink partitions (buffers, array buffers, strings), live': 9,
        'Blink partitions, allocator overhead': 1,
        'anonymous memory, rest (no heap, memory or allocator counts it)': 25,
        'system: the rest (libraries\' data, stacks, page tables, smaller tags)': 1,
    });
    assert.equal(owners.reduce((sum, o)=>sum + o.bytes, 0), view.footprint);
});

test('vmmap\'s regions are read by start, end and protection', ()=>{
    assert.deepEqual(protections([
        'REGION TYPE                    START - END         [ VSIZE  RSDNT  DIRTY   SWAP] PRT/MAX',
        'Memory Tag 255     10f9e0000-1179d0000    [127.9M     0K     0K     0K] ---/rwx SM=NUL',
        'Memory Tag 255     102ba4000-102ba8000    [   16K    16K    16K     0K] rw-/rwx SM=COW',
    ].join('\n')), [{ from: 0x102ba4000, to: 0x102ba8000, prot: 'rw-' },
        { from: 0x10f9e0000, to: 0x1179d0000, prot: '---' }]);
});

test('a region is kept with its held bytes and, apart, those of them compressed', ()=>{
    const kept = compact({ footprint: 9, regions: [
        { addr: 4096, vsize: 8192, dirty: 1, swapped: 3, name: 'app-specific tag 16', prot: '---' },
        { vsize: 16, dirty: 2, name: 'page table' }] });
    assert.deepEqual(kept.rows, [[4096, 8192, 4, 0, '---', 3], [-1, 16, 2, 1, '?', 0]]);
    assert.deepEqual(kept.names, ['app-specific tag 16', 'page table']);
});

test('two dumps of a run say what each process, owner and allocator gained or let go', ()=>{
    const process = (/** @type {number} */ footprint, /** @type {number} */ malloc,
        /** @type {number} */ v8, /** @type {number} */ owner)=>({ pid: 7, name: 'Renderer',
        footprint: footprint * MB, system: 'not measured',
        allocators: [{ name: 'malloc', size: malloc * MB, effective: malloc * MB },
            { name: 'v8', size: v8 * MB, effective: v8 * MB },
            { name: 'v8/main/heap', size: v8 * MB, effective: v8 * MB },
            { name: 'v8/main/heap/old_space', size: 1, effective: 999 * MB }],
        accounted: { footprint: footprint * MB, owners: [{ owner: 'wasm code', how: 'derived',
            bytes: owner * MB }], isolates: [], collected: null } });
    /** @type {any[]} */
    const first = [process(1600, 300, 400, 200)];
    /** @type {any[]} */
    const second = [process(1400, 180, 390, 200)];
    const lines = diffLines(first, second);
    assert.equal(lines[0], 'Renderer (pid 7): footprint -200 MB (1600 -> 1400)');
    assert.deepEqual(lines.slice(1), ['  by allocator (effective):', '     -120 MB  malloc',
        '      -10 MB  v8']);
});
