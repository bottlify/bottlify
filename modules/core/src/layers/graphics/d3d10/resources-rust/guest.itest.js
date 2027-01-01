/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { bufferReaching, createMemory } from '@bottlify/cellar';
import { PARTS, sourceDigest } from '../../../../../scripts/build-rust-bytes.mjs';
import { seamIn } from '../../seam/d3d10-wide.fixture.js';
import { ID3D10BUFFER_SLOTS, ID3D10DEVICE1_SLOTS, ID3D10TEXTURE_SLOTS,
    IDXGISURFACE1_SLOTS } from '../../seam/d3d10.js';
import { ID3D11DEVICE1_SLOTS, ID3D11DEVICECONTEXT1_SLOTS,
    ID3D11RESOURCEDESC_SLOTS } from '../../seam/d3d11.js';
import { OUT, asked, made, placed, processAt } from '../../seam/wide.fixture.js';
import { E_INVALIDARG, IID } from '../constants.js';
import { SOURCE_SHA256 } from './resources.bytes.js';
import { createResources } from './resources.js';

const HIGH = 2 ** 32;
const ROOM = 4096;
const SLOTS = 8;
const ARG = E_INVALIDARG | 0;
/** @typedef {import('@bottlify/cellar').MemoryHandle} Run */
/** @typedef {import('../../seam/wide.fixture.js').WideInterface['slots']} Slots */
/** @typedef {ReturnType<typeof setup>} Side */
/** @param {number} at @param {number} n @returns {[number, number, number]} */
const span = (at, n)=>[at >>> 0, Math.floor(at / HIGH), n];

/** @param {Run} run @param {number} pool @param {number} output @param {number} api
 * @param {4 | 8} pointerSize @param {number} guestPool */
function setup(run, pool, output, api, pointerSize, guestPool){
    const owner = createResources(run, { slots: SLOTS, pool, size: ROOM, api, pointerSize,
        guestPool, level: api === 10 ? 0xa000 : 0xb000 });
    const r = owner.word;
    assert.equal(owner.pointerBytes, pointerSize);
    assert.equal(owner.api.pointer_bytes(r), pointerSize);
    /** @param {number} at @param {number} n */
    const bytes = (at, n)=>new Uint8Array(bufferReaching(run.memory, at + n), at, n);
    const guard = bytes(output - 1, 66);
    const areas = [bytes(r * 4, owner.bytes), bytes(pool, ROOM), bytes(output - 1, 512)];
    const desc = output + 128;
    /** @param {number} dim @param {number[]} words @param {number} [offset] */
    function make(dim, words, offset = 0){
        const n = words.length * 4;
        bytes(desc, n).set(new Uint8Array(Uint32Array.from(words).buffer));
        assert.equal(owner.descBytes(dim), n);
        assert.equal(owner.create(dim, ...span(desc, n), offset, ROOM - offset), 0);
        return owner.lastId();
    }
    /** @param {number} status @param {() => number} call */
    function unchanged(status, call){
        const before = areas.map(area=>area.slice());
        for (let i = 0; i < 2; i++)
        {
            assert.equal(call(), status);
            areas.forEach((area, j)=>assert.deepEqual(area, before[j]));
        }
    }
    /** @param {number} at */
    const word = at=>new DataView(bytes(at, 4).buffer, at, 4).getUint32(0, true);
    // cold: one set of guarded spans for this owner.
    return { owner, pool, output, api, pointerSize, guest: guestPool || pool, guard,
        bytes, make, unchanged, word };
}

/** @param {Side} side @param {import('../../seam/wide.fixture.js').WideProcess} process
 * @param {number} dim @param {number[]} words */
function seeded(side, process, dim, words){
    const { owner, output, bytes, pointerSize, word, unchanged } = side;
    const { api, word: r } = owner;
    const desc = output + 128;
    const table = output + 179;
    const record = output + 201;
    const source = output + 241;
    const shape = span(desc, words.length * 4);
    bytes(desc, shape[2]).set(new Uint8Array(Uint32Array.from(words).buffer));
    const row = dim === 1 ? 64 : 32;
    const slice = dim >= 3 ? 128 : row;
    const size = dim === 4 ? slice * 2 : slice;
    const address = process.base + 1024;
    const pointer = span(address, size).slice(0, pointerSize / 4);
    const raw = placed(process, [...pointer, row, slice]);
    const pixels = Uint8Array.from({ length: size }, (_, i)=>(31 * i + dim) & 255);
    process.memory.guest.setBytes(address, pixels);
    const stride = api.initial_bytes(r);
    bytes(table, stride).set(process.memory.readMemory(raw, stride));
    assert.equal(api.initial_requests(r, dim, ...shape, ...span(table, stride), 1,
        ...span(record, 20)), 0);
    assert.deepEqual([word(record), word(record + 4), word(record + 8)], span(address, size));
    // Both fixtures grant the same initial bytes at different addresses.
    bytes(source, size).set(pixels);
    const create = ()=>owner.create(dim, ...shape, 0, size, ...span(record, 20), 1);
    bytes(record, 12).set(new Uint8Array(Uint32Array.from(span(source, size - 1)).buffer));
    unchanged(6, create);
    bytes(record, 12).set(new Uint8Array(Uint32Array.from(span(source, size)).buffer));
    assert.equal(create(), 0);
    assert.deepEqual(bytes(side.pool, size), pixels);
    return raw;
}

/** @param {Side} side */
function compare(side){
    const { owner, api, pool, output, pointerSize, guest, guard, unchanged, word } = side;
    const process = processAt(pointerSize, pointerSize === 4 ? 0x90000000 : HIGH + 0x20000000);
    const { memory, allocate, call } = process;
    const port = memory.guest;
    const deviceAt = allocate(8);
    const contextAt = allocate(8);
    const eleven = api === 11;
    const out = process.base + 101;
    /** @param {Slots} slots @param {string} name */
    const slot = (slots, name)=>
        3 + slots.findIndex(([method])=>method === name);
    try
    {
        const { libraries } = seamIn(process);
        const entry = eleven ? libraries['D3D11.dll'] : libraries['D3D10.dll'];
        const create = /** @type {Record<string, { handler: (args: number[]) => number }>} */
            (/** @type {unknown} */ (entry))[`D3D${api}CreateDevice`];
        assert.equal(create.handler(eleven ? [0, 1, 0, 0, 0, 0, 7, deviceAt, 0, contextAt]
            : [0, 0, 0, 0, 29, deviceAt]), 0);
        const device = asked(process, port.ptr(deviceAt),
            eleven ? IID.ID3D11Device1 : IID.ID3D10Device1);
        const context = eleven
            ? asked(process, port.ptr(contextAt), IID.ID3D11DeviceContext1) : 0;
        const tail = [3, 0, 0x30000, 0];
        const shapes = [[64, ...tail, ...(eleven ? [0] : [])], [8, 1, 1, 28, ...tail],
            [8, 4, 1, 1, 28, 1, 0, ...tail], [8, 4, 2, 1, 28, ...tail]];
        for (const [i, words] of shapes.entries())
        {
            const dim = i + 1;
            const data = seeded(side, process, dim, words);
            const id = owner.lastId();
            const method = i ? `CreateTexture${i}D` : 'CreateBuffer';
            const object = made(process, eleven ? ID3D11DEVICE1_SLOTS : ID3D10DEVICE1_SLOTS,
                device, method, placed(process, words), data, OUT);
            const ten = i ? ID3D10TEXTURE_SLOTS : ID3D10BUFFER_SLOTS;
            const native = eleven ? ID3D11RESOURCEDESC_SLOTS : ten;
            port.setBytes(out - 1, guard.fill(0x75));
            call(object, slot(native, 'GetDesc'), [out]);
            const describe = (n = words.length * 4)=>
                owner.describe(id, 0, 0, ...span(output, n));
            unchanged(4, ()=>describe(words.length * 4 - 1));
            assert.equal(describe(), 0);
            assert.deepEqual(guard, memory.readMemory(out - 1, guard.length));
            assert.equal(owner.describe(id, 1, 0, ...span(output, owner.layoutBytes)), 0);
            assert.deepEqual([word(output), word(output + 4)], span(pool, 0).slice(0, 2));
            const length = word(output + 8);
            for (const face of dim === 3 ? [api, 1] : [api])
            {
                const rect = face === 1;
                const slots = rect ? IDXGISURFACE1_SLOTS
                    : eleven ? ID3D11DEVICECONTEXT1_SLOTS : ten;
                const target = rect ? asked(process, object, IID.IDXGISurface1)
                    : eleven ? context : object;
                port.setBytes(out - 1, guard.fill(0x43));
                call(rect ? target : object, slot(rect ? slots : native, 'GetDesc'), [out]);
                const lengthDesc = rect ? 20 : words.length * 4;
                /** @param {number} n */
                const query = n=>
                    owner.api.guest_desc(owner.word, id, face, ...span(output, n));
                unchanged(4, ()=>query(lengthDesc - 1));
                assert.equal(query(lengthDesc + 8), 0);
                assert.deepEqual(guard, memory.readMemory(out - 1, guard.length));
                const size = rect ? pointerSize * 2
                    : pointerSize + (eleven ? 8 : Math.max(0, dim - 2) * 4);
                assert.equal(owner.mappedBytes(face, dim), size);
                const ptr = out + (rect ? pointerSize : 0);
                const args = rect ? [] : eleven ? [object, 0] : i ? [0] : [];
                /** @param {number} mode @param {number} at */
                const reference = (mode, at)=>call(target, slot(slots, 'Map'),
                    rect ? [at, mode] : [...args, mode, 0, at]) | 0;
                /** @param {number} mode @param {number} n */
                const map = (mode, n, at = output)=>
                    owner.map(id, 0, mode, 0, ...span(at, n), 0, 0, face);
                const unmap = ()=>call(target, slot(slots, 'Unmap'), args);
                const nil = reference(3, 0);
                assert.equal(map(3, 0, 0), nil);
                if (face === 10)
                {
                    assert.equal(nil, 0);
                    unmap();
                    assert.equal(owner.unmap(id, 0), 0);
                }
                else
                {
                    assert.equal(nil, ARG);
                }
                for (const n of [size, size + 17])
                {
                    port.setBytes(out - 1, guard.fill(0xb7));
                    unchanged(4, ()=>map(3, size - 1));
                    const hr = reference(3, out);
                    assert.equal(hr, 0);
                    assert.equal(map(3, n), hr);
                    const js = port.ptr(ptr);
                    assert.ok(js > 0);
                    assert.equal(word(output + ptr - out), guest >>> 0);
                    if (pointerSize === 8)
                    {
                        assert.equal(word(output + ptr - out + 4), Math.floor(guest / HIGH));
                    }
                    // Normalize only the allocator's choice of address.
                    port.setPtr(ptr, guest);
                    assert.deepEqual(guard, memory.readMemory(out - 1, guard.length));
                    assert.deepEqual(side.bytes(pool, length), memory.readMemory(js, length));
                    side.bytes(pool, length)[length - 1] = n;
                    port.setBytes(js + length - 1, Uint8Array.of(n));
                    unmap();
                    unchanged(4, ()=>owner.unmap(id, 0, ...span(output, 39)));
                    assert.equal(owner.unmap(id, 0, ...span(output, 40)), 0);
                    assert.deepEqual([word(output), word(output + 4), word(output + 8)],
                        span(pool, length));
                    assert.ok(guard.subarray(41).every(v=>v === 0xb7));
                }
                port.setBytes(out - 1, guard.fill(0x83));
                assert.equal(map(0, size), reference(0, out));
                assert.deepEqual(guard, memory.readMemory(out - 1, guard.length));
                assert.equal(owner.mapped(id, 0), 0);
                if (rect)
                {
                    call(target, 2, []);
                }
            }
            guard.fill(0x5b);
            unchanged(4, ()=>owner.shareKey(id, 0, ...span(output, pointerSize - 1)));
            assert.equal(owner.shareKey(id, 0, ...span(output, 32)), 0);
            assert.deepEqual(guard.subarray(1, pointerSize + 1), new Uint8Array(pointerSize));
            assert.ok(guard.subarray(pointerSize + 1).every(v=>v === 0x5b));
            call(object, 2, []);
            assert.equal(owner.reference(id, 2), 0);
        }
    }
    finally
    {
        process.end();
    }
}

/** @param {Side} side */
function otherPointers(side){
    const { owner, api, output, guest, guard, make, unchanged, word, pointerSize } = side;
    const r = owner.word;
    unchanged(ARG, ()=>owner.api.guest_abi(r, 4, 0));
    const key = make(3, [2, 2, 1, 1, 28, 1, 0, 0, 40, 0, 2]);
    assert.equal(owner.attachShare(key, 0xfa345678), 0);
    guard.fill(0xa6);
    assert.equal(owner.shareKey(key, 0, ...span(output, 28)), 0);
    assert.equal(word(output), 0xfa345678);
    if (pointerSize === 8)
    {
        assert.equal(word(output + 4), 0);
    }
    assert.ok(guard.subarray(pointerSize + 1).every(v=>v === 0xa6));
    assert.equal(owner.reference(key, 2), 0);
    const dc = make(3, [2, 2, 1, 1, 87, 1, 0, 0, 32, 0, api === 11 ? 512 : 32], 32);
    for (const face of api === 11 ? [10, 11] : [10])
    {
        assert.equal(owner.api.guest_desc(r, dc, face, ...span(output, 44)), 0);
        assert.equal(word(output + 40), face === 10 ? 32 : 512);
    }
    guard.fill(0x82);
    unchanged(4, ()=>owner.openDC(dc, 0, ...span(output, pointerSize * 2 - 1)));
    assert.equal(owner.openDC(dc, 0, ...span(output, 28)), 0);
    assert.equal(word(output), 8);
    assert.equal(word(output + pointerSize), (guest + 32) >>> 0);
    assert.ok(guard.subarray(5, pointerSize + 1).every(v=>v === 0x82));
    assert.ok(guard.subarray(pointerSize * 2 + 1).every(v=>v === 0x82));
    assert.equal(owner.closeDC(dc), 0);
    assert.equal(owner.reference(dc, 2), 0);
    if (api === 11)
    {
        const structured = make(1, [64, 0, 136, 0, 64, 4]);
        unchanged(ARG, ()=>owner.api.guest_desc(r, structured, 10, ...span(output, 24)));
        assert.equal(owner.api.guest_desc(r, structured, 11, ...span(output, 24)), 0);
        assert.equal(word(output + 20), 4);
        assert.equal(owner.reference(structured, 2), 0);
        const id = make(1, [64, 2, 1, 65536, 0, 0]);
        guard.fill(0xa2);
        const n = pointerSize + 8;
        const map = (len = n)=>owner.mapDeferred(9, id, 4, ...span(output, len), 128, 64);
        unchanged(4, ()=>map(n - 1));
        assert.equal(owner.mapDeferred(9, id, 2, ...span(output, n)), ARG);
        assert.deepEqual(guard.subarray(1, pointerSize + 1), new Uint8Array(pointerSize));
        assert.ok(guard.subarray(pointerSize + 1).every(v=>v === 0xa2));
        assert.equal(map(), 0);
        assert.equal(word(output), (guest + 128) >>> 0);
        assert.equal(word(output + pointerSize), 64);
        assert.equal(word(output + pointerSize + 4), 64);
        assert.ok(guard.subarray(n + 1).every(v=>v === 0xa2));
        assert.equal(owner.unmapDeferred(9, id, 0, 0, 0, 1), 0);
        assert.equal(owner.reference(id, 2), 0);
    }
}

/** @param {Side} side */
function recycled(side){
    const { owner, pool, output, api, guest, guard, bytes, make, unchanged, word } = side;
    const base = 33;
    const spare = 161;
    const stride = api === 11 ? [0] : [];
    const dynamic = [64, 2, 1, 0x10000, 0, ...stride];
    const size = api === 11 ? 12 : 4;
    const answer = span(output, size);
    const loan = span(output, owner.spanBytes);
    const original = bytes(pool + base, 64);
    /** @param {number} id @param {number} [move] */
    const map = (id, move = 0)=>owner.map(id, 0, 4, 0, ...answer, move, move ? 64 : 0);
    /** @param {number} id @param {number} [move] */
    function mapped(id, move = 0){
        guard.fill(0x9a);
        assert.equal(owner.api.pointer_bytes(owner.word), 4);
        assert.equal(owner.mappedBytes(api, 1), size);
        assert.equal(map(id, move), 0);
        assert.equal(word(output), guest + (move || base));
        if (api === 11)
        {
            assert.deepEqual([word(output + 4), word(output + 8)], [64, 64]);
        }
        assert.equal(guard[0], 0x9a);
        assert.ok(guard.subarray(size + 1).every(v=>v === 0x9a));
    }
    /** @param {number} id @param {number} revision */
    function reader(id, revision){
        assert.deepEqual([word(output), word(output + 4), word(output + 8)],
            span(pool + base, 64));
        assert.equal(word(output + 24), revision);
        assert.equal(word(output + 32), id);
        const token = word(output + 28);
        assert.ok(token > 0);
        return token;
    }
    const first = make(1, dynamic, base);
    mapped(first);
    original.fill(0x72);
    assert.equal(owner.unmap(first, 0), 0);
    assert.equal(owner.hold(first, 0, ...loan), 0);
    const ticket = reader(first, 2);
    unchanged(8, ()=>map(first));
    assert.equal(owner.done(ticket), 0);
    mapped(first);
    assert.ok(original.every(v=>v === 0x72));
    original.fill(0x43);
    assert.equal(owner.unmap(first, 0, ...loan, 1), 0);
    const retained = reader(first, 3);
    assert.notEqual(retained, ticket);
    unchanged(-4, ()=>owner.done(ticket));
    mapped(first, spare);
    assert.equal(owner.held(0, 0), 2);
    assert.equal(owner.held(0, 1), 128);
    const renamed = bytes(pool + spare, 64);
    assert.deepEqual(renamed, original);
    renamed.fill(0xba);
    assert.equal(owner.unmap(first, 0), 0);
    assert.equal(owner.reference(first, 2), 0);
    assert.equal(owner.children(), 0);
    assert.equal(owner.revision(first), 4);
    const desc = span(output + 128, dynamic.length * 4);
    unchanged(-2, ()=>owner.create(1, ...desc, base, 64));
    assert.ok(original.every(v=>v === 0x43));
    assert.equal(owner.done(retained), 0);
    assert.equal(owner.revision(first), 0);
    assert.equal(owner.held(0, 0), 0);
    assert.equal(owner.held(0, 1), 0);
    assert.equal(owner.held(0, 2), 128);

    // Cycle the remaining slots and exercise all five counts carrying guest ABI bits.
    const later = [64, 0, 1, 0, 0, ...stride];
    for (const kind of [1, 2, 3, 4, 1, 2, 4])
    {
        if (kind === 3)
        {
            const table = output + 205;
            const data = output + 257;
            bytes(data, 64).fill(0x6a);
            const record = Uint32Array.of(...span(data, 64), 64, 64);
            bytes(table, 20).set(new Uint8Array(record.buffer));
            bytes(output + 128, desc[2]).set(new Uint8Array(Uint32Array.from(later).buffer));
            assert.equal(owner.create(1, ...desc, base, 64, ...span(table, 20), 1), 0);
            assert.deepEqual(original, bytes(data, 64));
        }
        else if (kind === 2)
        {
            make(1, later, base);
        }
        else
        {
            const tail = kind === 1 ? [28, 1, 0, 3, 0, 0x30000, 0] : [46, 1, 0, 0, 8, 0, 0];
            make(3, [4, 4, 1, 1, ...tail], base);
        }
        assert.equal(owner.held(kind, 0), 1);
        assert.equal(owner.held(kind, 1), 64);
        assert.equal(owner.reference(owner.lastId(), 2), 0);
        assert.equal(owner.held(kind, 0), 0);
    }
    const next = make(1, dynamic, base);
    assert.equal(next, first + SLOTS);
    assert.equal(owner.revision(next), 1);
    assert.equal(owner.api.next_upload(owner.word, next), 0);
    assert.deepEqual(original, new Uint8Array(64));
    unchanged(ARG, ()=>map(first));
    unchanged(-4, ()=>owner.done(retained));
    mapped(next);
    original.fill(0x36);
    assert.equal(owner.unmap(next, 0), 0);
    assert.equal(owner.hold(next, 0, ...loan), 0);
    const latest = reader(next, 2);
    assert.ok(latest > retained);
    unchanged(-4, ()=>owner.done(retained));
    unchanged(8, ()=>map(next));
    assert.equal(owner.done(latest), 0);
    mapped(next);
    assert.ok(original.every(v=>v === 0x36));
    assert.ok(renamed.every(v=>v === 0xba));
    assert.equal(owner.unmap(next, 0), 0);
    assert.equal(owner.reference(next, 2), 0);
    assert.equal(owner.held(0, 0), 0);
}

/** @param {Side} side */
function initial(side){
    const { owner, pointerSize, output, guard, bytes, word, unchanged } = side;
    const { api, word: r } = owner;
    const stride = api.initial_bytes(r);
    assert.equal(stride, pointerSize + 8);
    const desc = output + 128;
    const table = output + 201;
    bytes(desc, 44).set(new Uint8Array(
        Uint32Array.of(4, 2, 2, 1, 61, 1, 0, 0, 8, 0, 0).buffer));
    const high = pointerSize === 8 ? [HIGH - 1] : [];
    /** @param {number[]} values */
    const put = values=>bytes(table, stride * 2).set(new Uint8Array(
        Uint32Array.from(values).buffer));
    const decode = (n = stride * 2, size = 40, to = output)=>
        api.initial_requests(r, 3, ...span(desc, 44), ...span(table, n), 2, ...span(to, size));
    guard.fill(0x5c);
    const first = [HIGH - 11, ...high, 7, 0];
    put([...first, 0, ...high.map(()=>0), 0, 0]);
    unchanged(ARG, ()=>decode());
    put([...first, HIGH - 1, ...high, 0, 0]);
    unchanged(-2, ()=>decode());
    put([...first, HIGH - 2, ...high, 0, 0]);
    unchanged(5, ()=>decode(stride * 2 - 1));
    unchanged(4, ()=>decode(stride * 2, 39));
    unchanged(-2, ()=>decode(stride * 2, 40, table + stride));
    assert.equal(decode(), 0);
    const hi = high[0] ?? 0;
    assert.deepEqual(Array.from({ length: 10 }, (_, i)=>word(output + i * 4)),
        [HIGH - 11, hi, 11, 7, 0, HIGH - 2, hi, 2, 0, 0]);
    assert.equal(guard[0], 0x5c);
    assert.ok(guard.subarray(41).every(v=>v === 0x5c));
}

for (const wide of [false, true])
{
    test(`D3D map and guest structures on Cellar memory${wide ? 64 : 32}`, async()=>{
        assert.equal(SOURCE_SHA256, sourceDigest(PARTS.resources));
        const memory = { hot: 32 << 20, reserve: wide ? HIGH : 0 };
        const run = await createMemory({ memory });
        try
        {
            assert.equal(run.address, wide ? 'i64' : 'i32');
            const near = run.place(ROOM * 3, { name: 'guest' });
            if (wide)
            {
                const far = run.place(HIGH - 65536, { reaching: true });
                run.reach(far, HIGH - far - 65536, HIGH - far + 65536);
            }
            const output = (wide ? HIGH : near) + ROOM * 2 + 7;
            for (const api of [10, 11])
            {
                for (const width of wide ? [0, 8, 4] : [0, 8])
                {
                    const pool = wide && width ? HIGH + 65 : near;
                    const alias = width === 4 ? HIGH - ROOM : 0;
                    const side = setup(run, pool, output, api, width === 8 ? 8 : 4, alias);
                    initial(side);
                    compare(side);
                    otherPointers(side);
                    side.owner.dispose();
                }
                const cycle = setup(run, wide ? HIGH + 65 : near, output, api, 4, 0xd3c5a96b);
                recycled(cycle);
                cycle.owner.dispose();
            }
            if (wide)
            {
                const side = setup(run, HIGH - 32, output, 11, 4, 0);
                const { owner, make, unchanged } = side;
                const id = make(1, [64, 2, 1, 65536, 0, 0]);
                const answer = span(output, 12);
                unchanged(-2, ()=>owner.map(id, 0, 4, 0, ...answer));
                unchanged(-2, ()=>owner.map(id, 0, 4, 0, ...answer, 128, 64));
                unchanged(-2, ()=>owner.mapDeferred(7, id, 4, ...answer, 128, 64));
                assert.equal(owner.map(id, 0, 4, 0, 0, 0, 0, 0, 0, 10), 0);
                assert.equal(owner.unmap(id, 0, ...span(output, 40)), 0);
                assert.equal(side.word(output), HIGH - 32);
                assert.equal(side.word(output + 8), 64);
                assert.equal(owner.reference(id, 2), 0);
                const edge = make(1, [32, 2, 1, 65536, 0, 0]);
                assert.equal(owner.map(edge, 0, 4, 0, ...answer), 0);
                assert.equal(side.word(output), HIGH - 32);
                assert.equal(owner.unmap(edge, 0), 0);
                assert.equal(owner.reference(edge, 2), 0);
                owner.dispose();
                assert.throws(()=>setup(run, near, output, 11, 4, HIGH - ROOM + 1));
            }
        }
        finally
        {
            run.close();
        }
    });
}
