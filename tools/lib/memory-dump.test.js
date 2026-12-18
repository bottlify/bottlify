/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import test from 'node:test';
import { memoryLines, summariseMemory, systemOf } from './memory-dump.mjs';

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
