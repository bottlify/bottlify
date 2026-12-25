/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Access, RegionKind, createRegionMap } from './regions.js';
import { bytesMadeIn } from '../../graphics/opengl/allocation-by-file.fixture.js';
import { createAccessors } from './accessors.js';
import { decodeAnsiBytes } from '../../../system/text.js';
import { DwordReader } from './reader.js';

/** @this {{readPhysical: (at: number, bytes: number) => Uint8Array}}
 * @param {number} at @param {number} length */
function snapshotPhysical(at, length){
    return this.readPhysical(at, length).slice();
}

/**
 * A stand-in for guest physical memory.
 *
 * @param {number} [size]
 */
function fakeMemory(size = 0x10000){
    const bytes = new Uint8Array(size);
    return {
        bytes,
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address, address + length),
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    };
}

/**
 * The engine's memory as the accessors see it, with the paths it offers kept
 * apart: `writePhysical` is the one that tells the translator about a
 * page it may have translated, `writeData` and `fillData` the ones that go
 * straight into memory. The log of which path a call took is the only way to
 * see the difference from outside, since all three leave the same bytes.
 *
 * @param {number} [size]
 */
function machineMemory(size = 0x10000){
    const bytes = new Uint8Array(size);
    /** @type {string[]} */
    const took = [];
    return {
        bytes,
        took,
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.subarray(address, address + length),
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>{
            took.push('writePhysical');
            bytes.set(data, address);
        },
        /** @param {number} address @param {Uint8Array} data */
        writeData: (address, data)=>{
            took.push('writeData');
            bytes.set(data, address);
        },
        /** @param {number} address @param {number} value @param {number} length */
        fillData: (address, value, length)=>{
            took.push('fillData');
            bytes.fill(value, address, address + length);
        },
    };
}

test('a write from a larger source checks, holds and charges the destination span', ()=>{
    const machine = fakeMemory();
    const source = Uint8Array.of(1, 2, 3, 4, 5);
    /** @type {number[]} */
    const told = [];
    /** @type {import('../../../system/port.js').WriteFrom} */
    const writePhysicalFrom = (address, bytes, from, length)=>{
        assert.equal(bytes, source);
        told.push(address, from, length);
        machine.writePhysical(address, bytes.slice(from, from + length));
    };
    for (const raw of [machine, { ...machine, writePhysicalFrom }])
    {
        told.length = 0;
        const memory = createAccessors({ raw, regions: mapWithPages(),
            holds: { writing: (at, length)=>void told.push(at, length) },
            charge: length=>void told.push(length) });
        memory.writeFrom(0x8ffd, source, 1, 3);
        assert.deepEqual([...machine.bytes.slice(0x8ffd, 0x9001)], [2, 3, 4, 0]);
        assert.throws(()=>memory.writeFrom(0x8ffe, source, 1, 3));
        assert.deepEqual(told, raw === machine ? [0x8ffd, 3, 3] : [0x8ffd, 3, 3, 0x8ffd, 1, 3]);
    }
});

/** A region of several pages, for a fill that has to cross one. */
function mapWithPages(){
    const regions = createRegionMap();
    regions.register({
        name: 'heap', base: 0x4000, size: 0x4000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'generated', base: 0x8000, size: 0x1000,
        kind: RegionKind.THUNK_CODE, access: Access.READ_WRITE_EXECUTE,
    });
    return regions;
}

function mapWithCode(){
    const regions = createRegionMap();
    regions.register({
        name: 'code', base: 0x1000, size: 0x1000,
        kind: RegionKind.THUNK_CODE, access: Access.READ_EXECUTE,
    });
    regions.register({
        name: 'data', base: 0x2000, size: 0x1000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    return regions;
}

test('an integer split over MMU frames never needs a joined physical window', ()=>{
    const machine = machineMemory(0x20000);
    machine.bytes.set([0xcc, 0xab, 0xfe, 0x80], 0xfffe);
    const regions = createRegionMap();
    regions.register({ name: 'data', base: 0xf000, size: 0x2000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE });
    let visits = 0;
    /** @type {import('../../../system/port.js').FoldBytes} */
    const foldPhysical = (address, length, take, seed)=>{
        for (let at = 0; at < length; at++)
        {
            visits++;
            seed = take(seed, at, machine.readPhysical(address + at, 1));
        }
        return seed;
    };
    const raw = { ...machine, foldPhysical, ramView: ()=>machine.bytes,
        readU32: ()=>assert.fail('read beyond the word'), readPhysical: ()=>assert.fail('join') };
    const reader = new DwordReader(regions, raw);
    const memory = createAccessors({ raw, regions, reader });
    assert.equal(memory.readU16(0xfffe), 0xabcc);
    assert.equal(visits, 0, 'single-frame reads still borrow the RAM');
    assert.equal(memory.readU16(0xffff), 0xfeab);
    assert.equal(visits, 2);
    assert.throws(()=>memory.readU16(0x10fff), /Unmapped/);
    assert.equal(visits, 2);
    const fallback = createAccessors({ raw: { ...raw, readU32: undefined }, regions });
    assert.equal(fallback.readU32(0xfffe), 0x80feabcc);
});

test('a fold checks every region before the first borrowed byte', ()=>{
    const machine = machineMemory();
    machine.bytes.set([3, 4], 0x1fff);
    let visits = 0;
    /** @type {import('../../../system/port.js').FoldBytes} */
    const foldPhysical = (address, length, take, seed)=>{
        visits++;
        return take(seed, 0, machine.readPhysical(address, length));
    };
    const raw = { ...machine, foldPhysical, readPhysical: ()=>assert.fail('joined bytes') };
    const { foldBytes } = createAccessors({ raw, regions: mapWithCode() });
    assert.throws(()=>foldBytes(0x2fff, 2, ()=>assert.fail('partial read'), 0), /Unmapped/);
    assert.equal(visits, 0);
    assert.equal(foldBytes(0x1fff, 2, (sum, at, part)=>sum + part[0] + part[1], 0), 7);
    assert.equal(visits, 1);
    // By place: the same check first, a memory's own where it has one, else its views.
    const add = (/** @type {number} */ sum, /** @type {number} */ _, /** @type {Uint8Array} */ bytes,
        from = 0)=>sum + bytes[from] + bytes[from + 1];
    assert.equal(createAccessors({ raw, regions: mapWithCode() }).foldRuns(0x1fff, 2, add, 0), 7);
    assert.equal(visits, 2);
    const whole = machine.readPhysical(0, 0x3000);
    const placed = createAccessors({ regions: mapWithCode(), raw: { ...raw,
        foldRuns: (address, length, take, seed)=>take(seed, 0, whole, address, length) } });
    assert.throws(()=>placed.foldRuns(0x2fff, 2, ()=>assert.fail('partial read'), 0), /Unmapped/);
    assert.equal(placed.foldRuns(0x1fff, 2, add, 0), 7);
    assert.equal(placed.foldRuns(0x1fff, 0, ()=>assert.fail('empty read'), 5), 5);
    assert.equal(visits, 2);
});

test('bytes read into a buffer check their span first, through the machine\'s copy or a fold',
    ()=>{
        const machine = machineMemory();
        machine.bytes.set([3, 4], 0x1fff);
        /** @type {[number, number, number][]} */
        const copies = [];
        const copying = { ...machine,
            readInto: (/** @type {number} */ address, /** @type {number} */ length,
                /** @type {Uint8Array} */ into, /** @type {number} */ at)=>
            {
                copies.push([address, length, at]);
                into.set(machine.readPhysical(address, length), at);
                return length;
            } };
        /** @type {import('../../../system/port.js').FoldBytes} */
        const foldPhysical = (address, length, take, seed)=>
            take(seed, 0, machine.readPhysical(address, length));
        for (const raw of [copying, { ...machine, foldPhysical }])
        {
            const memory = createAccessors({ raw, regions: mapWithCode() });
            const into = new Uint8Array(5);
            assert.throws(()=>memory.readInto(0x2fff, 2, into, 1), /Unmapped/);
            assert.deepEqual([...into], [0, 0, 0, 0, 0], 'nothing copied of a span not all there');
            assert.equal(memory.readInto(0x1fff, 2, into, 2), 2);
            assert.deepEqual([...into], [0, 0, 3, 4, 0]);
        }
        assert.deepEqual(copies, [[0x1fff, 2, 2]]);
    });

test('an arena is there only where it holds memory: outside, a string faults and no loan is made',
    ()=>{
        const raw = { ...machineMemory(0x60000), wrote: ()=>{},
            writablePhysical: ()=>({ bytes: new Uint8Array(0), close: ()=>{} }) };
        // The frames at 0x20000 and 0x30000 of an arena from 0x10000 to 0x60000.
        const regions = createRegionMap({ backed: at=>at >= 0x20000 && at < 0x40000 });
        regions.register({ name: 'heap', base: 0x10000, size: 0x50000, kind: RegionKind.ARENA,
            access: Access.READ_WRITE });
        assert.equal(regions.extent(0x20010, 'read'), 0x40000);
        assert.equal(regions.extent(0x20010, 'write', 0x20020), 0x30000, 'no further than asked');
        assert.equal(regions.extent(0x40000, 'read'), 0x40000);
        const memory = createAccessors({ raw, regions });
        raw.bytes.set([0x61, 0], 0x2fffe);
        assert.equal(memory.readCString(0x2fffe, 0x10000), 'a');
        for (const at of [0x10000, 0x5fff0])
        {
            for (const read of [memory.readCString, memory.readWideString])
            {
                assert.throws(()=>read(at, 64), (/** @type {any} */ e)=>e?.code === 'GUEST_ACCESS'
                && e.address === at);
            }
            assert.equal(memory.writable(at, 4), null);
        }
        assert.ok(memory.writable(0x3fffc, 4));
        assert.equal(memory.writable(0x3fffc, 8), null, 'its end is not held');
    });

test('a string is looked for frame by frame, however far the caller would look', ()=>{
    // A limit of the whole space, as a program's string is read with, in a heap of 512 MB.
    let asked = 0;
    let held = 0x20010000;
    const raw = machineMemory(0x30000);
    const regions = createRegionMap({ backed: at=>{
        asked++;
        return at < held;
    } });
    regions.register({ name: 'heap', base: 0x10000, size: 0x20000000, kind: RegionKind.ARENA,
        access: Access.READ_WRITE });
    const memory = createAccessors({ raw, regions });
    raw.bytes.set([0x61, 0, 0x62, 0, 0, 0], 0x10010);
    for (const [name, read] of /** @type {[string, () => unknown][]} */ ([
        ['a', ()=>memory.readCString(0x10010, 0x3fffffff)],
        ['ab', ()=>memory.readWideString(0x10010, 0x7ffffffe)],
        [2, ()=>memory.scanWideString(0x10010, 0x7ffffffe)],
        [1, ()=>memory.scanCString(0x10010, 0x3fffffff).index]]))
    {
        asked = 0;
        assert.equal(read(), name);
        assert.ok(asked <= 2, `${name}: ${asked} frames asked for`);
    }
    // One with no end is followed to where the heap holds nothing more, and no further.
    raw.bytes.fill(0x61, 0x10000, 0x20000);
    held = 0x20000;
    for (const read of [memory.readCString, memory.readWideString, memory.scanCString])
    {
        asked = 0;
        assert.throws(()=>read(0x1fc02, 0x3fffffff), (/** @type {any} */ e)=>
            e?.code === 'GUEST_ACCESS' && e.address === 0x20000);
        assert.ok(asked <= 16, `${asked} frames asked for`);
    }
});

test('a layout that overlaps is refused when it is registered', ()=>{
    const regions = mapWithCode();
    assert.throws(
        ()=>regions.register({
            name: 'stack', base: 0x1800, size: 0x1000,
            kind: RegionKind.STACK, access: Access.READ_WRITE,
        }),
        /overlaps "code"/,
        'a stack growing into existing code is a layout bug, caught at registration');

    // Butting up against the end of a region is not an overlap.
    regions.register({
        name: 'stack', base: 0x3000, size: 0x1000,
        kind: RegionKind.STACK, access: Access.READ_WRITE,
    });
    assert.deepEqual(regions.list().map(r=>r.name), ['code', 'data', 'stack']);
});

test('a name is registered once: unregistering by it cannot take another owner\'s region', ()=>{
    const regions = mapWithCode();
    assert.throws(
        ()=>regions.register({
            name: 'code', base: 0x8000, size: 0x1000,
            kind: RegionKind.IMAGE, access: Access.READ_EXECUTE,
        }),
        /"code" is already registered/);
});

test('a region given back is gone from every answer, and its span can be registered again', ()=>{
    // A thread's stack outlives nothing but its thread: once it is given
    // back, a read there is a read of nothing, and the next stack goes there.
    const raw = fakeMemory();
    const regions = mapWithCode();
    const accessors = createAccessors({ raw, regions });
    regions.register({
        name: 'stack-1', base: 0x3000, size: 0x1000,
        kind: RegionKind.STACK, access: Access.READ_WRITE,
    });
    accessors.writeU32(0x3000, 5);
    assert.equal(accessors.readU32(0x3000), 5, 'remembered by the accessors and the map');

    regions.unregister('stack-1');
    assert.equal(regions.find(0x3000), undefined, 'not answered from a cache');
    assert.throws(()=>accessors.readU32(0x3000), /Unmapped/);
    assert.deepEqual(regions.list().map(r=>r.name), ['code', 'data']);
    assert.throws(()=>regions.unregister('stack-1'), /No region named/);

    regions.register({
        name: 'stack-2', base: 0x3000, size: 0x800,
        kind: RegionKind.STACK, access: Access.READ_WRITE,
    });
    assert.equal(regions.find(0x3000)?.name, 'stack-2');
});

test('access is checked against the region that holds it', ()=>{
    const regions = mapWithCode();

    regions.assert(0x2000, 4, 'write');
    regions.assert(0x1000, 4, 'execute');

    assert.throws(()=>regions.assert(0x1000, 4, 'write'), /does not permit write/,
        'thunk code is executable and read-only; writing to it is corruption');
    assert.throws(()=>regions.assert(0x2000, 4, 'execute'), /does not permit execute/);
    assert.throws(()=>regions.assert(0x9000, 4, 'read'), /Unmapped read/);
});

test('protect tightens a region after it has been filled in', ()=>{
    const regions = createRegionMap();
    regions.register({
        name: 'thunks', base: 0x1000, size: 0x100,
        kind: RegionKind.THUNK_CODE, access: Access.READ_WRITE_EXECUTE,
    });

    regions.assert(0x1000, 4, 'write');
    regions.protect('thunks', Access.READ_EXECUTE);
    assert.throws(()=>regions.assert(0x1000, 4, 'write'), /does not permit write/,
        'stubs are written once at setup; a later write would rewrite what the guest calls');
    regions.assert(0x1000, 4, 'execute');

    assert.throws(()=>regions.protect('nope', Access.READ), /No region named/);
});

test('a span runs on into a region beside it that permits it too, as on Windows, and is refused'
    + ' at its first byte not there or not for this', ()=>{
    const regions = createRegionMap();
    regions.register({
        name: 'first', base: 0x1000, size: 0x100,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'second', base: 0x1100, size: 0x100,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'third', base: 0x1200, size: 0x100,
        kind: RegionKind.IMAGE, access: Access.READ,
    });

    assert.equal(regions.assert(0x10fe, 4, 'read').name, 'first', 'answered by where it starts');
    regions.assert(0x10fe, 4, 'write');
    regions.assert(0x11fe, 4, 'read');
    assert.throws(()=>regions.assert(0x11fe, 4, 'write'), (/** @type {any} */ e)=>
        /does not permit write/.test(e.message) && e.address === 0x1200);
    assert.throws(()=>regions.assert(0x12fe, 4, 'read'), (/** @type {any} */ e)=>
        /Unmapped read at 0x1300/.test(e.message) && e.address === 0x1300);
    assert.equal(regions.extent(0x1010, 'read'), 0x1300);
    assert.equal(regions.extent(0x1010, 'write'), 0x1200);
    assert.equal(regions.assertWrite(0x10f0, 0x20), false);
});

test('typed accessors round-trip little-endian values', ()=>{
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithCode() });

    accessors.writeU32(0x2000, 0xcafebabe);
    assert.equal(accessors.readU32(0x2000), 0xcafebabe);
    assert.deepEqual([...raw.bytes.slice(0x2000, 0x2004)], [0xbe, 0xba, 0xfe, 0xca],
        'little-endian on the wire, as the guest reads it');

    accessors.writeU16(0x2010, 0xb077);
    assert.equal(accessors.readU16(0x2010), 0xb077);
    accessors.writeU8(0x2020, 0xf4);
    assert.equal(accessors.readU8(0x2020), 0xf4);

    // 0x80000000 and up must survive as unsigned.
    accessors.writeU32(0x2030, 0xffffffff);
    assert.equal(accessors.readU32(0x2030), 0xffffffff);
});

test('a region map hits its cache alternating between two regions, not one', ()=>{
    const regions = createRegionMap();
    regions.register({
        name: 'stack', base: 0x1000, size: 0x100,
        kind: RegionKind.STACK, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'teb', base: 0x2000, size: 0x100,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });

    regions.find(0x1010);
    regions.find(0x2010);
    // A one-entry cache would miss on both of these, since each lookup evicted
    // the other region; a two-entry one answers both from cache.
    regions.find(0x1020);
    regions.find(0x2020);

    assert.equal(regions.scans, 2, 'each region was walked for once, not four times');
});

test('accessors refuse what the region map refuses', ()=>{
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithCode() });

    assert.throws(()=>accessors.writeU32(0x1000, 1), /does not permit write/);
    assert.throws(()=>accessors.readU32(0x9000), /Unmapped read/);
    assert.throws(()=>accessors.readU32(0x2ffe), /Unmapped read at 0x3000/);

    // Nothing was written by the rejected calls.
    assert.deepEqual([...raw.bytes.slice(0x1000, 0x1004)], [0, 0, 0, 0]);
});

test('a dword read alternating between the stack and the TEB hits the cache both times', ()=>{
    // A host call reads its own stack and the TEB beside it in the same
    // crossing, over and over; a cache that only remembers one region misses
    // on every single dword this pattern reads.
    const bytes = new Uint8Array(0x3000);
    const view = new DataView(bytes.buffer);
    const raw = {
        readPhysical: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.slice(address, address + length),
        snapshotPhysical,
        writePhysical: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
            bytes.set(data, address),
        readU32: (/** @type {number} */ address)=>view.getUint32(address, true),
    };
    const regions = createRegionMap();
    regions.register({
        name: 'stack', base: 0x1000, size: 0x100,
        kind: RegionKind.STACK, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'teb', base: 0x2000, size: 0x100,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    const accessors = createAccessors({ raw, regions });

    accessors.readU32(0x1010);
    accessors.readU32(0x2010);
    accessors.readU32(0x1020);
    accessors.readU32(0x2020);

    assert.equal(regions.scans, 2, 'the stack and the TEB were each validated once');
});

test('a call\'s stack, TEB and data are each validated once, until a permission moves', ()=>{
    // A host call reads its arguments off the stack, its last error out of
    // the TEB and its string out of the image: three regions in turn, which a
    // two-entry cache missed on every read.
    const bytes = new Uint8Array(0x4000);
    const view = new DataView(bytes.buffer);
    const raw = {
        readPhysical: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.subarray(address, address + length),
        snapshotPhysical,
        writePhysical: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
            bytes.set(data, address),
        readU32: (/** @type {number} */ address)=>view.getUint32(address, true),
    };
    const regions = createRegionMap();
    /** @type {[string, number][]} */
    const layout = [['stack', 0x1000], ['teb', 0x2000], ['data', 0x3000]];
    for (const [name, base] of layout)
    {
        regions.register({ name, base, size: 0x100, kind: RegionKind.THUNK_DATA,
            access: Access.READ_WRITE });
    }
    let asked = 0;
    const assertSpan = regions.assert;
    regions.assert = (...args)=>{
        asked++;
        return assertSpan.apply(regions, args);
    };
    const accessors = createAccessors({ raw, regions });
    for (let turn = 0; turn < 4; turn++)
    {
        accessors.readU32(0x1010);
        accessors.readU32(0x2010);
        accessors.readU32(0x3010);
    }
    assert.equal(asked, 3, 'each of the three validated once');
    const version = regions.version;
    regions.protect('data', Access.READ);
    assert.equal(regions.version, version + 1);
    accessors.readU32(0x3010);
    assert.equal(asked, 4, 'a changed table is asked again');
});

test('a read is a snapshot, not a window onto guest memory', ()=>{
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithCode() });
    accessors.writeBytes(0x2000, new Uint8Array([1, 2, 3, 4]));

    const before = accessors.readBytes(0x2000, 4);
    accessors.writeBytes(0x2000, new Uint8Array([9, 9, 9, 9]));

    // The engine hands back a subarray of its own memory. A caller holding
    // one has a value that changes under it -- read two ranges, write one, and
    // the other has silently moved, which is how a swap turns into a copy.
    assert.deepEqual([...before], [1, 2, 3, 4]);
});

test('a read takes ownership of a host snapshot without copying it again', ()=>{
    const bytes = Uint8Array.of(1, 2, 3, 4);
    const raw = { ...fakeMemory(), snapshotPhysical: ()=>bytes };
    const accessors = createAccessors({ raw, regions: mapWithCode() });
    assert.equal(accessors.readBytes(0x2000, 4), bytes);
});

test('C strings are read up to the NUL, and a missing one is an error', ()=>{
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithCode() });

    accessors.writeBytes(0x2100, new Uint8Array([0x4b, 0x33, 0x32, 0x00, 0x99]));
    assert.equal(accessors.readCString(0x2100, 0x10), 'K32');

    accessors.writeBytes(0x2200, new Uint8Array(8).fill(0x41));
    assert.throws(()=>accessors.readCString(0x2200, 8), /No NUL within 8 bytes/);
});

test('strings and byte searches can span borrowed pieces without a joined window', ()=>{
    const machine = machineMemory();
    /** @type {import('../../../system/port.js').FoldBytes} */
    const foldPhysical = (address, length, take, seed)=>{
        for (let at = 0; at < length; at++)
        {
            seed = take(seed, at, machine.readPhysical(address + at, 1));
        }
        return seed;
    };
    const raw = { ...machine, foldPhysical, readPhysical: ()=>assert.fail('joined a string') };
    const memory = createAccessors({ raw, regions: mapWithCode() });
    machine.bytes.fill(0x61, 0x2000, 0x2100);
    machine.bytes.set([0x80, 0x81, 0, 0x62], 0x2100);
    assert.equal(memory.readCString(0x2000), 'a'.repeat(256) + '€\x81');
    const marks = new Uint8Array(256);
    marks[0x81] = 1;
    assert.deepEqual(memory.scanCString(0x2000, 300, marks), { index: 257, byte: 0x81 });
    assert.deepEqual(memory.scanCString(0x2000), { index: 258, byte: 0 });
    machine.bytes.set([0x41, 0, 0, 0xd8, 0, 1, 0, 0, 0x61, 0], 0x2201);
    assert.equal(memory.readWideString(0x2201), 'A\ud800\u0100');
    assert.equal(memory.scanWideString(0x2201, 8), 3);
    assert.throws(()=>memory.scanWideString(0x2201, 7), /wide NUL/);
});

test('a string read copies the string, not the region it sits in', ()=>{
    // A limit is how far the caller will look, not how long the string is, and
    // the two differ by orders of magnitude: a name read with a megabyte of
    // headroom must not copy a megabyte. Counting what the scan asks memory for
    // is the only way to see it from outside, since the answer is the same.
    const size = 0x100000;
    const bytes = new Uint8Array(size);
    let asked = 0;
    const raw = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>{
            asked += length;
            return bytes.subarray(address, address + length);
        },
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    };
    const regions = createRegionMap();
    regions.register({
        name: 'heap', base: 0x1000, size,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    const accessors = createAccessors({ raw, regions });

    bytes.set([0x4b, 0x33, 0x32, 0x00], 0x1000); // "K32"
    asked = 0;
    assert.equal(accessors.readCString(0x1000, size), 'K32');
    assert.ok(asked < 0x1000,
        `a four-byte string is found without copying the region: ${asked} bytes read`);

    // A string longer than one chunk is still read whole, a wide one the same
    // way, and a terminator missing within the limit is still the error it was.
    bytes.set(new Uint8Array(600).fill(0x41), 0x2000);
    assert.equal(accessors.readCString(0x2000, size).length, 600);
    bytes.set([0x41, 0x00, 0x42, 0x00, 0x00, 0x00], 0x4000); // "AB" as UTF-16LE
    assert.equal(accessors.readWideString(0x4000, size), 'AB');
    assert.equal(accessors.scanWideString(0x4000, size), 2, 'its length in units, no text');
    assert.equal(accessors.scanWideString(0x4000, 0xfffffffe), 2);
    assert.throws(()=>accessors.scanWideString(0xffffffff, 0xfffffffe),
        { code: 'GUEST_ACCESS' });
    assert.throws(()=>accessors.scanWideString(0x4000, 3), { code: 'UNTERMINATED' });
    // Half a surrogate pair is a unit like any other in a Windows string.
    bytes.set([0x41, 0x00, 0x00, 0xd8, 0x42, 0x00, 0x00, 0x00], 0x4100);
    assert.equal(accessors.readWideString(0x4100, size), 'A\ud800B');
    assert.throws(()=>accessors.readCString(0x2000, 8), /No NUL within 8 bytes/);
});

test('a scan answers from the chunks it walked, not the string behind them', ()=>{
    // The C functions whose answer is a position -- a span, a search -- ask
    // where the first byte they care about is. Counting what the scan asks
    // memory for is the only way to see from outside that the megabyte behind
    // the answer was never copied.
    const size = 0x100000;
    const bytes = new Uint8Array(size);
    let asked = 0;
    const raw = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>{
            asked += length;
            return bytes.subarray(address, address + length);
        },
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    };
    const regions = createRegionMap();
    regions.register({
        name: 'heap', base: 0x1000, size: size - 0x1000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    const accessors = createAccessors({ raw, regions });

    // A megabyte of 'a' whose first interesting byte is the fourth.
    bytes.fill(0x61, 0x1000);
    bytes.set([0x20, 0x20, 0x20, 0x78], 0x1000); // "   x"
    const wanted = new Uint8Array(256);
    wanted[0x78] = 1;

    asked = 0;
    const found = accessors.scanCString(0x1000, size, wanted);
    assert.deepEqual(found, { index: 3, byte: 0x78 });
    assert.ok(asked < 0x1000,
        `the answer at byte 3 is found without reading the megabyte: ${asked} bytes`);

    // Without a table only the terminator stops the walk, and the index it
    // stops at is the string's length; a terminator missing within the limit
    // is the error a read of the same string would have been.
    bytes[0x1000 + 600] = 0;
    assert.equal(accessors.scanCString(0x1000, size).index, 600);
    bytes[0x1000 + 600] = 0x61;
    assert.throws(()=>accessors.scanCString(0x1000, 8), /No NUL within 8 bytes/);

    // A string whose terminator is the region's last byte is found: the walk
    // is clamped to the region, so the chunk holding the end never reads past
    // it, exactly as the string read's walk is.
    const end = 0x1000 + (size - 0x1000) - 1;
    bytes[end] = 0;
    assert.equal(accessors.scanCString(end - 3, size).index, 3);
});

test('a dword read remembers its region and forgets it when the map changes', ()=>{
    // Nearly every dword a host call reads falls in the region the last one
    // did, so the region is remembered -- but a region added or re-protected
    // after that read has to be seen, and the remembered span never lets a
    // read run past its end.
    const raw = fakeMemory();
    const view = new DataView(raw.bytes.buffer);
    /** @type {any} */ (raw).readU32 =
        (/** @type {number} */ address)=>view.getUint32(address, true);
    const regions = mapWithCode();
    const accessors = createAccessors({ raw, regions });
    view.setUint32(0x2000, 1, true);
    view.setUint32(0x2ffc, 2, true);
    assert.equal(accessors.readU32(0x2000), 1);
    assert.equal(accessors.readU32(0x2ffc), 2, 'the last dword of the remembered region');
    assert.throws(()=>accessors.readU32(0x2ffe), /Unmapped read at 0x3000/,
        'straddling its end is refused');
    assert.throws(()=>accessors.readU32(0x3000), /Unmapped/);

    regions.register({
        name: 'more', base: 0x3000, size: 0x1000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    view.setUint32(0x3000, 7, true);
    assert.equal(accessors.readU32(0x3000), 7, 'a region added after the last read is found');
    assert.equal(accessors.readU32(0x2000), 1, 'and the earlier one still is');
    regions.protect('data', Access.NONE);
    assert.throws(()=>accessors.readU32(0x2000), /does not permit/,
        'a region re-protected after being remembered is asked again');
});

test('a read of bytes remembers its region the way a dword read does', ()=>{
    const raw = fakeMemory();
    const regions = mapWithCode();
    const accessors = createAccessors({ raw, regions });
    raw.bytes.set([1, 2, 3, 4], 0x2000);
    assert.deepEqual([...accessors.readBytes(0x2000, 4)], [1, 2, 3, 4]);
    assert.deepEqual([...accessors.readBytes(0x2ffc, 4)], [0, 0, 0, 0], 'to the end of the region');
    assert.throws(()=>accessors.readBytes(0x2ffe, 4), /Unmapped read at 0x3000/, 'not past it');
    assert.throws(()=>accessors.readBytes(0x3000, 4), /Unmapped/);
    regions.register({
        name: 'more', base: 0x3000, size: 0x1000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    raw.bytes.set([5, 6], 0x3000);
    assert.deepEqual([...accessors.readBytes(0x3000, 2)], [5, 6], 'a region added later is found');
    regions.protect('data', Access.NONE);
    assert.throws(()=>accessors.readBytes(0x2000, 4), /does not permit/,
        'a region re-protected after being remembered is asked again');
});

test('a fill covers exactly its range, unaligned and across a page boundary', ()=>{
    const raw = machineMemory();
    const accessors = createAccessors({ raw, regions: mapWithPages() });

    // From partway through one page to partway through the third, so neither
    // end is where a page-at-a-time implementation would have put it.
    const from = 0x4ffd;
    const length = 0x1006;
    accessors.fillBytes(from, 0xa5, length);

    assert.equal(raw.bytes[from - 1], 0, 'the byte before the range is not part of it');
    assert.equal(raw.bytes[from + length], 0, 'nor the byte after');
    assert.ok(raw.bytes.subarray(from, from + length).every(byte=>byte === 0xa5),
        'and everything between is filled');

    accessors.fillBytes(from, 0, 0);
    accessors.fillBytes(from, 0, -1);
    assert.equal(raw.bytes[from], 0xa5, 'an empty range writes nothing');
});

test('a fill the memory does itself makes nothing for one through the stores', async()=>{
    const FILLS = 10_000;
    const accessors = createAccessors({ raw: machineMemory(), regions: mapWithPages() });
    const made = await bytesMadeIn('memory/internal/accessors.js', ()=>{
        for (let i = 0; i < FILLS; i++)
        {
            accessors.fillBytes(0x4000, i & 0xff, 16);
        }
    }, { windows: 4 }) / FILLS;
    assert.ok(made < 8, `${made} bytes a fill`);
});

test('a range of no bytes touches no memory: where nothing is mapped, or not for this', ()=>{
    const raw = machineMemory();
    const regions = mapWithPages();
    const accessors = createAccessors({ raw, regions });
    assert.equal(regions.find(0), undefined);
    for (const address of [0, 0x7fff0000])
    {
        for (const mode of /** @type {const} */ (['read', 'write', 'execute']))
        {
            regions.assert(address, 0, mode);
            assert.throws(()=>regions.assert(address, 1, mode));
        }
        assert.equal(accessors.contiguous(address, 0)?.length ?? 0, 0);
        assert.throws(()=>accessors.contiguous(address, 1));
        assert.equal(accessors.readBytes(address, 0).length, 0);
        accessors.writeBytes(address, new Uint8Array(0));
        accessors.copyBytes(address, address, 0);
    }
});

test('a fill is charged once, for the bytes the equivalent write would be', ()=>{
    const raw = machineMemory();
    /** @type {number[]} */
    const charges = [];
    const accessors = createAccessors({
        raw, regions: mapWithPages(), charge: length=>charges.push(length),
    });

    accessors.fillBytes(0x4001, 0xff, 0x1234);
    accessors.writeBytes(0x4001, new Uint8Array(0x1234).fill(0xff));

    assert.deepEqual(charges, [0x1234, 0x1234],
        'one charge for the range, the same size the write costs -- not one per byte or page');
});

test('a fill over executable memory goes the way a write there does', ()=>{
    const raw = machineMemory();
    const regions = mapWithPages();
    const accessors = createAccessors({ raw, regions });

    // Whatever the translator has made of a page the guest may execute has to be
    // discarded, and the write path is what discards it. A fill that went
    // straight into memory there would leave the old translation running.
    accessors.writeBytes(0x8000, new Uint8Array(16).fill(0x90));
    accessors.fillBytes(0x8010, 0x90, 16);
    assert.deepEqual(raw.took, ['writePhysical', 'writePhysical']);

    raw.took.length = 0;
    accessors.writeBytes(0x4000, new Uint8Array(16));
    accessors.fillBytes(0x4010, 0, 16);
    assert.deepEqual(raw.took, ['writeData', 'fillData'],
        'data has nothing to tell the compiler, so it is filled in place');
});

test('a fill over executable memory is made in place and told, where the memory can', ()=>{
    const base = machineMemory();
    const raw = { ...base,
        /** @param {number} address @param {number} length */
        wrote: (address, length)=>void base.took.push(`wrote ${address.toString(16)}+${length}`) };
    const accessors = createAccessors({ raw, regions: mapWithPages() });

    // No buffer of the range is made and written: the translator is told of
    // the bytes already there, as a worker's write in place is (`adopt`).
    accessors.fillBytes(0x8010, 0xcc, 16);
    assert.deepEqual(raw.took, ['fillData', 'wrote 8010+16']);
    assert.ok(raw.bytes.subarray(0x8010, 0x8020).every(byte=>byte === 0xcc));
});

test('bytes a worker wrote in place reach a write watch: through the write path over code, '
    + 'as a mark elsewhere', ()=>{
    const raw = { ...machineMemory(), marked: /** @type {number[][]} */ ([]),
        /** @param {number} address @param {number} length */
        markWritten(address, length){
            raw.marked.push([address, length]);
        } };
    const accessors = createAccessors({ raw, regions: mapWithPages() });
    accessors.adopt(0x8000, 16);
    assert.deepEqual(raw.took, ['writePhysical']);
    assert.deepEqual(raw.marked, []);
    accessors.adopt(0x4ff8, 16);
    assert.deepEqual(raw.took, ['writePhysical'], 'data is not written again');
    assert.deepEqual(raw.marked, [[0x4ff8, 16]], 'but marked, across its pages');
});

test('a fill still fills where the memory offers no fill of its own', ()=>{
    // A build whose memory is a plain buffer: the primitive is on the memory
    // layer's interface either way, and falls back to the write path.
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithPages() });

    accessors.fillBytes(0x4008, 0x7e, 8);
    assert.deepEqual([...raw.bytes.subarray(0x4006, 0x4012)],
        [0, 0, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0x7e, 0, 0]);
});

test('readU32sInto validates the whole span once and reads without an intermediate view', ()=>{
    const bytes = new Uint8Array(0x3000);
    const view = new DataView(bytes.buffer);
    const raw = {
        readPhysical: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.slice(address, address + length),
        snapshotPhysical,
        writePhysical: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
            bytes.set(data, address),
        readU32: (/** @type {number} */ address)=>view.getUint32(address, true),
    };
    const regions = mapWithCode();
    const accessors = createAccessors({ raw, regions });
    view.setUint32(0x2000, 10, true);
    view.setUint32(0x2004, 20, true);
    view.setUint32(0x2008, 30, true);

    /** @type {number[]} */
    const into = new Array(3);
    accessors.readU32sInto(0x2000, 3, into);

    assert.deepEqual(into, [10, 20, 30]);
    assert.equal(regions.scans, 1, 'one span check for the whole read, not one per word');
});

test('readU32sInto hands a checked span to the machine in one call when it takes one', ()=>{
    const bytes = new Uint8Array(0x3000);
    const view = new DataView(bytes.buffer);
    /** @type {string[]} */
    const calls = [];
    const raw = {
        readPhysical: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.slice(address, address + length),
        snapshotPhysical,
        writePhysical: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
            bytes.set(data, address),
        readU32: (/** @type {number} */ address)=>{
            calls.push(`readU32 ${address.toString(16)}`);
            return view.getUint32(address, true);
        },
        readU32sInto: (/** @type {number} */ address, /** @type {number} */ count,
            /** @type {number[]} */ into, /** @type {number} */ at)=>
        {
            calls.push(`readU32sInto ${address.toString(16)} ${count} ${at}`);
            for (let word = 0; word < count; word++)
            {
                into[at + word] = view.getInt32(address + word * 4, true);
            }
        },
    };
    const regions = mapWithCode();
    const accessors = createAccessors({ raw, regions });
    view.setUint32(0x2000, 10, true);
    view.setUint32(0x2004, 0xfffffffe, true);

    /** @type {number[]} */
    const into = [0x401000, 0, 0];
    accessors.readU32sInto(0x2000, 2, into, 1);

    assert.deepEqual(into, [0x401000, 10, -2], 'signed, as the per-word path answers');
    assert.deepEqual(calls, ['readU32sInto 2000 2 1'], 'one call for the span, none per word');
    assert.throws(()=>accessors.readU32sInto(0x9000, 2, into), 'an unmapped span still fails');
    assert.equal(calls.length, 1, 'and nothing of it reaches the machine');
});

test('readU32sInto writes into the array at the given offset, for a call\'s ecx already there',
    ()=>{
        const raw = fakeMemory();
        const accessors = createAccessors({ raw, regions: mapWithCode() });
        accessors.writeU32(0x2000, 10);
        accessors.writeU32(0x2004, 20);

        /** @type {number[]} */
        const into = [0x401000, 0, 0];
        accessors.readU32sInto(0x2000, 2, into, 1);

        assert.deepEqual(into, [0x401000, 10, 20]);
    });

test('readU32sInto falls back to per-word reads across a region boundary, answering the same '
    + 'words the whole-span path would', ()=>{
    const raw = fakeMemory();
    const regions = createRegionMap();
    regions.register({
        name: 'first', base: 0x1000, size: 8,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'second', base: 0x1008, size: 8,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    const accessors = createAccessors({ raw, regions });
    accessors.writeU32(0x1004, 11); // the last word of "first"
    accessors.writeU32(0x1008, 22); // the first word of "second"

    /** @type {number[]} */
    const into = new Array(2);
    accessors.readU32sInto(0x1004, 2, into); // spans the boundary between the two regions

    assert.deepEqual(into, [11, 22],
        'the same words a per-word read gets, even though the span crosses a region');
});

test('readU32sInto refuses an unmapped word with the same error readU32 gives', ()=>{
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithCode() });

    assert.throws(()=>accessors.readU32sInto(0x9000, 1, [0]), /Unmapped read/);
    assert.throws(()=>accessors.readU32(0x9000), /Unmapped read/);
});

test('readF32sInto decodes floats through raw.readF32 with one span check', ()=>{
    const bytes = new Uint8Array(0x3000);
    const view = new DataView(bytes.buffer);
    const raw = {
        readPhysical: (/** @type {number} */ address, /** @type {number} */ length)=>
            bytes.slice(address, address + length),
        snapshotPhysical,
        writePhysical: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
            bytes.set(data, address),
        readF32: (/** @type {number} */ address)=>view.getFloat32(address, true),
    };
    const regions = mapWithCode();
    const accessors = createAccessors({ raw, regions });
    view.setFloat32(0x2000, 1.5, true);
    view.setFloat32(0x2004, -2.25, true);

    /** @type {number[]} */
    const into = new Array(2);
    accessors.readF32sInto(0x2000, 2, into);

    assert.deepEqual(into, [1.5, -2.25]);
    assert.equal(regions.scans, 1, 'one span check for the whole read, not one per word');
});

test('readF32sInto falls back without raw.readF32, decoding the same bits readU32 would', ()=>{
    const raw = fakeMemory();
    const accessors = createAccessors({ raw, regions: mapWithCode() });
    accessors.writeU32(0x2000, 0x3fc00000); // the bits of 1.5 as an IEEE float

    /** @type {number[]} */
    const into = [0];
    accessors.readF32sInto(0x2000, 1, into);

    assert.equal(into[0], 1.5);
});

test('a fill is refused where the region map refuses a write', ()=>{
    const raw = machineMemory();
    const accessors = createAccessors({ raw, regions: mapWithPages() });

    assert.throws(()=>accessors.fillBytes(0x3000, 1, 4), /Unmapped write/);
    assert.throws(()=>accessors.fillBytes(0x8ff8, 1, 16), /Unmapped write at 0x9000/);
    assert.deepEqual(raw.took, [], 'and nothing was written by either');
});

test('a program\'s bytes read as the ANSI page on every host, 0x80 to 0x9F as Windows-1252', ()=>{
    // Node 22 decodes the 'latin1' label as ISO-8859-1 where Chrome follows the
    // encoding standard's windows-1252; the reader agrees with Chrome on both.
    assert.equal(decodeAnsiBytes(Uint8Array.of(0x80, 0x99, 0x97, 0x41, 0xe9)),
        '\u20ac\u2122\u2014A\u00e9');
    assert.equal(decodeAnsiBytes(Uint8Array.of(0x81, 0x8d, 0x8f, 0x90, 0x9d)),
        '\u0081\u008d\u008f\u0090\u009d',
        'the five positions the page leaves undefined read as their own code points');
    assert.equal(decodeAnsiBytes(new Uint8Array(0)), '');
});

test('with a reader the dword reads are its own: over a boundary word by word, refused where the '
    + 'map refuses', ()=>{
    const bytes = new Uint8Array(0x2000);
    const view = new DataView(bytes.buffer);
    /** @type {string[]} */
    const machine = [];
    const raw = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address, address + length),
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
        /** @param {number} address */
        readU32: address=>{
            machine.push(`readU32 ${address.toString(16)}`);
            return view.getUint32(address, true);
        },
        ramView: ()=>bytes,
    };
    const regions = createRegionMap();
    regions.register({
        name: 'first', base: 0x1000, size: 8,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    regions.register({
        name: 'second', base: 0x1008, size: 8,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
    });
    const accessors = createAccessors({ raw, regions, reader: new DwordReader(regions, raw) });
    accessors.writeU32(0x1004, 11);
    accessors.writeU32(0x1008, 22);

    /** @type {number[]} */
    const into = new Array(2);
    accessors.readU32sInto(0x1004, 2, into);
    assert.deepEqual(into, [11, 22], 'a span over two regions, word by word');
    assert.equal(accessors.readU32(0x1008), 22);
    assert.deepEqual(machine, [], 'every word out of the RAM the machine lends');
    assert.throws(()=>accessors.readU32sInto(0x9000, 1, [0]), /Unmapped read/);
    assert.throws(()=>accessors.readU32(0x9000), /Unmapped read/);
});

test('an address above 2 GiB handed over signed names the same guest bytes', ()=>{
    // A large-address-aware program's heap lies above 0x80000000. Arguments
    // cross the bridge signed, and a page rounded with `&` comes out signed:
    // (0x8067b001 + 0xfff) & ~0xfff is -0x7f984000, the page 0x8067c000.
    const HIGH = 0x8067c000;
    const bytes = new Uint8Array(0x2000);
    const raw = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address - HIGH, address - HIGH + length),
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address - HIGH),
    };
    const regions = createRegionMap();
    regions.register({ name: 'heap', base: HIGH, size: 0x2000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE });
    const accessors = createAccessors({ raw, regions });
    const signed = HIGH | 0;
    assert.equal(signed < 0, true);

    accessors.writeU32(signed, 0xcafebabe);
    assert.equal(accessors.readU32(HIGH), 0xcafebabe, 'written at the unsigned address');
    assert.equal(accessors.readU32(signed), 0xcafebabe);
    accessors.writeBytes(signed + 4, Uint8Array.of(0x41, 0, 0x42, 0, 0, 0));
    assert.equal(accessors.readWideString(signed + 4), 'AB');
    assert.equal(accessors.readCString(signed + 4), 'A');
    accessors.fillBytes(signed, 0, 4);
    assert.deepEqual([...accessors.readBytes(signed, 4)], [0, 0, 0, 0]);
    const words = [0];
    accessors.readU32sInto(signed + 4, 1, words);
    assert.equal(words[0], 0x420041);
});

test('a dword the host stores into data goes as one word, no bytes made; into code, as bytes'
    + ' the translator is told of', ()=>{
    const raw = fakeMemory();
    /** @type {[number, number][]} */
    const words = [];
    /** @type {number[]} */
    const written = [];
    const regions = mapWithCode();
    regions.register({
        name: 'patched', base: 0x4000, size: 0x1000,
        kind: RegionKind.IMAGE, access: Access.READ_WRITE_EXECUTE,
    });
    const accessors = createAccessors({
        raw: {
            ...raw,
            writePhysical: (address, data)=>{
                written.push(address);
                raw.bytes.set(data, address);
            },
            writeU32Data: (address, value)=>{
                words.push([address, value >>> 0]);
                new DataView(raw.bytes.buffer).setUint32(address, value, true);
            },
        },
        regions,
    });
    accessors.writeU32(0x2010, 0xcafebabe);
    assert.deepEqual(words, [[0x2010, 0xcafebabe]], 'data: one word');
    assert.deepEqual(written, [], 'and no bytes');
    assert.equal(accessors.readU32(0x2010), 0xcafebabe);
    accessors.writeU32(0x4010, 7);
    assert.deepEqual(written, [0x4010], 'code the guest may run: through the write that tells');
    assert.equal(words.length, 1);
    assert.throws(()=>accessors.writeU32(0x1010, 1), /write/i, 'a read-only region still refuses');
    assert.equal(words.length, 1);
});

test('a store checks each region once, including a partial word crossing into code', ()=>{
    const regions = mapWithPages();
    const find = regions.find.bind(regions);
    let looks = 0;
    regions.find = at=>{
        looks++;
        return find(at);
    };
    const raw = machineMemory();
    /** @type {number[][]} */
    const words = [];
    let claims = 0;
    let charged = 0;
    const accessors = createAccessors({
        regions,
        raw: { ...raw, writeU32Data: (at, value)=>words.push([at, value]) },
        holds: { writing: ()=>{ claims++; } },
        charge: bytes=>{ charged += bytes; },
    });
    accessors.writeU32(0x7000, 7);
    assert.equal(looks, 1);
    accessors.writeU32(0x7ffe, 0x12345678);
    assert.equal(looks, 3);
    assert.deepEqual(raw.took, ['writePhysical']);
    assert.equal(claims, 2);
    assert.equal(charged, 8);
    assert.deepEqual(words, [[0x7000, 7]]);
    assert.deepEqual([...raw.bytes.subarray(0x7ffe, 0x8002)], [0x78, 0x56, 0x34, 0x12]);
    regions.protect('generated', Access.READ_EXECUTE);
    assert.throws(()=>accessors.writeU32(0x7ffe, 1), /does not permit write/);
    assert.equal(claims, 2);
    assert.equal(charged, 8);

    const changed = createAccessors({ regions, raw,
        holds: { writing: ()=>regions.protect('heap', Access.READ_WRITE_EXECUTE) } });
    changed.writeU32(0x7000, 9);
    assert.deepEqual(raw.took, ['writePhysical', 'writePhysical'],
        'claiming a page can change what must reach the translator');
});

test('a string is decoded where it lies in shared memory, ANSI and UTF-16, with no copy of'
    + ' its bytes', ()=>{
    const shared = new Uint8Array(new SharedArrayBuffer(0x10000));
    let copies = 0;
    const raw = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>{
            const view = shared.subarray(address, address + length);
            // A copy of what was read is what this test is to catch.
            view.slice = (/** @type {any[]} */ ...args)=>{
                copies++;
                return Uint8Array.prototype.slice.apply(view, /** @type {any} */ (args));
            };
            return view;
        },
        snapshotPhysical,
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>shared.set(data, address),
    };
    const accessors = createAccessors({ raw, regions: mapWithCode() });
    // "Café €1" in windows-1252: 0xe9 is Latin-1, 0x80 the euro sign.
    shared.set([0x43, 0x61, 0x66, 0xe9, 0x20, 0x80, 0x31, 0], 0x2000);
    assert.equal(accessors.readCString(0x2000), 'Café €1');
    // A wide string at an odd address and at an even one, a lone surrogate kept.
    const units = [0x0048, 0xd800, 0x0069, 0];
    for (const at of [0x2101, 0x2200])
    {
        units.forEach((unit, i)=>{
            shared[at + i * 2] = unit & 0xff;
            shared[at + i * 2 + 1] = unit >>> 8;
        });
        assert.equal(accessors.readWideString(at), 'H\ud800i', `at 0x${at.toString(16)}`);
    }
    assert.equal(copies, 0, 'nothing copied out to be decoded');
});

test('a copy inside guest memory moves as memmove, both ways, across frames, by the write path',
    ()=>{
        const raw = machineMemory(0x40000);
        const regions = createRegionMap();
        regions.register({
            name: 'data', base: 0x8000, size: 0x30000,
            kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
        });
        const accessors = createAccessors({ raw, regions });
        /**
         * What memmove leaves, from a plain copy of the bytes.
         * @param {number} to @param {number} from @param {number} length
         */
        const expected = (to, from, length)=>{
            const after = raw.bytes.slice();
            after.copyWithin(to, from, from + length);
            return after;
        };
        for (const [to, from, length] of [
            [0x1fff0, 0xff00, 0x10200],
            [0xfff8, 0x10000, 0x10100],
            [0x9000, 0x20000, 0x800],
        ])
        {
            for (let at = 0x8000; at < 0x38000; at++)
            {
                raw.bytes[at] = (at * 7 + (at >>> 8)) & 0xff;
            }
            const want = expected(to, from, length);
            raw.took.length = 0;
            accessors.copyBytes(to, from, length);
            assert.ok(raw.bytes.every((byte, at)=>byte === want[at]),
                `a copy of 0x${length.toString(16)} from 0x${from.toString(16)}`
                + ` to 0x${to.toString(16)}`);
            assert.ok(raw.took.length > 0, 'written through the write path');
        }
    });

test('a backward guest move protects unread bytes when the target spans MMU frames', ()=>{
    const raw = machineMemory(0x40000);
    const regions = createRegionMap();
    regions.register({ name: 'data', base: 0x8000, size: 0x30000,
        kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE });
    // The CPU writes the physical pieces of each request in increasing address order.
    raw.writeData = (address, data)=>{
        for (let done = 0; done < data.length;)
        {
            const n = Math.min(data.length - done, 0x10000 - (address + done) % 0x10000);
            raw.bytes.set(data.subarray(done, done + n), address + done);
            done += n;
        }
    };
    const memory = createAccessors({ raw, regions });
    for (const [to, from, length] of [[0x1fff8, 0x1fff0, 16], [0xfffe, 0xfff9, 0x20004],
        [0x10001, 0x10000, 0x10000], [0xfff9, 0xfffe, 0x20004]])
    {
        for (const checked of [false, true])
        {
            for (let i = 0; i < raw.bytes.length; i++)
            {
                raw.bytes[i] = i % 251;
            }
            const expected = raw.bytes.slice().copyWithin(to, from, from + length);
            memory.copyBytes(to, from, length, checked);
            assert.equal(raw.bytes.findIndex((byte, i)=>byte !== expected[i]), -1);
        }
    }
});

test('a copy as long as the guest says faults where its memory ends, nothing made for the rest',
    ()=>{
        // A handler handed a garbage count copied 2^60 bytes: a list of its pieces made
        // first ran the host out of memory where Windows faults at the first one not there.
        const raw = machineMemory(0x40000);
        const regions = createRegionMap();
        regions.register({
            name: 'data', base: 0x8000, size: 0x30000,
            kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
        });
        const accessors = createAccessors({ raw, regions });
        // Forward, and from the far end where the destination overlaps the source.
        for (const [to, from] of [[0x10000, 0x30000], [0x30010, 0x30000]])
        {
            assert.throws(()=>accessors.copyBytes(to, from, 2 ** 60),
                (/** @type {any} */ e)=>e?.code === 'GUEST_ACCESS');
        }
    });

test('a copy onto itself is an access: written by the write path, a fault where it cannot be',
    ()=>{
        // Windows' memmove copies a range onto itself (rep movs from the start), so it
        // faults where the range is not there or not writable.
        const raw = machineMemory(0x40000);
        const regions = createRegionMap();
        regions.register({
            name: 'data', base: 0x8000, size: 0x10000,
            kind: RegionKind.THUNK_DATA, access: Access.READ_WRITE,
        });
        regions.register({
            name: 'rdata', base: 0x18000, size: 0x1000,
            kind: RegionKind.THUNK_DATA, access: Access.READ,
        });
        const accessors = createAccessors({ raw, regions });
        raw.took.length = 0;
        accessors.copyBytes(0x9000, 0x9000, 16);
        assert.ok(raw.took.length > 0, 'written through the write path');
        for (const at of [0x30000, 0x18000])
        {
            assert.throws(()=>accessors.copyBytes(at, at, 16),
                (/** @type {any} */ e)=>e?.code === 'GUEST_ACCESS', `0x${at.toString(16)}`);
        }
    });

test('a fill of code goes a chunk at a time, never a buffer the size of the range', ()=>{
    // An image zeroed before it is laid out is executable and tens of megabytes:
    // a buffer of the range made for it was that much made and thrown away.
    const raw = machineMemory(0x300000);
    /** @type {number[]} */
    const lengths = [];
    const write = raw.writePhysical;
    raw.writePhysical = (address, data)=>{
        lengths.push(data.length);
        write(address, data);
    };
    const regions = createRegionMap();
    regions.register({
        name: 'image', base: 0x100000, size: 0x100000,
        kind: RegionKind.IMAGE, access: Access.READ_WRITE_EXECUTE,
    });
    raw.bytes.fill(7, 0x100000, 0x200000);
    createAccessors({ raw, regions }).fillBytes(0x100000, 0, 0x100000);
    assert.ok(raw.bytes.subarray(0x100000, 0x200000).every(byte=>byte === 0), 'zeroed');
    assert.ok(lengths.length > 0 && lengths.every(length=>length <= 0x10000),
        `through the path that tells the translator, in chunks: ${lengths.join(', ')}`);
});

test('integer writes reuse one view per width on data and executable pages', ()=>{
    const raw = fakeMemory();
    const views = new Set();
    const memory = createAccessors({ regions: mapWithPages(), raw: { ...raw,
        writePhysical(at, bytes){
            views.add(bytes);
            raw.writePhysical(at, bytes);
        },
    } });
    for (const at of [0x4000, 0x8000])
    {
        memory.writeU8(at, 0x101);
        memory.writeU16(at + 1, 0x10302);
        memory.writeU32(at + 3, 0x87060504);
        assert.deepEqual([...raw.bytes.subarray(at, at + 7)], [1, 2, 3, 4, 5, 6, 135]);
    }
    assert.equal(views.size, 3);
});

test('a string is found the same in pieces lent as views and in pieces told by their place', ()=>{
    let state = 11;
    const next = (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1103515245) + 12345) & 0x7fffffff;
        return (state >>> 8) % below;
    };
    const machine = machineMemory(0x3000);
    const regions = createRegionMap();
    regions.register({ name: 'data', base: 0x2000, size: 0x1000, kind: RegionKind.THUNK_DATA,
        access: Access.READ_WRITE });
    /** Where the frames end, a few bytes long each. @type {number[]} */
    let cuts = [];
    /** @param {boolean} placed @returns {any} */
    const folded = placed=>(/** @type {number} */ address, /** @type {number} */ length,
        /** @type {Function} */ take, /** @type {any} */ seed)=>
    {
        const ends = cuts.filter(cut=>cut > address && cut < address + length);
        let from = address;
        for (const end of [...ends, address + length])
        {
            seed = placed ? take(seed, from - address, machine.bytes, from, end - from)
                : take(seed, from - address, machine.bytes.slice(from, end));
            from = end;
        }
        return seed;
    };
    const views = createAccessors({ regions, raw: { ...machine, foldPhysical: folded(false) } });
    const places = createAccessors({ regions, raw: { ...machine, foldPhysical: folded(false),
        foldRuns: folded(true) } });
    const marks = new Uint8Array(256);
    marks[3] = 1;
    let found = 0;
    for (let round = 0; round < 3000; round++)
    {
        const at = 0x2000 + next(0x200);
        for (let i = 0; i < 0x800; i++)
        {
            machine.bytes[0x2000 + i] = next(round % 3 === 0 ? 300 : 4) & 255;
        }
        cuts = Array.from({ length: 40 }, ()=>0x2000 + next(0x800)).sort((a, b)=>a - b);
        const limit = 1 + next(0x500);
        const said = (/** @type {typeof views} */ memory)=>[()=>memory.readCString(at, limit),
            ()=>memory.scanCString(at, limit), ()=>memory.scanCString(at, limit, marks),
            ()=>memory.scanWideString(at, limit), ()=>memory.readU16(at), ()=>memory.readU32(at)]
            .map(read=>{
                try
                {
                    return read();
                }
                catch (e){
                    return /** @type {Error} */ (e).message;
                }
            });
        const answers = said(places);
        assert.deepEqual(answers, said(views), `round ${round}`);
        found += typeof answers[3] === 'number' ? 1 : 0;
    }
    assert.ok(found > 500 && found < 2900, `${found} wide strings ended`);
});

test('regions come in the order of their addresses, whatever order they were mapped in', ()=>{
    const regions = createRegionMap();
    /** @type {Map<string, number>} */
    const model = new Map();
    let seed = 0x5eed;
    const next = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1103515245) + 12345 >>> 0;
        return (seed >>> 8) % below;
    };
    for (let step = 0; step < 2000; step++)
    {
        const base = next(64) * 0x10000;
        const name = `at ${base}`;
        if (model.delete(name))
        {
            regions.unregister(name);
        }
        else
        {
            regions.register({ name, base, size: 0x10000, kind: RegionKind.ARENA,
                access: Access.READ_WRITE });
            model.set(name, base);
        }
        const wanted = [...model.values()].sort((a, b)=>a - b);
        assert.deepEqual(regions.list().map(region=>region.base), wanted);
        assert.deepEqual(regions.inOrder().map(region=>region.base), wanted);
        const asked = next(64) * 0x10000;
        assert.equal(regions.nextRegionAfter(asked)?.base, wanted.find(at=>at > asked));
    }
});
