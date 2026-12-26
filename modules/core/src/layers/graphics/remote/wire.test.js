/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { createMemory } from '@bottlify/cellar';
import { watchBuffers } from '../../../system/buffers.js';
import { BytePieces, GuestSpan } from '../internal/guest-span.js';
import { portOver } from '../../memory/pointers.fixture.js';
import assert from 'node:assert/strict';
import { OP, SECTION, SERVICE_REF, WAIT, allocationAt, createReader, createSite, eachLend }
    from './wire.js';
import { bytesAllocatedBy } from '../opengl/allocation.fixture.js';
import { callFields, writerOverRing } from './wire.fixture.js';

/**
 * Each value written as the one argument of a call, read back.
 *
 * @param {any[]} values @param {(value: object) => number | undefined} [refOf]
 */
function roundTrip(values, refOf = ()=>undefined){
    const writer = writerOverRing();
    /** @type {boolean[]} */
    const services = [];
    for (const value of values)
    {
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('Method');
        writer.u8(1);
        services.push(writer.value(value, refOf));
        writer.u8(0);
        writer.u8(WAIT.NONE);
    }
    /** @type {any[]} */
    const read = [];
    const { buffer, length } = writer.give();
    createReader({ ref: number=>({ ref: number }), service: ()=>'service' })
        .read(buffer, call=>{
            read.push(/** @type {any[]} */ (call.a)[0]);
        }, length);
    return { read, services };
}

test('numbers, strings and structures come back as they went', ()=>{
    const values = [0, -1, 0x7fffffff, 0xffffffff, 0.5, -0, NaN, true, false, null, undefined,
        'a string', 'a string', { x: 1, y: { z: 'deep' } }, [1, [2, 3], 'four']];
    const { read } = roundTrip(values);
    assert.equal(read.length, values.length);
    assert.ok(Object.is(read[5], -0), 'negative zero keeps its sign');
    assert.ok(Number.isNaN(read[6]));
    assert.deepEqual(read.slice(7), values.slice(7));
    assert.deepEqual(read.slice(0, 5), values.slice(0, 5));
});

test('watching allocations leaves the wire kind of guest bytes unchanged', ()=>{
    const memory = new Uint8Array([5, 6, 7, 8]);
    const stop = watchBuffers('wire');
    try
    {
        const { read } = roundTrip([new GuestSpan(portOver(memory), 1, 2), memory]);
        assert.deepEqual([...read[0]], [6, 7]);
        assert.deepEqual([...read[1]], [...memory]);
    }
    finally
    {
        stop();
    }
});

test('bytes of every kind come back as views of their kind, whatever they followed', ()=>{
    const values = [1, new Uint8Array([1, 2, 3]), new Float32Array([1.5, -2]),
        new Int16Array([-3, 4]), 'x', new Float64Array([Math.PI]),
        new Uint32Array([0xdeadbeef]).subarray(0, 1)];
    const { read } = roundTrip(values);
    for (const [index, value] of values.entries())
    {
        if (ArrayBuffer.isView(value))
        {
            assert.equal(read[index].constructor, value.constructor);
            assert.deepEqual([...read[index]], [.../** @type {any} */ (value)]);
        }
    }
});

test('a device object goes by its number, and one with methods it does not know as nothing', ()=>{
    const known = { method(){} };
    const stranger = { field: 'text not yet sent', method(){} };
    const { read, services } = roundTrip(
        [known, { inner: stranger, after: 'later' }, stranger, 'text not yet sent'],
        value=>(value === known ? 7 : undefined));
    assert.deepEqual(read[0], { ref: 7 });
    assert.deepEqual(read[1], { inner: null, after: 'later' },
        'an object of another device inside a structure is null');
    assert.equal(read[2], 'service', 'an argument with methods is a service of the caller');
    assert.deepEqual(services, [false, false, true, false]);
    assert.equal(read[3], 'text not yet sent',
        'a string first written inside what was taken back is sent again');
});

test('a service the caller marked is one, and a symbol is nothing', ()=>{
    const service = {};
    const { read } = roundTrip([service, Symbol('mark')],
        value=>(value === service ? SERVICE_REF : undefined));
    assert.deepEqual(read, ['service', undefined]);
});

/** @param {import('./wire.js').ReadCall} call */
function numbersOf(call){
    /** @type {number[]} */
    const numbers = [];
    eachLend(call, (slot, address, length)=>numbers.push(address, length, slot));
    return numbers;
}

test('a call\'s sections and its wait come back with it', ()=>{
    const writer = writerOverRing();
    writer.u8(OP.CALL);
    writer.u32(3);
    writer.string('UnlockRect');
    writer.u8(0);
    writer.u8(SECTION.ALLOCS | SECTION.LENT);
    writer.u32(1);
    writer.address(0x1000);
    writer.u32(1);
    writer.address(0x2000);
    writer.u32(3);
    writer.whole(5);
    writer.u8(WAIT.ANSWER);
    writer.u32(42);
    /** @type {any[]} */
    const calls = [];
    const { buffer, length } = writer.give();
    createReader({ ref: number=>number, service: ()=>null }).read(buffer, call=>{
        calls.push({ ...callFields(call), lentCount: call.lentCount,
            lent: numbersOf(call) });
    }, length);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].t, 3);
    assert.equal(calls[0].m, 'UnlockRect');
    assert.deepEqual(calls[0].allocs, [0x1000]);
    assert.equal(calls[0].lentCount, 1);
    assert.deepEqual(calls[0].lent, [0x2000, 3, 5]);
    assert.equal(calls[0].wait, WAIT.ANSWER);
    assert.equal(calls[0].serial, 42);
});

test('a lend and an allocation past 4 GiB go at their whole addresses', ()=>{
    // Shared guest memory in a wide window lies past 4 GiB: a lend there was
    // sent at its low dword, and read from whatever the played side had there.
    const writer = writerOverRing();
    writer.u8(OP.LENT);
    writer.u32(1);
    writer.address(2 ** 33 + 0x4000);
    writer.u32(64);
    writer.whole(3);
    writer.u8(OP.CALL);
    writer.u32(1);
    writer.string('CreateBuffer');
    writer.u8(0);
    writer.u8(SECTION.ALLOCS);
    writer.u32(1);
    writer.address(2 ** 32 + 0x10000);
    writer.u8(WAIT.NONE);
    /** @type {any[]} */
    const calls = [];
    const { buffer, length } = writer.give();
    createReader({ ref: number=>number, service: ()=>null }).read(buffer, call=>{
        calls.push(call.op === OP.LENT ? numbersOf(call) : callFields(call).allocs);
    }, length);
    assert.deepEqual(calls, [[2 ** 33 + 0x4000, 64, 3], [2 ** 32 + 0x10000]]);
});

test('a structure from one place goes by its shape, flat while it holds numbers only', ()=>{
    const writer = writerOverRing();
    const site = createSite();
    const light = ()=>({ Type: 1, Diffuse: { r: 0.5, g: -0, b: NaN, a: 1 }, Range: 2 ** 40 });
    const values = [
        light(),
        light(),
        { ...light(), Range: 'far' },
        { ...light(), Extra: 3 },
        { Type: 1, Diffuse: { r: 1, g: 2, b: 3, a: 4 } },
        light(),
        { Type: 2, Diffuse: null, Range: 1 },
        light(),
    ];
    /** @type {number[]} */
    const sizes = [];
    for (const value of values)
    {
        const before = writer.size();
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('SetLight');
        writer.u8(1);
        writer.value(value, ()=>undefined, 0, site);
        writer.u8(0);
        writer.u8(WAIT.NONE);
        sizes.push(writer.size() - before);
    }
    /** @type {any[]} */
    const read = [];
    const { buffer, length } = writer.give();
    createReader({ ref: number=>number, service: ()=>null }).read(buffer, call=>{
        read.push(/** @type {any[]} */ (call.a)[0]);
    }, length);
    assert.equal(read.length, values.length);
    for (const [index, value] of values.entries())
    {
        assert.deepEqual(read[index], value, `value ${index}`);
    }
    assert.ok(Object.is(read[1].Diffuse.g, -0));
    assert.ok(sizes[1] < sizes[0], 'the second goes flat, without its keys');
    assert.ok(sizes[7] <= sizes[1] + 8, 'and flat again once the place is given its shape back');
});

test('a flat structure whose member changes shape under the same keys reads back as it went', ()=>{
    // A message whose keys stay while one of its structures gains a member: the
    // played side's figures as a frame adds a count. Sent flat after that with
    // the shape it had when it was flat, it read the member by its old shape,
    // and what followed it in the record as values of no kind.
    const writer = writerOverRing();
    const site = createSite();
    const values = [
        { times: { replay: 1, read: 2 }, count: 3 },
        { times: { replay: 1, read: 2, back: 4 }, count: 5 },
        { times: { replay: 6, read: 7, back: 8 }, count: 9 },
        { times: { replay: 10, read: 11, back: 12 }, count: 13 },
        { times: { replay: 14 }, count: 15 },
        { times: { replay: 16 }, count: 17 },
    ];
    for (const value of values)
    {
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('presented');
        writer.u8(2);
        writer.value(value, ()=>undefined, 0, site);
        writer.value('after', ()=>undefined);
        writer.u8(0);
        writer.u8(WAIT.NONE);
    }
    /** @type {any[][]} */
    const read = [];
    const { buffer, length } = writer.give();
    createReader({ ref: number=>number, service: ()=>null }).read(buffer, call=>{
        read.push([.../** @type {any[]} */ (call.a)]);
    }, length);
    assert.deepEqual(read, values.map(value=>[value, 'after']));
});

/** A seeded generator. @param {number} seed */
function seeded(seed){
    let s = seed >>> 0;
    return (/** @type {number} */ n)=>{
        s = (Math.imul(s, 1103515245) + 12345) >>> 0;
        return (s >>> 8) % n;
    };
}

/**
 * Seeded batches of every kind of record, written through the writer as the
 * recording writes them, each with the calls the reader must give for it.
 *
 * @param {number} seed
 * @returns {{ batches: { buffer: ArrayBuffer, length: number }[], expected: any[][] }}
 */
function seededBatches(seed){
    const pick = seeded(seed);
    const writer = writerOverRing();
    const objects = [{ device: 1 }, { device: 2 }, { device: 3 }];
    /** @param {object} value */
    const refOf = value=>{
        const index = objects.indexOf(/** @type {any} */ (value));
        return index < 0 ? undefined : index + 10;
    };
    /** @param {any} value @returns {any} */
    const asRead = value=>{
        if (value === null || typeof value !== 'object' || ArrayBuffer.isView(value))
        {
            return value;
        }
        const ref = refOf(value);
        if (ref !== undefined)
        {
            return { ref };
        }
        return Array.isArray(value) ? value.map(asRead)
            : Object.fromEntries(Object.entries(value).map(([key, one])=>[key, asRead(one)]));
    };
    const names = ['DrawPrimitive', 'SetRenderState', 'Lock', 'Unlock', 'SetLight', 'commands',
        'Present', 'SetViewport'];
    const sites = names.map(()=>[createSite(), createSite(), createSite(), createSite()]);
    const number = ()=>[pick(256), -pick(1 << 30), 0x7fffffff, 0xffffffff, pick(1000) / 8, -0,
        NaN, 2 ** 40][pick(8)];
    const typed = ()=>{
        const types = [Uint8Array, Int8Array, Uint16Array, Int16Array, Uint32Array, Int32Array,
            Float32Array, Float64Array, Uint8ClampedArray];
        const Type = types[pick(types.length)];
        const array = new Type(pick(40));
        for (let index = 0; index < array.length; index++)
        {
            array[index] = pick(200) - 50;
        }
        return array;
    };
    /** @param {number} depth @returns {any} */
    const anyValue = depth=>{
        switch (pick(depth > 2 ? 9 : 14))
        {
            case 0: return number();
            case 1: return pick(1 << 20);
            case 2: return [undefined, null, true, false][pick(4)];
            case 3: return `text ${pick(12)}`;
            case 4: return typed();
            case 5: return objects[pick(3)];
            case 6: return pick(100) - 50;
            case 7: return number();
            case 8: return names[pick(names.length)];
            case 9: return Array.from({ length: pick(5) }, ()=>anyValue(depth + 1));
            case 10: return { x: number(), y: number(), w: pick(64), h: pick(64) };
            case 11: return { Diffuse: { r: number(), g: number(), b: number(), a: 1 },
                Range: number(), Type: pick(3) };
            // The same keys, a member that gains and loses one of its own.
            case 12: return { times: pick(2) === 0 ? { replay: number(), read: number() }
                : { replay: number(), read: number(), back: number() }, count: pick(9) };
            default: return { name: `text ${pick(12)}`, inner: anyValue(depth + 1),
                count: pick(9) };
        }
    };
    /** @type {{ buffer: ArrayBuffer, length: number }[]} */
    const batches = [];
    /** @type {any[][]} */
    const expected = [];
    for (let batch = 0; batch < 12; batch++)
    {
        /** @type {any[]} */
        const calls = [];
        const records = 1 + pick(60);
        for (let index = 0; index < records; index++)
        {
            const kind = pick(10);
            if (kind <= 1)
            {
                const lent = Array.from({ length: pick(4) },
                    ()=>({ address: pick(1 << 24), length: pick(1 << 16),
                        slot: pick(8) * 2 ** 29 + pick(8) }));
                writer.u8(OP.LENT);
                writer.u32(lent.length);
                for (const one of lent)
                {
                    writer.address(one.address);
                    writer.u32(one.length);
                    writer.whole(one.slot);
                }
                calls.push({ op: OP.LENT, t: 0, lent });
                continue;
            }
            const t = pick(40);
            const which = pick(names.length);
            if (kind === 2 || kind === 3)
            {
                const m = `Property${pick(4)}`;
                writer.u8(kind === 2 ? OP.SET : OP.GET);
                writer.u32(t);
                writer.string(m);
                if (kind === 3)
                {
                    calls.push({ op: OP.GET, t, m });
                    continue;
                }
                const v = anyValue(1);
                writer.value(v, refOf);
                calls.push({ op: OP.SET, t, m, v: asRead(v) });
                continue;
            }
            const m = names[which];
            const a = Array.from({ length: pick(5) }, ()=>anyValue(0));
            writer.u8(OP.CALL);
            writer.u32(t);
            writer.string(m);
            writer.u8(a.length);
            a.forEach((one, place)=>writer.value(one, refOf, 0, sites[which][place]));
            /** @type {any} */
            const call = { op: OP.CALL, t, m, a: a.map(asRead) };
            const sections = pick(4) | (pick(2) === 0 ? SECTION.LENT : 0)
                | (pick(4) === 0 ? SECTION.REFUSED : 0);
            writer.u8(sections);
            call.refused = (sections & SECTION.REFUSED) !== 0 || undefined;
            if (sections & SECTION.ALLOCS)
            {
                call.allocs = Array.from({ length: pick(3) }, ()=>pick(1 << 24));
                writer.u32(call.allocs.length);
                for (const one of call.allocs)
                {
                    writer.address(one);
                }
            }
            if (sections & SECTION.REPLIES)
            {
                const replies = Array.from({ length: pick(3) }, ()=>anyValue(1));
                writer.u32(replies.length);
                for (const one of replies)
                {
                    writer.value(one, refOf);
                }
                call.replies = replies.map(asRead);
            }
            if (sections & SECTION.LENT)
            {
                call.lent = Array.from({ length: 1 + pick(3) },
                    ()=>({ address: pick(1 << 24), length: pick(1 << 16),
                        slot: pick(8) * 2 ** 29 + pick(8) }));
                writer.u32(call.lent.length);
                for (const one of call.lent)
                {
                    writer.address(one.address);
                    writer.u32(one.length);
                    writer.whole(one.slot);
                }
            }
            call.wait = pick(3);
            writer.u8(call.wait);
            if (call.wait === WAIT.ANSWER)
            {
                call.serial = pick(1 << 30);
                writer.u32(call.serial);
            }
            calls.push(call);
        }
        batches.push(writer.give());
        expected.push(calls);
    }
    return { batches, expected };
}

/**
 * A call as plain values, to compare: the fields it holds, a typed array as
 * its kind and elements, NaN and negative zero by name.
 *
 * @param {any} value @returns {any}
 */
function plain(value){
    if (value !== null && typeof value === 'object' && typeof value.lentCount === 'number')
    {
        return plain(callFields(value));
    }
    if (ArrayBuffer.isView(value))
    {
        return { kind: value.constructor.name, elements: [.../** @type {any} */ (value)] };
    }
    if (Array.isArray(value))
    {
        return value.map(plain);
    }
    if (value !== null && typeof value === 'object')
    {
        return Object.fromEntries(Object.entries(value)
            .filter(([, one])=>one !== undefined).map(([key, one])=>[key, plain(one)]));
    }
    return Number.isNaN(value) ? 'NaN' : Object.is(value, -0) ? '-0' : value;
}

test('seeded batches of every record and value read back as they were written', ()=>{
    for (let seed = 1; seed <= 40; seed++)
    {
        const { batches, expected } = seededBatches(seed);
        const reader = createReader({ ref: number=>({ ref: number }), service: ()=>'service' });
        batches.forEach(({ buffer, length }, index)=>{
            /** @type {any[]} */
            const calls = [];
            reader.read(buffer, call=>{
                calls.push(plain(call));
            }, length);
            assert.deepEqual(calls, plain(expected[index]), `seed ${seed}, batch ${index}`);
        });
    }
});

test('a batch read while another is being read leaves the outer one where it was', ()=>{
    const { batches, expected } = seededBatches(7);
    const reader = createReader({ ref: number=>({ ref: number }), service: ()=>'service' });
    reader.read(batches[0].buffer, ()=>{}, batches[0].length);
    // What the inner batch holds names no string or shape, which the outer
    // one's table would then not match.
    const writer = writerOverRing();
    writer.u8(OP.LENT);
    writer.u32(1);
    writer.address(0x4000);
    writer.u32(5);
    writer.whole(1);
    writer.u8(OP.LENT);
    writer.u32(1);
    writer.address(0x8000);
    writer.u32(64);
    writer.whole(2);
    const nested = writer.give();
    /** @type {any[]} */
    const outer = [];
    /** @type {any[]} */
    const inner = [];
    reader.read(batches[1].buffer, call=>{
        const before = plain(call);
        // Under every record of the outer batch, its lends among them: the
        // record is what it was once the inner batch is read.
        if (inner.length < 2 * 30)
        {
            reader.read(nested.buffer, one=>{
                inner.push(plain(one));
            }, nested.length);
        }
        assert.deepEqual(plain(call), before, 'the outer record as it was');
        outer.push(before);
    }, batches[1].length);
    inner.length = 2;
    assert.deepEqual(outer, plain(expected[1]));
    assert.deepEqual(inner, [
        { op: OP.LENT, t: 0, lent: [{ address: 0x4000, length: 5, slot: 1 }] },
        { op: OP.LENT, t: 0, lent: [{ address: 0x8000, length: 64, slot: 2 }] },
    ]);
});

const NO_REF = ()=>undefined;

for (const [kind, member] of Object.entries({
    text: 'frame \u2603'.repeat(100),
    counters: Object.fromEntries(Array.from({ length: 64 }, (_, n)=>[`counter${n}`, n])),
}))
{
    test(`a repeated shape with ${kind} longer than one ring part`, async t=>{
        const run = await createMemory({ memory: { hot: 4 << 20 } });
        t.after(()=>run.close());
        const writer = writerOverRing({ capacity: 512, strings: 1, run });
        const reader = createReader({ ref: NO_REF, service: NO_REF, owned: true });
        const site = createSite();
        for (const value of [{ member, end: 1 }, { member, end: 2 }, { member, changed: 3 }])
        {
            writer.value(value, NO_REF, 0, site);
            const { buffer, length } = writer.give();
            assert.deepEqual(reader.value(buffer, length), value);
        }
    });
}

/**
 * A value written by a writer of `options` and read back, and its bytes.
 *
 * @param {any} value @param {Parameters<typeof writerOverRing>[0]} [options]
 */
const oneValue = (value, options)=>{
    const writer = writerOverRing(options);
    writer.value(value, NO_REF);
    const { buffer, length } = writer.give();
    return { read: createReader({ ref: NO_REF, service: NO_REF }).value(buffer, length), length };
};

test('a long text, or one of thousands, is sent whole each time and kept on neither side', ()=>{
    const writer = writerOverRing();
    const reader = createReader({ ref: NO_REF, service: NO_REF, owned: true });
    const sent = (/** @type {string} */ text)=>{
        writer.value(text, NO_REF);
        const { buffer, length } = writer.give();
        assert.equal(reader.value(buffer, length), text);
        return length;
    };
    const shader = 'void main() { gl_Position = gl_Vertex; }'.repeat(20);
    const whole = sent(shader);
    assert.equal(sent(shader), whole);
    const first = sent('GL_ARB_multitexture');
    assert.ok(sent('GL_ARB_multitexture') < first, 'a short one goes once');
    for (let n = 0; n < 5000; n++)
    {
        sent(`uniform${n}`);
    }
    const late = sent('one more');
    assert.equal(sent('one more'), late, 'the table is full');
    assert.ok(sent('GL_ARB_multitexture') < 16, 'and its texts are numbers still');
    // A call's name is a number for good, whatever the table holds.
    assert.ok(writer.string('glLater') >= 0);
    writer.give();
});

test('a guest span has the same wire layout as bytes across pages and ring parts', async t=>{
    const run = await createMemory({ memory: { hot: 4 << 20 } });
    t.after(()=>run.close());
    const memory = Uint8Array.from({ length: 0x5100 }, (_, i)=>i * 13 + 19);
    const guest = portOver(memory, {
        readBytes: ()=>assert.fail('the writer must not make an owned source copy'),
        window(at, n){
            assert.ok((at & 0xfff) + n <= 0x1000);
            return memory.subarray(at, at + n);
        },
    });
    for (const capacity of [512, 1 << 20])
    {
        for (const length of [0, 3, 5, 0x3037])
        {
            const start = 0xffd;
            const source = new GuestSpan(guest, start, length);
            const bytes = memory.subarray(start, start + length);
            const after = new Float64Array([1.5, 0.125]);
            const encoded = oneValue([{ pSysMem: source }, after, source, 42], { capacity, run });
            const expected = oneValue([{ pSysMem: bytes }, after, bytes, 42], { capacity, run });
            assert.deepEqual(encoded, expected);
        }
    }
});

test('a writer that numbers only so many strings writes the rest where they stand, every time,'
    + ' and they read back as written', ()=>{
    const long = 'a divergence that says something new every time it is said';
    const value = ['type', 'answer', long, 'type', long, { key: long, type: 'answer' }];
    const bounded = oneValue(value, { strings: 2 });
    assert.deepEqual(bounded.read, value);
    const numbered = oneValue(value);
    assert.deepEqual(numbered.read, value);
    assert.ok(bounded.length >= numbered.length + 2 * long.length,
        'past the bound the long text went whole each time it came');
});

test('maps and sets cross as what they are', ()=>{
    const value = { counts: new Map(/** @type {[any, any][]} */ ([[3, 'three'], ['x', [1, 2]]])),
        seen: new Set(['a', 7]) };
    const { read } = oneValue(value);
    assert.ok(read.counts instanceof Map && read.seen instanceof Set);
    assert.deepEqual([...read.counts], [[3, 'three'], ['x', [1, 2]]]);
    assert.deepEqual([...read.seen], ['a', 7]);
});

test('a batch read where it lies in shared memory, at an offset, gives its text copied out and its'
    + ' bytes in place', ()=>{
    // A browser decodes no view of shared memory: as one, the decoder refuses it here.
    const decode = TextDecoder.prototype.decode;
    TextDecoder.prototype.decode = function(/** @type {any} */ input, /** @type {any} */ options){
        if (input?.buffer instanceof SharedArrayBuffer)
        {
            throw new TypeError('a view of shared memory');
        }
        return decode.call(this, input, options);
    };
    try
    {
        const writer = writerOverRing();
        writer.value({ name: 'texture', texels: new Float32Array([1.5, 2.5]) }, NO_REF);
        const { buffer, length } = writer.give();
        const ring = new SharedArrayBuffer(4096);
        new Uint8Array(ring, 64, length).set(new Uint8Array(buffer, 0, length));
        const read = createReader({ ref: NO_REF, service: NO_REF }).value(ring, length, 64);
        assert.equal(read.name, 'texture');
        assert.equal(read.texels.buffer, ring, 'viewed where it lies');
        assert.deepEqual([...read.texels], [1.5, 2.5]);
        const owned = createReader({ ref: NO_REF, service: NO_REF, owned: true })
            .value(ring, length, 64);
        assert.notEqual(owned.texels.buffer, ring, 'or copied out, for a reader that keeps it');
        assert.deepEqual([...owned.texels], [1.5, 2.5]);
    }
    finally
    {
        TextDecoder.prototype.decode = decode;
    }
});

test('a ring run is read at the end of a memory of 4 GiB, whose length 32 bits do not hold', ()=>{
    const writer = writerOverRing();
    writer.u8(OP.CALL);
    writer.u32(0);
    writer.string('commands');
    writer.u8(2);
    writer.value(new BytePieces(Uint8Array.of(5, 6, 7, 8), Uint32Array.of(1, 4),
        Uint8Array.of(9), 1), ()=>undefined);
    writer.value('after', ()=>undefined);
    writer.u8(0);
    writer.u8(WAIT.NONE);
    const { buffer: given, length } = writer.give();
    const { buffer } = new WebAssembly.Memory({ initial: 0x10000, maximum: 0x10000, shared: true });
    const at = 2 ** 32 - 4096;
    new Uint8Array(buffer, at, length).set(new Uint8Array(given, 0, length));
    /** @type {any[]} */
    const read = [];
    createReader({ ref: number=>number, service: ()=>null }).read(buffer, call=>{
        const [pieces, after] = /** @type {any[]} */ (call.a);
        const { records, cuts, base, cutsAt } = pieces;
        read.push([...records.subarray(base + cuts[cutsAt], base + cuts[cutsAt + 1])], after);
    }, length, at);
    assert.deepEqual(read, [[6, 7, 8], 'after']);
});

test('a batch is read into one call of the reader\'s, its fields set again for every record, '
    + 'and its lends read where the batch lies', ()=>{
    // A call object per record, and an object per lend, were a measured share
    // of the graphics worker's garbage in a menu of Doom 3.
    const { batches } = seededBatches(7);
    const reader = createReader({ ref: number=>({ ref: number }), service: ()=>'service' });
    /** @type {Set<object>} */
    const calls = new Set();
    let lends = 0;
    let records = 0;
    for (const { buffer, length } of batches)
    {
        calls.clear();
        reader.read(buffer, call=>{
            records++;
            calls.add(call);
            if (call.op === OP.LENT)
            {
                assert.equal(call.batch?.buffer, buffer);
                lends += call.lentCount;
            }
        }, length);
        assert.equal(calls.size, 1, 'one call for every record of a batch');
    }
    assert.ok(records > batches.length, 'batches of many records');
    assert.ok(lends > 0);
});

test('nested reads borrow their own lend bytes, released even when a reader stops or throws', ()=>{
    const reader = createReader({ ref: NO_REF, service: NO_REF });
    const writer = writerOverRing();
    const count = 33;
    writer.u8(OP.LENT);
    writer.u32(count);
    /** @type {number[]} */
    const expected = [];
    for (let index = 0; index < count; index++)
    {
        const address = 2 ** 34 + index;
        const slot = 2 ** 48 + index;
        writer.address(address);
        writer.u32(index + 1);
        writer.whole(slot);
        expected.push(address, index + 1, slot);
    }
    const { buffer, length } = writer.give();
    const other = new SharedArrayBuffer(length + 16);
    new Uint8Array(other, 16).set(new Uint8Array(buffer, 0, length));
    /** @type {any} */
    let escaped;
    reader.read(buffer, outer=>{
        assert.equal(outer.batch?.buffer, buffer);
        assert.throws(()=>reader.read(other, inner=>{
            escaped = inner;
            assert.equal(inner.batch?.buffer, other);
            assert.deepEqual(numbersOf(inner), expected);
            throw new Error('stop');
        }, length, 16), /stop/);
        assert.throws(()=>numbersOf(escaped), /outside their batch/);
        assert.deepEqual(numbersOf(outer), expected);
        escaped = outer;
        return false;
    }, length);
    assert.throws(()=>numbersOf(escaped), /outside their batch/);
    assert.throws(()=>reader.read(buffer, ()=>assert.fail('short batch'), length - 1),
        /past their batch/);
    reader.read(buffer, call=>{
        assert.deepEqual(numbersOf(call), expected);
    }, length);
});

test('a call\'s arguments and its services\' answers are read into one list a count, and a'
    + ' reading within a call keeps the outer call\'s as read', ()=>{
    /** @param {number[]} numbers */
    const batchOf = numbers=>{
        const writer = writerOverRing();
        for (const number of numbers)
        {
            writer.u8(OP.CALL);
            writer.u32(0);
            writer.string('Method');
            writer.u8(2);
            writer.value(number, ()=>undefined);
            writer.value(number + 1, ()=>undefined);
            writer.u8(SECTION.REPLIES);
            writer.u32(2);
            writer.value(-number, ()=>undefined);
            writer.value(`${number}`, ()=>undefined);
            writer.u8(WAIT.NONE);
        }
        return writer.give();
    };
    const outer = batchOf([1, 3, 5]);
    const inner = batchOf([100]);
    const reader = createReader({ ref: number=>number, service: ()=>null });
    /** @type {Set<unknown>} */
    const lists = new Set();
    /** @type {any[][]} */
    const seen = [];
    const all = (/** @type {any} */ call)=>[...call.a, ...call.replies];
    reader.read(outer.buffer, call=>{
        const args = /** @type {any[]} */ (call.a);
        lists.add(args).add(call.replies);
        if (args[0] === 3)
        {
            reader.read(inner.buffer, nested=>void seen.push(all(nested)), inner.length);
        }
        seen.push(all(call));
    }, outer.length);
    // One made at every record was the played side's garbage.
    assert.equal(lists.size, 2);
    assert.deepEqual(seen, [[1, 2, -1, '1'], [100, 101, -100, '100'], [3, 4, -3, '3'],
        [5, 6, -5, '5']]);
});

test('a ring run\'s pieces read back as they went, read where they lie through one pieces a'
    + ' reading and its batch\'s one view of words', ()=>{
    const writer = writerOverRing();
    /** @type {number[][][]} */
    const sent = [];
    for (let run = 0; run < 3; run++)
    {
        // Records of a run, cut out of the middle of a larger source with gaps between.
        const source = Uint8Array.from({ length: 64 }, (_, k)=>k + run * 64);
        const cuts = Uint32Array.of(0, 0, 4, 12, 20, 21, 40, 64);
        const marks = Uint8Array.of(9, 1, 2, 3);
        const pieces = new BytePieces(source, cuts, marks, 3);
        pieces.cutsAt = 2;
        pieces.marksAt = 1;
        sent.push([[...source.subarray(4, 12)], [...source.subarray(20, 21)],
            [...source.subarray(40, 64)], [1, 2, 3]]);
        writer.u8(OP.CALL);
        writer.u32(0);
        writer.string('commands');
        writer.u8(2);
        writer.value(pieces, ()=>undefined);
        writer.value(null, ()=>undefined);
        writer.u8(0);
        writer.u8(WAIT.NONE);
    }
    const { buffer, length } = writer.give();
    /** @type {Set<unknown>} */
    const objects = new Set();
    /** @type {Set<unknown>} */
    const words = new Set();
    /** @type {number[][][]} */
    const read = [];
    createReader({ ref: number=>number, service: ()=>null }).read(buffer, call=>{
        const pieces = /** @type {BytePieces} */ (/** @type {any[]} */ (call.a)[0]);
        objects.add(pieces);
        words.add(pieces.cuts);
        const { records, cuts, marks, base, cutsAt, marksAt, count } = pieces;
        const bytes = /** @type {Uint8Array} */ (records);
        /** @type {number[][]} */
        const got = [];
        for (let k = 0; k < count; k++)
        {
            got.push([...bytes.subarray(base + cuts[cutsAt + k * 2],
                base + cuts[cutsAt + k * 2 + 1])]);
        }
        got.push([...marks.subarray(marksAt, marksAt + count)]);
        read.push(got);
    }, length);
    assert.deepEqual(read, sent);
    // Three views and the pieces a run were the played side's garbage at every ring run.
    assert.equal(objects.size, 1);
    assert.equal(words.size, 1);
});

test('a run\'s list of objects is read into the reading\'s one list, an answer\'s into its own',
    ()=>{
        const writer = writerOverRing();
        const refOf = (/** @type {any} */ value)=>value?.number;
        for (const run of [[{ number: 3 }, null, { number: 4 }], [{ number: 5 }],
            [{ number: 6 }, { number: 7 }]])
        {
            writer.u8(OP.CALL);
            writer.u32(0);
            writer.string('commands');
            writer.u8(2);
            writer.value(7, refOf);
            writer.list(run, refOf);
            writer.u8(0);
            writer.u8(WAIT.NONE);
        }
        const { buffer, length } = writer.give();
        /** @type {any[][]} */
        const lists = [];
        /** @type {any[]} */
        const seen = [];
        createReader({ ref: number=>({ ref: number }), service: ()=>null }).read(buffer, call=>{
            const list = /** @type {any[]} */ (call.a)[1];
            lists.push(list);
            seen.push(list.map((/** @type {any} */ one)=>one?.ref ?? null));
        }, length);
        assert.deepEqual(seen, [[3, null, 4], [5], [6, 7]],
            'each run\'s objects, as many as it named');
        assert.equal(lists[0], lists[2], 'one list, read into again by the next run about as'
            + ' long');

        const answer = writerOverRing();
        answer.list([{ number: 9 }], refOf);
        const given = answer.give();
        const owned = createReader({ ref: number=>({ ref: number }), service: ()=>null,
            owned: true });
        const first = owned.value(given.buffer, given.length);
        assert.deepEqual(first.map((/** @type {any} */ one)=>one.ref), [9]);
        assert.notEqual(first, owned.value(given.buffer, given.length), 'a list of its own');
    });

test('a list reads back as given, of numbered objects or with anything else among them', ()=>{
    const service = { service: true };
    const refOf = (/** @type {any} */ value)=>(value === service ? SERVICE_REF : value?.number);
    // Object 0 and a null are told apart; the long one goes over many parts of a batch.
    const lists = [[], [null], [{ number: 0 }, null, { number: 0xfffffffe }],
        [{ number: 1 }, 5, { number: 2 }], [{ number: 1 }, undefined], [{ number: 3 }, service],
        [{ number: 3 }, { plain: 1 }], Array.from({ length: 30000 }, (_, at)=>(at % 7 === 0
            ? null : { number: at }))];
    for (const [at, list] of lists.entries())
    {
        const writer = writerOverRing({ capacity: 4 << 20 });
        writer.list(list, refOf);
        writer.value('after', refOf);
        const { buffer, length } = writer.give();
        /** @type {any[]} */
        const read = [];
        const reader = createReader({ ref: number=>({ number }), service: ()=>service,
            owned: true });
        read.push(reader.value(buffer, length));
        assert.deepEqual(read[0], list, `list ${at}`);
    }
});

test('a command run reads its records between two offsets in the batch', ()=>{
    const writer = writerOverRing();
    const ref = (/** @type {number} */ n)=>n;
    for (const n of [10, 20])
    {
        writer.u8(OP.CALL);
        writer.u32(n);
        writer.string('commands');
        writer.u8(2);
        writer.value(Uint8Array.of(n, 2, 3, 4), ()=>undefined);
        writer.list([n], ()=>undefined);
        writer.u8(0);
        writer.u8(WAIT.NONE);
    }
    const { buffer, length } = writer.give();
    const start = 80;
    const memory = new SharedArrayBuffer(start + length + 8);
    new Uint8Array(memory).set(new Uint8Array(buffer, 0, length), start);
    const options = { ref, service: ()=>null, run: 'commands' };
    const seen = new Set();
    let end = start;
    createReader(options).read(memory, call=>{
        const [bytes, list, from, to] = /** @type {any[]} */ (call.a);
        assert.equal(bytes.byteLength, memory.byteLength);
        assert.ok(from >= end && to <= start + length);
        assert.deepEqual([...bytes.subarray(from, to)], [call.t, 2, 3, 4]);
        assert.deepEqual(list, [call.t]);
        seen.add(bytes);
        end = to;
    }, length, start);
    assert.equal(seen.size, 1);
    assert.throws(()=>createReader(options).read(memory, ()=>{}, end - start - 1, start),
        /past the end of its batch/);
    createReader({ ...options, owned: true }).read(memory, call=>{
        assert.equal(call.a?.length, 2);
        assert.equal(call.a?.[0].length, 4);
        assert.notEqual(call.a?.[0].buffer, memory);
    }, length, start);
    new Uint8Array(memory)[start + length - 1] = WAIT.PACED;
    assert.throws(()=>createReader(options).read(memory, ()=>{}, length, start),
        /cannot keep its batch/);
});

test('batches of one memory are read with nothing made for each, a nested reading apart, and a'
    + ' record cut short is refused', async()=>{
    const memory = new SharedArrayBuffer(0x10000);
    const writer = writerOverRing();
    const calls = (/** @type {number} */ count)=>{
        for (let n = 0; n < count; n++)
        {
            writer.u8(OP.CALL);
            writer.u32(n);
            writer.string('glMapBufferARB');
            writer.u8(2);
            writer.value(7, ()=>undefined);
            writer.value(n, ()=>undefined);
            writer.u8(SECTION.ALLOCS);
            writer.u32(1);
            writer.address(0x1000 + n);
            writer.u8(WAIT.NONE);
        }
        const { buffer: given, length: size } = writer.give();
        return { buffer: given.slice(0, size), length: size };
    };
    // The first names the method; the batches after it name it by its number.
    const naming = calls(1);
    const { buffer, length } = calls(4);
    const starts = [0x100, 0x4000, 0x8008];
    for (const start of starts)
    {
        new Uint8Array(memory).set(new Uint8Array(buffer, 0, length), start);
    }
    let sum = 0;
    const readerNow = ()=>{
        const made = createReader({ ref: number=>number, service: ()=>null });
        made.read(naming.buffer, ()=>{}, naming.length);
        return made;
    };
    const reader = readerNow();
    const count = (/** @type {any} */ call)=>{
        sum += call.t + call.a[1] + allocationAt(call, 0) - 0x1000;
    };
    reader.read(memory, call=>{
        const before = [call.t, call.a?.[1], allocationAt(call, 0)];
        reader.read(new Uint8Array(memory).slice(0x4000, 0x4000 + length).buffer, count, length);
        assert.deepEqual([call.t, call.a?.[1], allocationAt(call, 0)], before);
    }, length, starts[0]);
    assert.equal(sum, 4 * 18);
    const batches = ()=>{
        for (let n = 0; n < 3000; n++)
        {
            reader.read(memory, count, length, starts[n % 3]);
        }
    };
    batches();
    batches();
    // Two views a batch and what the reading before held: 560 KB here.
    const made = await bytesAllocatedBy(batches, { windows: 5 });
    assert.ok(made < 65536, `${made} bytes for 3000 batches`);
    for (let cut = 1; cut < length; cut++)
    {
        const whole = readerNow();
        let read = 0;
        try
        {
            whole.read(memory, ()=>{
                read++;
            }, cut, starts[0]);
        }
        catch (e){
            assert.ok(e instanceof RangeError, `cut at ${cut}: ${e}`);
            continue;
        }
        assert.ok(read < 4, `cut at ${cut}`);
    }
});
