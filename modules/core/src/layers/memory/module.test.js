/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createPort, observed } from '../../system/port.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Session } from 'node:inspector/promises';
import { bytesPerCall } from '../../../../../tools/fixtures/allocation.mjs';
import { MEMORY_COUNTERS, REGION_COLUMNS, memoryModule } from './module.js';
import { openTable } from '@bottlify/cellar';
import { createRegionMap } from './internal/regions.js';
import { cpuForMemory } from './cpu.fixture.js';
import { testLog } from '../log/testing.fixture.js';

/** A real log layer, its dictionary numbering words in order where a test reads them back. */
async function fakeLog(){
    /** @type {string[]} */
    const words = [];
    return {
        ...await testLog(),
        words,
        /** @param {string} text */
        intern: text=>{
            const at = words.indexOf(text);
            return at >= 0 ? at : words.push(text) - 1;
        },
    };
}

/** @param {any} log */
async function open(log, cpu = {}){
    return memoryModule.create({}, /** @type {any} */ ({
        /** @param {string} name */
        requireApi: name=>(name === 'log' ? log : cpuForMemory(cpu)),
        provide: ()=>{},
    }));
}

test('the layout is published as a table, lowest first, and kept current', async()=>{
    const log = await fakeLog();
    const memory = await open(log);
    memory.register({ name: 'stack', base: 0x300000, size: 0x10000, kind: 'stack', access: 'rw' });
    memory.register({ name: 'game.exe', base: 0x400000, size: 0x200000, kind: 'image',
        access: 'rx' });
    memory.register({ name: 'low', base: 0, size: 0x1000, kind: 'low-mem', access: 'rw' });

    const table = openTable(log.metrics.describe().memory.regions);
    assert.deepEqual(table.columns, REGION_COLUMNS);
    const rows = table.all();
    assert.deepEqual(rows.map(row=>log.words[row.name]), ['low', 'stack', 'game.exe']);
    assert.deepEqual(rows.map(row=>row.base), [0, 0x300000, 0x400000]);
    assert.equal(rows[2].size, 0x200000);

    memory.protect('game.exe', 'rwx');
    assert.equal(table.all()[2].access, Object.values(memory.Access).indexOf('rwx'),
        'a reprotected region is republished');
    await memoryModule.dispose();
});

test('a region mapped, reprotected or gone tells the table without garbage, however many there are',
    async()=>{
        const log = await fakeLog();
        const memory = await open(log);
        const at = (/** @type {number} */ index)=>0x1000000 + index * 0x20000;
        // Declared out of order, as a program's libraries and views come.
        for (let index = 0; index < 300; index++)
        {
            const place = index * 7 % 300;
            memory.register({ name: `view ${place}`, base: at(place), size: 0x10000,
                kind: 'image', access: 'r' });
        }
        memory.unregister('view 150');
        const table = openTable(log.metrics.describe().memory.regions);
        const bases = Array.from({ length: 300 }, (_, index)=>at(index));
        bases.splice(150, 1);
        assert.deepEqual(table.all().map(row=>row.base), bases);
        assert.deepEqual(memory.list().map((/** @type {any} */ region)=>region.base), bases);
        let turn = 0;
        const bytes = await bytesPerCall(()=>
            memory.protect('view 7', turn++ % 2 ? 'r' : 'rw'), { calls: 2000 });
        assert.ok(bytes < 500, `${bytes} bytes a region reprotected among 299`);
        await memoryModule.dispose();
    });

test('two regions asked for in turn are found without garbage before V8 has compiled the search',
    async()=>{
        const session = new Session();
        session.connect();
        let [made, found] = [0, 0];
        for (let turn = 0; turn < 20; turn++)
        {
            // A map of its own each time, its search new to V8.
            const regions = createRegionMap();
            regions.register({ name: 'stack', base: 0x10000, size: 0x10000, kind: 'stack',
                access: 'rw' });
            regions.register({ name: 'block', base: 0x40000, size: 0x10000, kind: 'image',
                access: 'rw' });
            regions.find(0x10000);
            regions.find(0x40000);
            await session.post('HeapProfiler.startSampling', { samplingInterval: 64,
                includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
            for (let call = 0; call < 200; call++)
            {
                found += regions.find(call % 2 ? 0x40010 : 0x10010)?.base === 0x40000 ? 1 : 0;
            }
            const { profile } = await session.post('HeapProfiler.stopSampling');
            const of = (/** @type {any} */ node)=>node.children.reduce((/** @type {number} */ sum,
                /** @type {any} */ one)=>sum + of(one), node.selfSize);
            made += of(profile.head);
        }
        session.disconnect();
        assert.equal(found, 2000);
        assert.ok(made / 4000 < 40, `${made / 4000} bytes a search`);
    });

// A region released is gone for good, and the RAM under it with it: every frame it
// touched but one another region still touches (`roadmap/mmu.md`, B2).
test('a region released gives back the frames no other region touches', async()=>{
    /** @type {[number, number][]} */
    const given = [];
    const memory = await open(await testLog(), { unback: (/** @type {number} */ from,
        /** @type {number} */ to)=>given.push([from, to]) });
    memory.register({ name: 'below', base: 0x300000, size: 0x8000, kind: 'stack', access: 'rw' });
    memory.register({ name: 'stack', base: 0x308000, size: 0x20000, kind: 'stack',
        access: 'rw' });
    memory.release('stack');
    assert.deepEqual(given, [[0x310000, 0x330000]], 'the frame shared with "below" kept');
    assert.equal(memory.find(0x308000), undefined);
    memory.unregister('below');
    assert.equal(given.length, 1, 'unregister keeps the frames');
    await memoryModule.dispose();
});

// A page lent to another thread to read in place (`holdPages`, the graphics worker's) lies
// in a frame the program frees: the frame goes to no one until the reader is done with it.
for (const how of ['unback', 'release'])
{
    test(`a frame with a page lent in place is given back only once the lend ends (${how})`,
        async()=>{
            /** @type {string[]} */
            const events = [];
            const memory = await open(await testLog(), {
                holdPages: ()=>true,
                unback: (/** @type {number} */ from, /** @type {number} */ to)=>{
                    events.push(`unback ${from.toString(16)}-${to.toString(16)}`);
                } });
            memory.register({ name: 'block', base: 0x400000, size: 0x10000, kind: 'stack',
                access: 'rw' });
            let read = false;
            assert.equal(memory.holdPages(0x404000, 0x2000, {
                reads: ()=>(read ? -1 : 0), kindOf: ()=>'other',
                claim: ()=>{
                    events.push('the reader done');
                    read = true;
                    return true;
                },
                readsInPlace: ()=>!read,
                closed: ()=>false }) !== null, true);
            if (how === 'unback')
            {
                memory.unback(0x400000, 0x410000);
            }
            else
            {
                memory.release('block');
            }
            assert.deepEqual(events, ['the reader done', 'unback 400000-410000']);
            await memoryModule.dispose();
        });
}

test('the diagnostics table is the cold path', async()=>{
    const memory = await open(await testLog());
    memory.register({ name: 'stack', base: 0x300000, size: 0x10000, kind: 'stack', access: 'rw' });
    const metrics = /** @type {any} */ (memoryModule.diagnostics().metrics);
    assert.equal(metrics.regions, 1);
    assert.deepEqual(metrics.layout, ['stack 0x300000+0x10000 rw']);
    await memoryModule.dispose();
});

test('a write is charged to whoever is in flight, and the frame names the busiest', async()=>{
    const log = await fakeLog();
    const bytes = new Uint8Array(0x2000);
    const memory = await open(log, {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    });
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });

    const lock = memory.writer('LockRect');
    const outside = memory.charging(lock);
    memory.writeBytes(0x1000, new Uint8Array(300));
    memory.writeU32(0x1100, 7);
    memory.charging(outside);
    memory.writeU8(0x1200, 1);

    const table = openTable(log.metrics.describe().memory.writers);
    const charged = Object.fromEntries(table.all()
        .filter(row=>row.writes > 0)
        .map(row=>[log.words[row.name], [row.bytes, row.writes]]));
    assert.deepEqual(charged, { LockRect: [304, 2], '<no host call>': [1, 1] });

    const counters = openTable(log.metrics.describe().memory.counters).row(0);
    assert.deepEqual(Object.keys(counters), MEMORY_COUNTERS,
        'the frame fields are published before anything reads them');
    log.metrics.sample();
    const closed = openTable(log.metrics.describe().memory.counters).row(0);
    assert.equal(log.words[closed.frameWriter], 'LockRect');
    assert.equal(closed.frameWriterBytes, 304);
    await memoryModule.dispose();
});

test('a DWORD write and a frame sample publish the writer directly', async t=>{
    const log = await fakeLog();
    let stored = 0;
    const memory = await open(log, {
        /** @param {number} address @param {number} value */
        writeU32Data: (address, value)=>{ stored = value; },
    });
    t.after(()=>memoryModule.dispose());
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });
    memory.charging(memory.writer('LockRect'));
    const made = await bytesPerCall(()=>{
        memory.writeU32(0x1100, 7);
        log.metrics.sample();
    });
    const row = openTable(log.metrics.describe().memory.counters).row(0);
    assert.equal(stored, 7);
    assert.equal(log.words[row.frameWriter], 'LockRect');
    assert.equal(row.frameWriterBytes, 4);
    assert.ok(made < 24, `${made} bytes a sampled write`);
});

test('publishing a command block writes its five words in place', async t=>{
    const log = await fakeLog();
    const words = new Uint32Array(5);
    const written = new Uint8Array(words.buffer);
    const memory = await open(log, {
        /** @param {number} address @param {Uint8Array} bytes @param {number} from
         * @param {number} length */
        writePhysicalFrom: (address, bytes, from, length)=>{
            for (let k = 0; k < length; k++)
            {
                written[address - 0x1100 + k] = bytes[from + k];
            }
        },
    });
    t.after(()=>memoryModule.dispose());
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });
    memory.charging(memory.writer('glDrawArrays'));
    const guest = createPort(memory);
    const sources = Uint32Array.of(7, 8, 2, 0x30000007, 0xfffffff8);
    const made = await bytesPerCall(()=>{ guest.set32s(0x1100, sources); });
    assert.deepEqual(words, sources);
    assert.ok(made < 12, `${made} bytes a block`);
});

test('a write no writer is charged for still writes', async()=>{
    const bytes = new Uint8Array(0x2000);
    const memory = await open(await testLog(), {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    });
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });
    memory.writeU32(0x1000, 0x11223344);
    assert.equal(bytes[0x1000], 0x44, 'the write still happens');
    await memoryModule.dispose();
});

test('a second instance in one realm does not take the first one\'s state', async()=>{
    const first = await open(await testLog());
    first.register({ name: 'first-only', base: 0x300000, size: 0x1000, kind: 'stack',
        access: 'rw' });

    const second = await open(await testLog());
    second.register({ name: 'second-only', base: 0x500000, size: 0x1000, kind: 'stack',
        access: 'rw' });

    assert.deepEqual(first.list().map((/** @type {any} */ region)=>region.name), ['first-only']);
    assert.equal(first.find(0x500000), undefined,
        'the first instance never saw the second one\'s region');

    await memoryModule.dispose();
});

test('nextRegionAfter answers the lowest region above an address, or nothing past the last one',
    async()=>{
        const memory = await open(await testLog());
        memory.register({ name: 'a', base: 0x1000, size: 0x1000, kind: 'stack', access: 'rw' });
        memory.register({ name: 'c', base: 0x5000, size: 0x1000, kind: 'stack', access: 'rw' });
        memory.register({ name: 'b', base: 0x3000, size: 0x1000, kind: 'stack', access: 'rw' });

        assert.equal(memory.nextRegionAfter(0)?.base, 0x1000,
            'the lowest region, from before anything is mapped');
        assert.equal(memory.nextRegionAfter(0x1000)?.base, 0x3000,
            'the next one above a region\'s own base, not itself');
        assert.equal(memory.nextRegionAfter(0x4000)?.base, 0x5000,
            'the nearer of two candidates above, regardless of registration order');
        assert.equal(memory.nextRegionAfter(0x5fff), undefined,
            'nothing maps above the last region');

        await memoryModule.dispose();
    });

test('a disposed memory answers harmlessly rather than throwing', async()=>{
    const bytes = new Uint8Array(0x2000);
    const memory = await open(await testLog(), {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
    });
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });

    await memoryModule.dispose();

    assert.equal(
        memory.register({ name: 'late', base: 0x2000, size: 0x10, kind: 'stack', access: 'rw' }),
        null);
    memory.protect('data', 'rwx');
    assert.equal(memory.find(0x1000), undefined);
    assert.equal(memory.nextRegionAfter(0), undefined);
    assert.deepEqual(memory.list(), []);
    assert.equal(memory.assert(0x1000, 4, 'read'), undefined);
    assert.equal(memory.writer('x'), -1);
    assert.equal(memory.charging(1), -1);
    assert.deepEqual(memory.readBytes(0x1000, 4), new Uint8Array(0));
    memory.writeBytes(0x1000, new Uint8Array(4));
    memory.fillBytes(0x1000, 1, 4);
    assert.deepEqual(memory.window(0x1000, 4), new Uint8Array(0));
    assert.equal(memory.readU8(0x1000), 0);
    assert.equal(memory.readU16(0x1000), 0);
    assert.equal(memory.readU32(0x1000), 0);
    memory.writeU8(0x1000, 1);
    memory.writeU16(0x1000, 1);
    memory.writeU32(0x1000, 1);
    assert.equal(memory.readCString(0x1000), '');
    assert.deepEqual(memory.scanCString(0x1000), { index: -1, byte: 0 });
    assert.equal(memory.readWideString(0x1000), '');
    assert.equal(memory.scanWideString(0x1000), -1);
});

test('disposed byte reads clear only the requested span through either port', async()=>{
    const memory = await open(await testLog(), { readPhysical: ()=>Uint8Array.of(1, 2, 3) });
    memory.register({ name: 'data', base: 0x1000, size: 0x10, kind: 'stack', access: 'rw' });
    const port = memory.port();
    const watched = observed(port, {});
    const ports = [port, createPort(watched)];
    const into = new Uint8Array(5);
    assert.equal(watched.readInto?.(0x1000, 3, into, 1), 3);
    assert.deepEqual([...into], [0, 1, 2, 3, 0]);
    await memoryModule.dispose();

    for (const reader of [memory, watched])
    {
        into.fill(7);
        const count = reader.readInto?.(0x1000, 3, into, 1);
        assert.deepEqual([...into], [7, 0, 0, 0, 7]);
        assert.equal(count, 0);
    }
    for (const source of ports)
    {
        into.fill(7);
        assert.equal(source.snapshot(0x1000, 3, into, 1), into);
        assert.deepEqual([...into], [7, 0, 0, 0, 7]);
    }
});

test('readU32sInto and readF32sInto read a whole span in one call, through the module\'s api',
    async()=>{
        const bytes = new Uint8Array(0x2000);
        const view = new DataView(bytes.buffer);
        const memory = await open(await testLog(), {
            /** @param {number} address @param {number} length */
            readPhysical: (address, length)=>bytes.slice(address, address + length),
            /** @param {number} address @param {Uint8Array} data */
            writePhysical: (address, data)=>bytes.set(data, address),
            /** @param {number} address */
            readU32: address=>view.getUint32(address, true),
            /** @param {number} address */
            readF32: address=>view.getFloat32(address, true),
        });
        memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
            access: 'rw' });

        view.setUint32(0x1000, 10, true);
        view.setUint32(0x1004, 20, true);
        /** @type {number[]} */
        const words = new Array(2);
        memory.readU32sInto(0x1000, 2, words);
        assert.deepEqual(words, [10, 20]);

        view.setFloat32(0x1008, 1.5, true);
        /** @type {number[]} */
        const floats = new Array(1);
        memory.readF32sInto(0x1008, 1, floats);
        assert.deepEqual(floats, [1.5]);

        await memoryModule.dispose();
    });

test('readU32sInto and readF32sInto answer harmlessly once disposed', async()=>{
    const memory = await open(await testLog());
    memory.register({ name: 'data', base: 0x1000, size: 0x10, kind: 'stack', access: 'rw' });
    await memoryModule.dispose();

    /** @type {number[]} */
    const words = [1, 1];
    memory.readU32sInto(0x1000, 2, words);
    assert.deepEqual(words, [0, 0]);

    /** @type {number[]} */
    const floats = [1];
    memory.readF32sInto(0x1000, 1, floats);
    assert.deepEqual(floats, [0]);
});

test('diagnostics answers for the live instance', async()=>{
    await open(await testLog());
    const second = await open(await testLog());
    second.register({ name: 'a', base: 0x1000, size: 0x10, kind: 'stack', access: 'rw' });
    second.register({ name: 'b', base: 0x2000, size: 0x10, kind: 'stack', access: 'rw' });

    const diag = /** @type {any} */ (memoryModule.diagnostics());
    assert.equal(diag.status, 'ready');
    assert.equal(diag.metrics.regions, 2, 'diagnostics reports the second (most recent) instance');

    await memoryModule.dispose();
});

test('the reader and the charge slot are lent while the instance is open', async()=>{
    // What the bridge takes on every host call: the checked dword reads out
    // of the machine's RAM, and the cell a call's writes are charged by.
    const log = await fakeLog();
    const bytes = new Uint8Array(0x2000);
    const view = new DataView(bytes.buffer);
    const memory = await open(log, {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>bytes.slice(address, address + length),
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>bytes.set(data, address),
        /** @param {number} address */
        readU32: address=>view.getUint32(address, true),
        ramView: ()=>bytes,
    });
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });
    view.setUint32(0x1010, 0x12345678, true);
    assert.equal(memory.reader().readU32(0x1010), 0x12345678);
    assert.equal(memory.readU32(0x1010), 0x12345678, 'the api reads through the same');
    assert.throws(()=>memory.reader().readU32(0x3000), /Unmapped read/);

    const slot = memory.chargeSlot();
    const lock = memory.writer('LockRect');
    const was = slot[0];
    slot[0] = lock;
    memory.writeBytes(0x1000, new Uint8Array(8));
    slot[0] = was;
    const table = openTable(log.metrics.describe().memory.writers);
    const charged = Object.fromEntries(table.all()
        .filter(row=>row.writes > 0)
        .map(row=>[log.words[row.name], [row.bytes, row.writes]]));
    assert.deepEqual(charged, { LockRect: [8, 1] });

    await memoryModule.dispose();
    assert.equal(memory.reader(), null);
    assert.equal(memory.chargeSlot(), null);
});

/**
 * A machine whose RAM is sparse pages anywhere below 2^53, as a wide window's
 * is past 4 GiB, and a small shared RAM whose view the fast paths take.
 */
function wideMachine(){
    /** @type {Map<number, Uint8Array>} */
    const pages = new Map();
    const page = (/** @type {number} */ at)=>{
        const key = Math.floor(at / 4096);
        let bytes = pages.get(key);
        if (!bytes)
        {
            bytes = new Uint8Array(4096);
            pages.set(key, bytes);
        }
        return bytes;
    };
    const ram = new Uint8Array(new SharedArrayBuffer(0x4000));
    return {
        ram,
        cpu: {
            /** @param {number} address @param {number} length */
            readPhysical: (address, length)=>Uint8Array.from({ length },
                (_, i)=>(address + i < ram.length ? ram[address + i]
                    : page(address + i)[(address + i) % 4096])),
            /** @param {number} address @param {Uint8Array} data */
            writePhysical: (address, data)=>data.forEach((byte, i)=>{
                if (address + i < ram.length)
                {
                    ram[address + i] = byte;
                    return;
                }
                page(address + i)[(address + i) % 4096] = byte;
            }),
            /** @param {number} address */
            readU32: address=>new DataView(Uint8Array.from({ length: 4 },
                (_, i)=>(address + i < ram.length ? ram[address + i]
                    : page(address + i)[(address + i) % 4096])).buffer).getUint32(0, true),
            ramView: ()=>ram,
        },
    };
}

test('a pointer is read and written whole, past 4 GiB too, its upper half never kept', async()=>{
    const machine = wideMachine();
    const memory = await open(await testLog(), machine.cpu);
    const high = 2 ** 32 + 0x10000;
    memory.register({ name: 'low', base: 0x1000, size: 0x1000, kind: 'thunk-data', access: 'rw' });
    memory.register({ name: 'high', base: high, size: 0x1000, kind: 'thunk-data', access: 'rw' });
    for (const at of [0x1000, high])
    {
        memory.writeU32(at + 4, 0xdeadbeef);
        memory.writePointer(at, 0x1_2345_6788, 8);
        assert.equal(memory.readPointer(at, 8), 0x1_2345_6788, `whole at ${at.toString(16)}`);
        assert.equal(memory.readU32(at + 4), 1, 'the upper dword is the value\'s');
        memory.writePointer(at, 0x40_0000, 8);
        assert.equal(memory.readU32(at + 4), 0, 'below 4 GiB the upper dword is zero, written');
        memory.writePointer(at + 8, -0x1000, 4);
        assert.equal(memory.readPointer(at + 8, 4), 0xfffff000, 'a signed dword names its address');
        memory.writeU32(at + 16, 0xcafe);
        memory.writePointer(at + 12, 0x5555, 4);
        assert.equal(memory.readU32(at + 16), 0xcafe, 'four bytes in a 32-bit process, no more');
    }
    assert.throws(()=>memory.writePointer(0x1000, 1, /** @type {any} */ (6)), /4 or 8 bytes/);
    await memoryModule.dispose();
});

test('a word past 4 GiB is never taken from the shared word `>>>` wraps it onto', async()=>{
    const machine = wideMachine();
    const memory = await open(await testLog(), machine.cpu);
    const high = 2 ** 32 + 0x10;
    memory.register({ name: 'low', base: 0, size: 0x4000, kind: 'thunk-data', access: 'rw' });
    memory.register({ name: 'high', base: 2 ** 32, size: 0x1000, kind: 'thunk-data',
        access: 'rw' });
    memory.writeU32(0x10, 0x11111111);
    memory.writeU32(high, 0x22222222);
    assert.equal(memory.wordsOver(high, 4), null, 'no view over the RAM reaches it');
    assert.equal(memory.placedWords(high, 1, { words: new Int32Array(0), at: 0 }), false);
    // Twice: the second read finds the span validated and takes the fast path.
    assert.equal(memory.readU32(high), 0x22222222);
    assert.equal(memory.readU32(high), 0x22222222, 'the fast path keeps the whole address');
    assert.equal(memory.loadU32(high), 0x22222222);
    assert.equal(memory.compareExchangeU32(high, 0x22222222, 0x33333333), 0x22222222);
    assert.equal(memory.readU32(high), 0x33333333);
    assert.equal(memory.readU32(0x10), 0x11111111, 'the low word it aliases is untouched');
    assert.equal(memory.compareExchangeU64(high, 0x33333333n, 0x44n), 0x33333333n);
    assert.equal(memory.readU32(0x10), 0x11111111);
    assert.equal(memory.readU32(high), 0x44);
    await memoryModule.dispose();
});

test('a lock\'s word is swapped in one step where the RAM is only for who looks up each place',
    async()=>{
        // A program's image past 4 GiB: read, then written, another executor's leave of
        // a lock between the two was undone, and everyone waited for it for ever.
        const ram = new Uint8Array(new SharedArrayBuffer(0x4000));
        const machine = wideMachine();
        const memory = await open(await testLog(), { ...machine.cpu,
            ramView: (/** @type {number} */ _end, byPlace = false)=>(byPlace ? ram : null),
            placed: (/** @type {number} */ address)=>address - 2 ** 32 });
        memory.register({ name: 'image', base: 2 ** 32, size: 0x1000, kind: 'thunk-data',
            access: 'rw' });
        const words = new Int32Array(ram.buffer);
        words[4] = -2;
        assert.equal(memory.compareExchangeU32(2 ** 32 + 0x10, 0xfffffffe, 0xfffffffa), 0xfffffffe);
        assert.equal(words[4], -6);
        assert.equal(memory.compareExchangeU32(2 ** 32 + 0x10, 0xfffffffe, 0), 0xfffffffa);
        assert.equal(memory.loadU32(2 ** 32 + 0x10), 0xfffffffa);
        await memoryModule.dispose();
    });

test('beside another executor a swap is one step or an error, never a read and a write', async()=>{
    const ram = new Uint8Array(new SharedArrayBuffer(0x4000));
    const view = new DataView(ram.buffer);
    const machine = { ...wideMachine().cpu, executorBell: ()=>({}) };
    /** @param {any} shown */
    const opened = async shown=>{
        const memory = await open(await testLog(), { ...machine, ramView: ()=>shown,
            placed: (/** @type {number} */ address)=>address });
        memory.register({ name: 'low', base: 0x1000, size: 0x1000, kind: 'thunk-data',
            access: 'rw' });
        return memory;
    };
    const memory = await opened(ram);
    // A section in a packed structure: its dword inside an aligned quadword is one step.
    for (const at of [0x1001, 0x1002, 0x1004])
    {
        view.setBigUint64(0x1000, 0x8877665544332211n, true);
        const held = view.getUint32(at, true);
        assert.equal(memory.compareExchangeU32(at, held ^ 1, 5), held, 'refused');
        assert.equal(view.getBigUint64(0x1000, true), 0x8877665544332211n);
        assert.equal(memory.compareExchangeU32(at, held, 0xfffffffa), held);
        assert.equal(view.getUint32(at, true), 0xfffffffa);
        view.setUint32(at, held, true);
        assert.equal(view.getBigUint64(0x1000, true), 0x8877665544332211n, 'its neighbours stay');
    }
    // Across two quadwords no one access reaches it.
    assert.throws(()=>memory.compareExchangeU32(0x1005, 0, 1), /one step/);
    assert.throws(()=>memory.compareExchangeU64(0x1004, 0n, 1n), /one step/);
    await memoryModule.dispose();
    // And where the RAM is shown to nobody.
    const hidden = await opened(null);
    assert.throws(()=>hidden.compareExchangeU32(0x1000, 0, 1), /one step/);
    assert.throws(()=>hidden.compareExchangeU64(0x1000, 0n, 1n), /one step/);
    await memoryModule.dispose();
});

test('a swap or a worker\'s write taken as the host\'s is not written again:'
    + ' another thread\'s store between stays', async()=>{
    // The words the guest and the host both swap (an event's, a mutex's) live
    // in memory the program may execute, where a write is told to the
    // translator. The swap's bytes are in the RAM already; were they read and
    // written back to tell it, a guest's swap on another executor between
    // the two was undone - a SetEvent lost, two threads each waiting on the
    // other's event for ever. Here the other thread stores between any read
    // of the word and the end of the call.
    const ram = new Uint8Array(new SharedArrayBuffer(0x4000));
    const words = new Int32Array(ram.buffer);
    /** @type {(() => void) | null} */
    let between = null;
    /** @type {[number, number][]} */
    const told = [];
    const memory = await open(await testLog(), {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>{
            const bytes = ram.slice(address, address + length);
            between?.();
            between = null;
            return bytes;
        },
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>ram.set(data, address),
        /** @param {number} address */
        readU32: address=>Atomics.load(words, address / 4) >>> 0,
        /** @param {number} address @param {number} length */
        wrote: (address, length)=>told.push([address, length]),
        ramView: ()=>ram,
    });
    memory.register({ name: 'heap', base: 0x1000, size: 0x3000, kind: 'heap', access: 'rwx' });
    const cases = [
        ['a dword swap', 0x1000, ()=>memory.compareExchangeU32(0x1000, 0, 0x82), 4],
        ['a quadword swap', 0x1010, ()=>memory.compareExchangeU64(0x1010, 0n, 0x82n), 8],
        ['a worker\'s write', 0x1020, ()=>{
            Atomics.store(words, 0x1020 / 4, 0x82);
            memory.adopt(0x1020, 4);
        }, 4],
    ];
    for (const [name, at, call, length]
        of /** @type {[string, number, () => void, number][]} */ (cases))
    {
        told.length = 0;
        // Another executor's guest sets the word right after the call's own change.
        let stored = false;
        between = ()=>{
            Atomics.store(words, at / 4, 3);
            stored = true;
        };
        call();
        if (!stored)
        {
            Atomics.store(words, at / 4, 3);
        }
        between = null;
        assert.equal(Atomics.load(words, at / 4), 3, `${name}: the other thread's store stays`);
        assert.deepEqual(told, [[at, length]], `${name}: the translator is told of the write`);
    }
    await memoryModule.dispose();
});

test('a shared word is loaded and swapped where the frame table puts it', async()=>{
    // Frames 1 and 2 of the RAM swapped: an address's byte lies a frame up or down.
    const ram = new Uint8Array(new SharedArrayBuffer(0x30000));
    /** @param {number} address */
    const placed = address=>(address >>> 16 === 1 ? address + 0x10000
        : address >>> 16 === 2 ? address - 0x10000 : address);
    const cpu = {
        /** @param {number} address @param {number} length */
        readPhysical: (address, length)=>Uint8Array.from({ length },
            (_, i)=>ram[placed(address + i)]),
        /** @param {number} address @param {Uint8Array} data */
        writePhysical: (address, data)=>data.forEach((byte, i)=>{
            ram[placed(address + i)] = byte;
        }),
        /** @param {number} address */
        readU32: address=>[0, 1, 2, 3].reduce((value, i)=>value
            | ram[placed(address + i)] << 8 * i, 0) >>> 0,
        ramView: ()=>ram,
        placed,
    };
    const memory = await open(await testLog(), cpu);
    memory.register({ name: 'data', base: 0x10000, size: 0x20000, kind: 'thunk-data',
        access: 'rw' });
    for (const at of [0x10010, 0x2fff8])
    {
        memory.writeU32(at, 0x5a5a0000 + at);
        assert.equal(memory.loadU32(at), (0x5a5a0000 + at) >>> 0, `0x${at.toString(16)}`);
        assert.equal(memory.compareExchangeU32(at, 0x5a5a0000 + at, 0x1234),
            (0x5a5a0000 + at) >>> 0);
        assert.equal(new DataView(ram.buffer).getUint32(placed(at), true), 0x1234,
            `0x${at.toString(16)}: swapped where it lies`);
        assert.equal(memory.compareExchangeU64(at, 0x1234n, 0x77n), 0x1234n);
        assert.equal(memory.readU32(at), 0x77);
    }
    assert.equal(memory.wordsOver(0x1fff8, 16), null, 'no view over two frames apart');
    const lie = { words: new Int32Array(0), at: 0 };
    memory.writeU32(0x1fffc, 0x4321);
    assert.equal(memory.placedWords(0x1fff0, 4, lie), true);
    assert.equal(lie.words[lie.at + 3], 0x4321, 'the words by their place in the RAM');
    assert.equal(memory.placedWords(0x1fff8, 4, lie), false, 'two frames apart');
    assert.equal(memory.placedWords(0x10002, 1, lie), false, 'no dword of the RAM\'s');
    assert.equal(memory.placedWords(0x2fff8, 4, lie), false, 'past the RAM');
    await memoryModule.dispose();
});

test('a guest frame being read in place cannot change owner or acquire an alias', async()=>{
    const first = 0x400000;
    const frame = 65536;
    const pages = {};
    let reading = true;
    const memory = await open(await testLog(), {
        holdPages: ()=>true,
        shareFrames: ()=>true,
        /** @param {number} at @param {number} size @param {unknown} into */
        takeFrames: (at, size, into)=>{
            assert.equal(into, pages);
            return [at, size];
        },
    });
    try
    {
        const held = memory.holdPages(first, 4096, {
            /** @param {number} at @param {number} size */
            reads: (at, size)=>reading && at < first + 4096 && at + size > first ? 0 : -1,
            kindOf: ()=>'other', readsInPlace: ()=>reading, closed: ()=>false,
            claim: ()=>assert.fail('an optional transfer should not force a copy'),
        });
        assert.ok(held);
        held.lend = 0;
        assert.equal(memory.shareFrames(first, frame), null);
        let reason;
        assert.equal(memory.takeFrames(first, frame, pages,
            (/** @type {string} */ why)=>{ reason = why; }), null);
        assert.equal(reason, 'graphics');
        assert.deepEqual(memory.takeFrames(first + frame, frame, pages), [first + frame, frame]);
        reading = false;
        assert.equal(memory.shareFrames(first, frame), true);
        assert.deepEqual(memory.takeFrames(first, frame, pages), [first, frame]);
    }
    finally
    {
        await memoryModule.dispose();
    }
    assert.equal(memory.takeFrames(first, frame, pages), null);
});

test('a placed run visits just the frames it touches above 2 and 4 GiB', async()=>{
    const seen = /** @type {number[]} */ ([]);
    let split = false;
    const memory = await open(await testLog(), {
        /** @param {number} address */
        placed(address){
            seen.push(address);
            assert.ok(seen.length <= 2);
            return address - 0x40000000 + (split && seen.length > 1 ? 65536 : 0);
        },
    });
    try
    {
        for (const boundary of [0x80010000, 0x1_80010000])
        {
            for (const separated of [false, true])
            {
                split = separated;
                const from = boundary - 7;
                seen.length = 0;
                assert.equal(memory.placedRun(from, 7), from - 0x40000000);
                assert.deepEqual(seen, [from]);
                seen.length = 0;
                assert.equal(memory.placedRun(from, 8), split ? -1 : from - 0x40000000);
                assert.deepEqual(seen, [from, boundary]);
            }
        }
    }
    finally
    {
        await memoryModule.dispose();
    }
});

test('a range producer is checked before it sees the destination pieces', async()=>{
    const first = new Uint8Array(2);
    const second = new Uint8Array(4);
    let writes = 0;
    /** @type {import('../../system/port.js').WriteInto} */
    const writePhysicalInto = (at, length, make)=>{
        writes++;
        assert.equal(at, 0x40fffe);
        assert.equal(length, 6);
        make(first, 0);
        make(second, 2);
    };
    const memory = await open(await testLog(), { writePhysicalInto });
    try
    {
        memory.register({ name: 'image', base: 0x400000, size: 0x10004, kind: 'image',
            access: 'rw' });
        const guest = /** @type {import('../../system/port.js').Port} */ (memory.port());
        guest.writeInto(0x40fffe, 6, (part, at)=>void part.fill(1 + at));
        assert.deepEqual([...first, ...second], [1, 1, 3, 3, 3, 3]);
        guest.writeInto(0x40fffe, 6, (part, offset)=>{
            for (let i = 3 - (offset & 3); i < part.length; i += 4)
            {
                part[i] = 0xff;
            }
        }, true);
        assert.deepEqual([...first, ...second], [1, 1, 3, 0xff, 3, 3]);
        assert.throws(()=>guest.writeInto(0x40fffe, 7, ()=>assert.fail('past the end')));
        memory.protect('image', 'r');
        assert.throws(()=>guest.writeInto(0x40fffe, 6, ()=>assert.fail('read only')));
        assert.equal(writes, 2);
    }
    finally
    {
        await memoryModule.dispose();
    }
});

test('a PE image cannot claim the last frame of an adjacent region', async()=>{
    const base = 0x400000;
    const bytes = new Uint8Array(0x20000).fill(0xa7);
    /** @type {[number, number][]} */
    const mapped = [];
    /** @type {[number, number][]} */
    const released = [];
    /** @type {import('../../system/port.js').WriteInto} */
    const writePhysicalInto = (at, length, make)=>{
        make(bytes.subarray(at - base, at - base + length), 0);
    };
    const memory = await open(await testLog(), {
        writePhysicalInto, backsByFrame: ()=>true,
        /** @param {number} from @param {number} to */
        mapFile: (from, to)=>{
            mapped.push([from, to]);
            return true;
        },
        /** @param {number} from @param {number} to */
        unback: (from, to)=>released.push([from, to]),
    });
    try
    {
        const image = { name: 'image', base, size: 0x12000, kind: 'image', access: 'rw',
            image: {} };
        memory.register({ name: 'neighbour', base: base + image.size, size: 0x1000,
            kind: 'stack', access: 'rw' });
        assert.equal(memory.register(image).sourced, false);
        assert.deepEqual(mapped, []);
        const guest = /** @type {import('../../system/port.js').Port} */ (memory.port());
        guest.writeInto(base, image.size, part=>void part.fill(0x18));
        assert.equal(bytes[image.size - 1], 0x18);
        assert.ok(bytes.subarray(image.size).every(value=>value === 0xa7));
        memory.release('image');
        assert.deepEqual(released, [[base, base + 0x10000]]);
        memory.release('neighbour');
        assert.equal(memory.register(image).sourced, true, 'the last frame is free again');
        assert.deepEqual(mapped, [[base, base + image.size]]);
    }
    finally
    {
        await memoryModule.dispose();
    }
});

test('ordered words renew a short shared view up to the placed end before a swap', async()=>{
    const bytes = new Uint8Array(new SharedArrayBuffer(0x40000));
    let offset = 0;
    const memory = await open(await testLog(), {
        wordsLent: ()=>{},
        placed: (/** @type {number} */ address)=>address + offset,
        ramView: (end = 0)=>bytes.subarray(0, Math.max(0x20000, Math.ceil(end / 65536) * 65536)),
        readU32: ()=>assert.fail('an ordered read fell back to an ordinary read'),
        writePhysical: ()=>assert.fail('the swap fell back to an ordinary write'),
        writeData: ()=>assert.fail('the swap fell back to an ordinary data store'),
        wrote: ()=>{},
    });
    try
    {
        memory.register({ name: 'data', base: 0x10000, size: 0x10000, kind: 'thunk-data',
            access: 'rw' });
        assert.equal(memory.compareExchangeU64(0x10000, 0n, 1n), 0n);
        offset = 0x10000;
        assert.equal(memory.compareExchangeU32(0x10000, 0, 2), 0);
        assert.equal(memory.loadU32(0x10000), 2);
        assert.equal(memory.compareExchangeU64(0x10000, 2n, 3n), 2n);
        offset = 0x20000;
        assert.equal(memory.compareExchangeU64(0x10000, 0n, 4n), 0n);
        assert.equal(memory.wordsOver(0x10000, 4)?.[0], 4);
        const view = new DataView(bytes.buffer);
        assert.deepEqual([0x10000, 0x20000, 0x30000].map(at=>view.getUint32(at, true)), [1, 3, 4]);
    }
    finally
    {
        await memoryModule.dispose();
    }
});

test('a write loan pins first, owns source bytes, then translates and charges once', async()=>{
    const log = await testLog();
    /** @type {string[]} */
    const order = [];
    let moved = 0;
    let apart = false;
    const ram = new Uint8Array(new SharedArrayBuffer(0x60000), 0x1000);
    const memory = await open(log, {
        ramInRun: ()=>true, ramView: (/** @type {number} */ end)=>{
            assert.equal(end, 0x30010, 'the view reaches a frame grown by another executor');
            return ram;
        },
        holdPages: (/** @type {number} */ from, /** @type {number} */ length,
            /** @type {boolean} */ hold)=>
        {
            assert.deepEqual([from, length], [0x1f000, 0x2000]);
            order.push(hold ? 'pin' : 'release');
            return true;
        },
        own: ()=>{
            order.push('own');
            moved = 0x10000;
        },
        placed: (/** @type {number} */ at)=>at + moved + (apart && at >= 0x20000 ? 0x10000 : 0),
        writeData: ()=>assert.fail('an adopted write must not be copied'),
        markWritten: (/** @type {number} */ at, /** @type {number} */ size)=>{
            assert.deepEqual([at, size], [0x1fff0, 32]);
            order.push('written');
        },
    });
    memory.register({ name: 'data', base: 0x10000, size: 0x20000, access: 'rw', kind: 'stack' });
    const loan = memory.openWrite(0x1fff0, 32, ()=>{
        order.push('done');
        return true;
    });
    assert.equal(loan.at, 0x30ff0);
    assert.deepEqual(order, ['pin', 'own']);
    assert.equal(memory.openWrite(0x1fff0, 32, ()=>true), null, 'only one writer');
    assert.equal(memory.shareFrames(0x10000, 0x10000), null);
    loan.close();
    loan.close();
    assert.deepEqual(order, ['pin', 'own', 'done', 'written', 'release']);
    apart = true;
    order.length = 0;
    assert.equal(memory.openWrite(0x1fff0, 32, ()=>assert.fail()), null);
    assert.deepEqual(order, ['pin', 'own', 'release'], 'split placement is never granted');
    memory.protect('data', 'rwx');
    assert.equal(memory.openWrite(0x1fff0, 32, ()=>true), null);
    memory.protect('data', 'r');
    assert.throws(()=>memory.openWrite(0x1fff0, 32, ()=>true));
    await memoryModule.dispose();
});

test('a competing read, write, fault or unmap withdraws a write loan before reusing its page',
    async()=>{
        const ram = new Uint8Array(new SharedArrayBuffer(0x30000));
        /** @type {string[]} */
        const order = [];
        /** @type {any} */
        let fault;
        const memory = await open(await testLog(), {
            ramInRun: ()=>true, ramView: ()=>ram,
            onHeldPage: (/** @type {any} */ callback)=>{ fault = callback; },
            holdPages: (/** @type {number} */ from, /** @type {number} */ length,
                /** @type {boolean} */ hold)=>
            {
                order.push(hold ? 'pin' : 'release');
                return true;
            },
            writeData: ()=>order.push('write'),
            unback: ()=>order.push('unmap'),
        });
        memory.register({ name: 'data', base: 0x10000, size: 0x10000, kind: 'stack',
            access: 'rw' });
        const borrow = ()=>memory.openWrite(0x10040, 4, ()=>{
            order.push('cancel');
            return false;
        });
        const old = borrow();
        memory.writeBytes(0x10040, Uint8Array.of(7));
        const active = borrow();
        old.close();
        assert.deepEqual(order, ['pin', 'cancel', 'release', 'write', 'pin']);
        order.length = 0;
        fault(0x10040);
        assert.deepEqual(order.slice(0, 2), ['cancel', 'release']);
        active.close();
        order.length = 0;
        borrow();
        let held = true;
        memory.holdPages(0x10000, 4096, {
            closed: ()=>!held, kindOf: ()=>'upload', reads: ()=>0, readsInPlace: ()=>held,
            claim: ()=>{ held = false; return true; },
        });
        assert.deepEqual(order, ['pin', 'cancel', 'release', 'pin']);
        assert.equal(borrow(), null, 'never wait on a worker that still holds a read loan');
        assert.equal(held, true);
        held = false;
        order.length = 0;
        borrow();
        memory.release('data');
        assert.equal(order[0], 'pin');
        assert.ok(order.indexOf('cancel') < order.indexOf('release'));
        assert.ok(order.indexOf('release') < order.indexOf('unmap'));
        await memoryModule.dispose();
    });

for (const size of [4, 8])
{
    test(`a ${size}-byte ordered swap settles holds and owns its final writable mapping first`,
        async()=>{
            const address = 2 ** 32 + 0x10;
            const ram = new Uint8Array(new SharedArrayBuffer(0x40000));
            const view = new DataView(ram.buffer);
            const original = 0x10010;
            let at = original;
            const middle = 0x20010;
            const last = 0x30010;
            let reading = true;
            /** @type {string[]} */
            const steps = [];
            const memory = await open(await testLog(), {
                ramView: ()=>ram,
                placed(){
                    steps.push('place');
                    return at;
                },
                holdPages: ()=>true,
                own(from = 0, to = 0){
                    assert.deepEqual([from, to], [address, address + size]);
                    assert.equal(reading, false);
                    steps.push('own');
                    at = last;
                },
                writeData: ()=>assert.fail('an atomic swap must never be written twice'),
                markWritten: ()=>steps.push('mark'),
            });
            memory.register({ name: 'data', base: address - 16, size: 4096,
                kind: 'thunk-data', access: 'rw' });
            memory.holdPages(address - 16, 4096, {
                reads: ()=>0, kindOf: ()=>'upload', readsInPlace: ()=>reading, closed: ()=>!reading,
                claim(){
                    steps.push('settle');
                    assert.equal(view.getUint32(original, true), 0);
                    at = middle;
                    reading = false;
                    return true;
                },
            });
            if (size === 4)
            {
                assert.equal(memory.compareExchangeU32(address, 0, 0x1234), 0);
            }
            else
            {
                assert.equal(memory.compareExchangeU64(address, 0n, 0x100001234n), 0n);
            }
            assert.deepEqual(steps, ['settle', 'own', 'place', 'mark']);
            assert.equal(view.getUint32(original, true), 0);
            assert.equal(view.getUint32(middle, true), 0);
            assert.equal(view.getUint32(last, true), 0x1234);
            assert.equal(view.getUint32(last + 4, true), size === 8 ? 1 : 0);
            memory.protect('data', 'r');
            steps.length = 0;
            assert.throws(()=>memory.compareExchangeU32(address, 0x1234, 0));
            assert.throws(()=>memory.compareExchangeU64(address,
                size === 4 ? 0x1234n : 0x100001234n, 0n));
            assert.deepEqual(steps, [], 'refused before taking ownership or reaching RAM');
            assert.equal(view.getUint32(last, true), 0x1234);
            await memoryModule.dispose();
        });
}

test('a fallback comparison only needs writable bytes on a match', async()=>{
    const memory = await open(await testLog(), {
        readU32: ()=>0,
        own: ()=>assert.fail('the fallback needs no physical mapping'),
        writePhysical: ()=>assert.fail('the page must stay untouched'),
    });
    memory.register({ name: 'data', base: 0x1000, size: 0x1000, kind: 'image', access: 'r' });
    for (const address of [0x1000, 0x1001])
    {
        assert.equal(memory.compareExchangeU32(address, 1, 2), 0);
        assert.equal(memory.compareExchangeU64(address, 1n, 2n), 0n);
        assert.throws(()=>memory.compareExchangeU32(address, 0, 2), { code: 'GUEST_ACCESS' });
        assert.throws(()=>memory.compareExchangeU64(address, 0n, 2n), { code: 'GUEST_ACCESS' });
    }
    await memoryModule.dispose();
});

test('an unaligned quadword swap fills split writable chunks at the right offsets', async()=>{
    const bytes = new Uint8Array(16);
    const memory = await open(await testLog(), {
        readU32: ()=>0,
        /** @param {number} at @param {number} length
         * @param {(part: Uint8Array, offset: number) => void} make */
        writePhysicalInto(at, length, make){
            assert.equal(length, 8);
            make(bytes.subarray(5, 8), 0);
            make(bytes.subarray(8, 13), 3);
        },
        writePhysical: ()=>assert.fail('the output must go to the producer directly'),
    });
    memory.register({ name: 'data', base: 0x1000, size: 0x2000, kind: 'thunk-data', access: 'rw' });
    assert.equal(memory.compareExchangeU64(0x1ffd, 0n, -0x112233445566778n), 0n);
    assert.equal(new DataView(bytes.buffer).getBigInt64(5, true), -0x112233445566778n);
    assert.deepEqual([bytes[4], bytes[13]], [0, 0]);
    await memoryModule.dispose();
});

test('engine words pin their frame before translation and refuse a failed pin', async()=>{
    const bytes = new Uint8Array(new SharedArrayBuffer(0x40000));
    let pinned = false;
    let room = true;
    let attempts = 0;
    const memory = await open(await testLog(), {
        pin: (/** @type {number} */ low, /** @type {number} */ high)=>{
            attempts++;
            assert.deepEqual([low, high], [0x10000, 0x20000]);
            pinned = room;
            return room;
        },
        wordsLent: ()=>{},
        placed: (/** @type {number} */ at)=>pinned ? at + 0x10000 : at,
        ramView: ()=>bytes,
    });
    try
    {
        memory.register({ name: 'clock', base: 0x10000, size: 65536,
            kind: 'thunk-data', access: 'rw' });
        assert.equal(memory.wordsOver(0x1fffc, 8), null);
        assert.equal(memory.wordsOver(0x10001, 4), null);
        assert.equal(attempts, 0);
        const words = memory.wordsOver(0x10004, 4);
        assert.ok(words);
        words[0] = 37;
        assert.equal(bytes[0x20004], 37);
        assert.equal(bytes[0x10004], 0);
        room = false;
        assert.equal(memory.wordsOver(0x10008, 4), null);
        assert.equal(attempts, 2);
    }
    finally
    {
        await memoryModule.dispose();
    }
});
