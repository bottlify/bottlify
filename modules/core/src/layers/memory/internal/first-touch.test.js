/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The first touch of a range whose bytes are elsewhere yet (`first-touch.js`): each way the host
 * has to guest memory meets it, before a byte is read or written, once; what lies beside it does
 * not; and with no touch what it held stays.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { memoryModule } from '../module.js';
import { Access, RegionKind, createRegionMap } from './regions.js';
import { cpuForMemory } from '../cpu.fixture.js';
import { testLog } from '../../log/testing.fixture.js';

const [BASE, SIZE, FROM, LENGTH] = [0x10000, 0x10000, 0x14000, 0x3000];
const [HELD, BROUGHT] = [7, 0x41];

/** @param {any} log */
async function machine(log){
    const ram = new Uint8Array(new SharedArrayBuffer(BASE + SIZE)).fill(HELD);
    const view = new DataView(ram.buffer);
    /** @type {Set<number>} */
    const shut = new Set();
    /** @type {(address: number) => void} */
    let faulted = ()=>{};
    const memory = await memoryModule.create({}, /** @type {any} */ ({
        provide: ()=>{}, requireApi: (/** @type {string} */ name)=>(name === 'log' ? log
            : cpuForMemory({
                ramInRun: ()=>true, ramView: ()=>ram, placed: (/** @type {number} */ at)=>at,
                readPhysical: (/** @type {number} */ at, /** @type {number} */ n)=>
                    ram.subarray(at, at + n),
                snapshotPhysical: (/** @type {number} */ at, /** @type {number} */ n)=>
                    ram.slice(at, at + n),
                writePhysical: (/** @type {number} */ at, /** @type {Uint8Array} */ bytes)=>
                    ram.set(bytes, at),
                fillPhysical: (/** @type {number} */ at, /** @type {number} */ value,
                    /** @type {number} */ n)=>ram.fill(value, at, at + n),
                copyPhysical: (/** @type {number} */ to, /** @type {number} */ from,
                    /** @type {number} */ n)=>ram.copyWithin(to, from, from + n),
                loadU32: (/** @type {number} */ at)=>view.getUint32(at, true),
                compareExchangeU32: (/** @type {number} */ at)=>view.getUint32(at, true),
                onHeldPage: (/** @type {(address: number) => void} */ told)=>{ faulted = told; },
                /** @param {number} at @param {number} n @param {boolean} hold */
                holdPages(at, n, hold){
                    for (let page = at / 4096; page < (at + n) / 4096; page++)
                    {
                        hold ? shut.add(page) : shut.delete(page);
                    }
                    return true;
                } })) }));
    memory.register({ name: 'heap', base: BASE, size: SIZE, access: 'rw', kind: 'stack' });
    let came = 0;
    const wait = ()=>memory.untilTouched(FROM, LENGTH, ()=>{
        came++;
        assert.equal(shut.size, 0, 'its pages are open as it is brought');
        // As the graphics worker puts them there.
        memory.writeBytes(FROM, new Uint8Array(LENGTH).fill(BROUGHT));
    });
    return { memory, guest: memory.port(4), ram, shut, wait, came: ()=>came,
        touch: (/** @type {number} */ at)=>faulted(at) };
}

const AT = FROM + 0x1008;
const [LOW, FOUR] = [BASE + 0x100, new Uint8Array([1, 2, 3, 4])];
const into = ()=>new Uint8Array(8);
const fold = (/** @type {number} */ sum, /** @type {number} */ _, /** @type {Uint8Array} */ part)=>
    sum + part[0];
/** Each of the port's, at the range; null for one that touches nothing. */
const WAYS = /** @type {Record<string, ((guest: any) => any) | null>} */ ({
    pointerSize: null, contiguous: g=>g.contiguous(AT, 8),
    placedWords: g=>g.placedWords(AT, 2, { words: new Int32Array(0), at: 0 }),
    u8: g=>g.u8(AT), i8: g=>g.i8(AT), u16: g=>g.u16(AT), i16: g=>g.i16(AT), u32: g=>g.u32(AT),
    i32: g=>g.i32(AT), u64: g=>g.u64(AT), i64: g=>g.i64(AT), f32: g=>g.f32(AT),
    f64: g=>g.f64(AT), ptr: g=>g.ptr(AT), iptr: g=>g.iptr(AT), load32: g=>g.load32(AT),
    i32s: g=>g.i32s(AT, 2, []), f32s: g=>g.f32s(AT, 2, []), snapshot: g=>g.snapshot(AT, 8),
    view: g=>g.view(AT, 8), readInto: g=>g.readInto(AT, 8, into(), 0),
    foldBytes: g=>g.foldBytes(AT, 8, fold, 0), foldRuns: g=>g.foldRuns(AT, 8, fold, 0),
    assertRange: g=>g.assertRange(AT, 8, 'read'), set8: g=>g.set8(AT, 1),
    set16: g=>g.set16(AT, 1), set32: g=>g.set32(AT, 1), set64: g=>g.set64(AT, 1n),
    setF32: g=>g.setF32(AT, 1), setF64: g=>g.setF64(AT, 1), setPtr: g=>g.setPtr(AT, 1),
    setIptr: g=>g.setIptr(AT, -1), set32s: g=>g.set32s(AT, [1, 2]),
    setWords: g=>g.setWords(AT, 2, 1, 2, 0, 0),
    setBytes: g=>g.setBytes(AT, FOUR), fill: g=>g.fill(AT, 1, 8), copy: g=>g.copy(LOW, AT, 8),
    writeInto: g=>g.writeInto(AT, 8, (/** @type {Uint8Array} */ bytes)=>bytes.fill(1)),
    setMade: g=>g.setMade(AT, 8, (/** @type {Uint8Array} */ bytes)=>bytes.fill(1)),
    compareExchange32: g=>g.compareExchange32(AT, 0, 0),
});
/** And of the layer's own, past the port. */
const MORE = /** @type {Record<string, (memory: any) => any>} */ ({
    readBytes: m=>m.readBytes(AT, 8), readCString: m=>m.readCString(AT),
    readWideString: m=>m.readWideString(AT), pinnedRun: m=>m.pinnedRun(AT, 8),
    'copy to it': m=>m.port(4).copy(AT, LOW, 8), 'a range that ends in it': m=>
        m.port(4).snapshot(FROM - 4, 8), 'one that begins in it': m=>
        m.port(4).snapshot(FROM + LENGTH - 4, 8), 'one all around it': m=>
        m.port(4).snapshot(BASE, SIZE),
});

test('every way the host has to the range brings it first, and once', async()=>{
    const { memory, guest, ram, shut, wait, came } = await machine(await testLog());
    const names = [];
    for (let one = guest; one && one !== Object.prototype; one = Object.getPrototypeOf(one))
    {
        names.push(...Object.getOwnPropertyNames(one).filter(name=>name !== 'constructor'));
    }
    assert.deepEqual([...new Set(names)].filter(name=>!(name in WAYS)), [], 'a way told here');
    const all = [...Object.entries(WAYS).flatMap(([name, way])=>(way === null ? []
        : [([name, guest, way])])),
    ...Object.entries(MORE).map(([name, way])=>/** @type {const} */ ([name, memory, way]))];
    for (const [name, on, way] of all)
    {
        ram.fill(HELD);
        ram.fill(0, AT + 64, AT + 72);
        // The spans the readers keep reach over it before, and may not while it is awaited.
        guest.u32(AT);
        guest.snapshot(AT, 8);
        const before = came();
        assert.ok(wait(), name);
        assert.equal(shut.size, LENGTH / 4096);
        guest.u32(FROM - 8);
        guest.snapshot(FROM + LENGTH, 8);
        guest.set32(FROM - 8, 1);
        assert.equal(came(), before, `${name}: beside it is no touch`);
        // A string with no end in what was brought is refused once it was looked for.
        name.endsWith('String') ? assert.throws(()=>way(/** @type {any} */ (on)), /NUL/)
            : way(/** @type {any} */ (on));
        assert.equal(came(), before + 1, name);
        assert.equal(ram[FROM], BROUGHT, `${name}: brought before it went on`);
        guest.u32(AT);
        assert.equal(came(), before + 1, `${name}: once`);
        assert.equal(shut.size, 0);
    }
    await memoryModule.dispose();
});

test('the program\'s own access brings it, and with none what it held stays', async()=>{
    const { guest, ram, shut, wait, came, touch } = await machine(await testLog());
    assert.ok(wait());
    touch(AT);
    assert.deepEqual([came(), shut.size, guest.u8(AT)], [1, 0, BROUGHT]);
    ram.fill(HELD);
    const waiting = /** @type {NonNullable<ReturnType<typeof wait>>} */ (wait());
    waiting.end();
    waiting.end();
    assert.deepEqual([came(), shut.size, guest.u8(AT)], [1, 0, HELD]);
    await memoryModule.dispose();
});

test('a check beside what is awaited makes no region of its own; one kept stops short of it', ()=>{
    const regions = createRegionMap();
    regions.register({ name: 'heap', base: BASE, size: SIZE,
        access: Access.READ_WRITE, kind: RegionKind.IMAGE });
    regions.await(FROM, FROM + LENGTH, ()=>assert.fail('not touched'));
    assert.equal(regions.assert(BASE, 4, 'write'), regions.find(BASE));
    const { base, size } = regions.kept(BASE, 4, 'read');
    assert.deepEqual([base, base + size], [BASE, FROM]);
});
