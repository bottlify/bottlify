/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
    UniformSlot, createBindingCache, createUniformPool, dynamicOffsetsOf, resourceId,
} from './bindings.js';
import { UniformBlock } from './kept-block.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { freshSpace, testScratch } from '../../../cache/testing.fixture.js';
import { createScratches } from '../../../cache/scratch.js';

/** A staging room of the roomy cache's, one a pool. */
const staging = ()=>testScratch('webgpu/uniforms');

test('resource identity is stable per object and distinct between objects', ()=>{
    const a = {};
    const b = {};
    assert.equal(resourceId(a), resourceId(a));
    assert.notEqual(resourceId(a), resourceId(b));
});

test('an identical group is built once and reused inside one pass', ()=>{
    const gpu = createFakeDevice();
    const cache = createBindingCache({ device: gpu.device });
    const layout = gpu.device.createBindGroupLayout({});
    const view = {};
    const entries = ()=>[{ binding: 0, resource: view }];

    const first = cache.get(layout, entries(), 'material');
    const second = cache.get(layout, entries(), 'material');

    assert.equal(first, second);
    assert.equal(gpu.count('createBindGroup'), 1);
    assert.deepEqual(cache.stats(), { created: 1, reused: 1, held: 1, letGo: 0, generations: 0,
        missedFor: { layout: 1 } });
});

test('the cache is keyed on buffer identity, not on the binding slot', ()=>{
    const gpu = createFakeDevice();
    const cache = createBindingCache({ device: gpu.device });
    const layout = gpu.device.createBindGroupLayout({});
    const one = gpu.device.createBuffer({});
    const other = gpu.device.createBuffer({});

    const first = cache.get(layout,
        [{ binding: 0, resource: { buffer: one, offset: 0, size: 64 } }]);
    const second = cache.get(layout,
        [{ binding: 0, resource: { buffer: other, offset: 0, size: 64 } }]);
    const shifted = cache.get(layout,
        [{ binding: 0, resource: { buffer: one, offset: 64, size: 64 } }]);

    assert.notEqual(first, second, 'a different buffer at the same slot is a different group');
    assert.notEqual(first, shifted, 'so is a different offset into the same buffer');
    assert.equal(gpu.count('createBindGroup'), 3);
});

/** Groups found again in a process that inlines no call, as a worker's busy code may not. */
const FINDS_PROGRAM = `
import { Session } from 'node:inspector/promises';
const at = path=>import(new URL(path, ${JSON.stringify(import.meta.url)}).href);
const { createBindingCache } = await at('./bindings.js');
const { createFakeDevice } = await at('./fake-device.fixture.js');
const gpu = createFakeDevice({ quiet: true });
const cache = createBindingCache({ device: gpu.device });
const layout = gpu.device.createBindGroupLayout({});
const groups = Array.from({ length: 16 }, ()=>[{ binding: 0, resource: {} },
    { binding: 1, resource: { buffer: gpu.device.createBuffer({}), offset: 0, size: 64 } }]);
const finds = ()=>{
    for (let n = 0; n < 2000; n++)
    {
        cache.get(layout, groups[n & 15]);
    }
};
for (let round = 0; round < 5; round++) finds();
const session = new Session();
session.connect();
await session.post('HeapProfiler.enable');
// The least of the windows: what tier-up makes is not in the last of them.
let least = Infinity;
for (let window = 0; window < 20 && least >= 2048; window++)
{
// The optimised code, made on another thread, is taken in between two turns.
await new Promise(resolve=>setImmediate(resolve));
await session.post('HeapProfiler.startSampling', { samplingInterval: 256,
    includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
finds();
const { profile } = await session.post('HeapProfiler.stopSampling');
let bytes = 0;
const walk = node=>{
    const url = node.callFrame.url;
    bytes += url.endsWith('/bindings.js') || url.endsWith('/hash.js') ? node.selfSize : 0;
    node.children.forEach(walk);
};
walk(profile.head);
least = Math.min(least, bytes);
}
const bytes = least;
console.log(bytes, cache.stats().created);
`;

/**
 * `FINDS_PROGRAM` run by `binary` (with `env`): the bytes 2000 finds made, the groups made.
 * @param {string} binary @param {Record<string, string>} [env]
 */
const findsBy = async(binary, env = {})=>{
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(binary, ['--max-inlined-bytecode-size=0', '--input-type=module',
        '-e', FINDS_PROGRAM], { encoding: 'utf8', env: { ...process.env, ...env } });
    return out.trim().split('\n').at(-1)?.split(' ').map(Number) ?? [];
};

test('a group found again makes nothing: its key\'s hash is a small integer', async()=>{
    const [bytes, created] = await findsBy(process.execPath);
    // A full 32-bit hash answered from a call was a number made at every find: 20 KB here.
    assert.ok(bytes < 2048, `${bytes} bytes for 2000 finds`);
    assert.equal(created, 16);
});

test('a group found again makes nothing in the browser\'s engine too', async t=>{
    const { existsSync } = await import('node:fs');
    const { ELECTRON_BINARY } = await import('../../../../../../../tools/lib/electron-sym/where.mjs');
    if (!existsSync(ELECTRON_BINARY))
    {
        t.skip(`no Electron at ${ELECTRON_BINARY} (tools/run/electron-sym.mjs fetch)`);
        return;
    }
    // Electron's V8, the one a game runs on: a hash begun from the offset basis as written,
    // above 2^31, was a number made at every step, 60 bytes a find here; node's V8 made none.
    const [bytes, created] = await findsBy(ELECTRON_BINARY, { ELECTRON_RUN_AS_NODE: '1' });
    assert.ok(bytes < 2048, `${bytes} bytes for 2000 finds`);
    assert.equal(created, 16);
});

test('a layout is mandatory, so nothing can fall back to an automatic one', ()=>{
    const gpu = createFakeDevice();
    const cache = createBindingCache({ device: gpu.device });

    assert.throws(()=>cache.get(null, [{ binding: 0, resource: {} }]), /explicit/);
    assert.throws(()=>cache.get('auto', [{ binding: 0, resource: {} }]), /explicit/);
});

test('a uniform pool let go of gives its copy\'s room back, and a later block makes the ring anew',
    ()=>{
        const gpu = createFakeDevice();
        const rooms = createScratches(freshSpace('scratch').hold);
        const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
            capacity: 512,
            staging: rooms.scratch('webgpu/uniforms') });
        const first = pool.allocate(new Uint8Array(64).fill(1));
        assert.equal(rooms.figures().held, 1, 'the copy held in the cache');
        pool.release();
        assert.equal(rooms.figures().held, 0, 'and given back');
        const again = pool.allocate(new Uint8Array(64).fill(2));
        assert.notEqual(again.buffer, first.buffer, 'a ring made anew');
        assert.equal(rooms.figures().held, 1);
        assert.equal(pool.stats().created, 2);
    });

test('a uniform pool lays each block at its own offset of one ring, as bytes', ()=>{
    // Unit. One buffer rewritten per draw would show every draw in a pass the
    // last write; one buffer with a block per offset shows each draw its own,
    // and a group that names the buffer names nothing that changes per draw.
    const gpu = createFakeDevice();
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        staging: staging() });

    const first = pool.allocate(new Uint8Array(64).fill(1));
    const second = pool.allocate(new Uint8Array(64).fill(2));

    assert.equal(first.buffer, second.buffer, 'one ring');
    assert.equal(first.offset, 0);
    assert.equal(second.offset, 0, 'the binding itself starts at zero');
    assert.equal(first.dynamicOffset, 0);
    assert.equal(second.dynamicOffset, 256, 'the next block, at the alignment');
    assert.equal(first.size, 64);
    assert.equal(gpu.count('writeBuffer'), 0, 'nothing written before the flush');
    pool.flush();
    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 1, 'both blocks in one write, not a write a block');
    assert.equal(writes[0].bufferOffset, 0);
    const ring = first.buffer.bytes;
    assert.equal(ring[0], 1);
    assert.equal(ring[256], 2);
    assert.equal(ring[128], 0, 'the gap between blocks is not written with anything');
    pool.flush();
    assert.equal(gpu.count('writeBuffer'), 1, 'a flush with nothing laid writes nothing');
    assert.deepEqual(dynamicOffsetsOf([{ binding: 0, resource: second }]), [256]);
    assert.equal(dynamicOffsetsOf([{ binding: 1, resource: {} }]), undefined,
        'a view carries no offset');
});

test('dynamic offsets come in binding order whatever order the entries were given in', ()=>{
    const ring = {};
    /** @param {number} binding @param {number} at */
    const block = (binding, at)=>({ binding,
        resource: { buffer: ring, offset: 0, size: 64, dynamicOffset: at } });
    const view = { binding: 1, resource: {} };
    assert.deepEqual(dynamicOffsetsOf([block(0, 512), view, block(9, 256)]), [512, 256]);
    assert.deepEqual(dynamicOffsetsOf([block(9, 256), view, block(0, 512)]), [512, 256],
        'WebGPU reads them by binding number, not by position in the list');
    assert.equal(dynamicOffsetsOf([view]), undefined);
});

test('the ring wraps rather than growing, and a block larger than it gets a larger ring', ()=>{
    const gpu = createFakeDevice();
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        staging: staging(),
        capacity: 512 });

    pool.allocate(new Uint8Array(64));
    pool.allocate(new Uint8Array(64));
    pool.endFrame();
    const wrapped = pool.allocate(new Uint8Array(64).fill(3));
    assert.equal(wrapped.dynamicOffset, 0,
        'back to the start: the queue orders the write after the submits before it');
    assert.equal(gpu.count('writeBuffer'), 1, 'what was laid before the wrap is written first');
    pool.flush();
    assert.equal(wrapped.buffer.bytes[0], 3);
    assert.equal(gpu.count('createBuffer'), 1);

    const large = pool.allocate(new Uint8Array(1024));
    assert.equal(gpu.count('createBuffer'), 2, 'a ring the block fits');
    assert.ok(gpu.of('createBuffer')[1].descriptor.size >= 1024);
    assert.equal(large.dynamicOffset, 0);
    // Written: the two blocks before the wrap with the alignment between them, and the one
    // after; laid: the blocks themselves.
    assert.deepEqual(pool.stats(), { created: 2, reused: 4, writes: 2, shared: 0, written: 384,
        laid: 1216 });
});

test('a block handed twice in a frame keeps its slot; in the next frame, it is laid again', ()=>{
    // A draw whose constants are the last draw's reads its block: laid once a frame, however
    // many others are laid meanwhile.
    const gpu = createFakeDevice();
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        staging: staging(),
        capacity: 8192 });
    const kept = new UniformBlock(new Float32Array(16).fill(7));
    const first = { ...pool.allocate(kept) };
    for (let other = 0; other < 12; other++)
    {
        pool.allocate(new Uint8Array(64).fill(1));
    }
    const again = { ...pool.allocate(kept) };
    assert.equal(again.dynamicOffset, first.dynamicOffset, 'the same slot');
    assert.equal(again.buffer, first.buffer);
    assert.deepEqual(pool.stats(), { created: 1, reused: 13, writes: 0, shared: 1, written: 0,
        laid: 13 * 64 });
    pool.flush();
    assert.equal(new DataView(first.buffer.bytes.buffer).getFloat32(first.dynamicOffset, true), 7);

    pool.endFrame();
    const next = pool.allocate(kept);
    assert.notEqual(next.dynamicOffset, first.dynamicOffset,
        'a later frame may wrap onto the slot: the block is laid again');
    assert.equal(pool.stats().shared, 1);

    // A ring made larger mid-frame: what was laid in the old one is not bound
    // from the new.
    const grown = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        staging: staging(),
        capacity: 256 });
    const small = new UniformBlock(new Float32Array(16).fill(5));
    grown.allocate(small);
    grown.allocate(new Uint8Array(512));
    const after = grown.allocate(small);
    assert.equal(grown.stats().shared, 0);
    grown.flush();
    assert.equal(new DataView(after.buffer.bytes.buffer).getFloat32(after.dynamicOffset, true), 5);
});

test('a frame whose blocks outgrow the ring gets a larger one, not a wrap onto itself', ()=>{
    // Every write of a frame lands before its own submit, so a block laid over
    // one the same frame handed out earlier is what that earlier draw reads:
    // a frame of more draws than the ring holds drew its first draws with the
    // uniforms of its last.
    const gpu = createFakeDevice();
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        staging: staging(),
        capacity: 1024 });
    /** @type {{ buffer: any, dynamicOffset: number }[]} */
    const blocks = [];
    for (let draw = 0; draw < 12; draw++)
    {
        blocks.push(pool.allocate(new Uint8Array(64).fill(draw + 1)));
    }
    pool.flush();
    const places = new Set(blocks.map(block=>`${block.buffer.id}@${block.dynamicOffset}`));
    assert.equal(places.size, 12, 'no two blocks of one frame share a place');
    blocks.forEach((block, draw)=>assert.equal(block.buffer.bytes[block.dynamicOffset], draw + 1,
        `draw ${draw} reads its own block`));
    assert.ok(gpu.count('createBuffer') > 1, 'the frame was given a larger ring');
    const [small, ...larger] = gpu.of('createBuffer').map(call=>call.createBuffer);
    assert.ok(!small.destroyed, 'kept while the open frame reads it');
    pool.endFrame();
    assert.ok(small.destroyed, 'and given back once that frame is submitted');
    pool.release();
    assert.ok(larger.every(buffer=>buffer.destroyed), 'as the last is with the pool');

    // The ring doubles as a frame outgrows it, so it settles at a size the
    // frames fit, and from there wraps from one frame into the next.
    pool.allocate(new Uint8Array(2048));
    /** @param {number} count */
    const frame = count=>{
        pool.endFrame();
        for (let draw = 0; draw < count; draw++)
        {
            pool.allocate(new Uint8Array(64));
        }
    };
    frame(12);
    const rings = gpu.count('createBuffer');
    frame(12);
    frame(12);
    assert.equal(gpu.count('createBuffer'), rings, 'frames that fit keep the ring they have');
});

test('a slot written into an object and offsets into an array of the caller\'s, floats by bits',
    ()=>{
        // What a renderer binds at once and keeps nothing of is written where
        // it says rather than made; the bytes are the block's own, a
        // not-a-number's payload included.
        const gpu = createFakeDevice();
        const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
            staging: staging() });
        const bits = new Uint32Array([0x7fa00001, 0xffc01234, 0x3f800000, 0x80000000]);
        /** @type {{ buffer: any, offset: number, size: number, dynamicOffset: number }} */
        const slot = { buffer: null, offset: 9, size: 0, dynamicOffset: 0 };
        pool.allocate(new Uint8Array(16));
        assert.equal(pool.allocate(new Float32Array(bits.buffer), slot), slot);
        assert.deepEqual({ ...slot, buffer: null },
            { buffer: null, offset: 0, size: 16, dynamicOffset: 256 });
        pool.flush();
        const ring = /** @type {any} */ (slot.buffer);
        assert.deepEqual([...new Uint32Array(ring.bytes.slice(256, 272).buffer)], [...bits]);

        /** @type {number[][]} */
        const arrays = [];
        const entries = [{ binding: 0, resource: slot }, { binding: 1, resource: {} }];
        const offsets = dynamicOffsetsOf(entries, arrays);
        assert.deepEqual(offsets, [256]);
        slot.dynamicOffset = 512;
        assert.equal(dynamicOffsetsOf(entries, arrays), offsets, 'the same array, written over');
        assert.deepEqual(offsets, [512]);
        assert.equal(dynamicOffsetsOf([{ binding: 1, resource: {} }], arrays), undefined);
    });

test('a group is made from a copy of the entries, which the caller may write over after', ()=>{
    const gpu = createFakeDevice();
    const cache = createBindingCache({ device: gpu.device });
    const layout = gpu.device.createBindGroupLayout({});
    const ring = gpu.device.createBuffer({});
    const slot = { buffer: ring, offset: 0, size: 64, dynamicOffset: 0 };
    const view = {};
    const entries = [{ binding: 0, resource: slot }, { binding: 1, resource: view }];
    const first = cache.get(layout, entries);
    slot.dynamicOffset = 512;
    entries[1].resource = view;
    assert.equal(cache.get(layout, entries), first, 'the dynamic offset is not the group\'s');
    const made = gpu.of('createBindGroup')[0].descriptor;
    assert.notEqual(made.entries, entries);
    assert.equal(made.entries[0].resource.dynamicOffset, 0, 'as it was when the group was made');
    entries[1].resource = {};
    assert.notEqual(cache.get(layout, entries), first, 'another view is another group');
    assert.equal(gpu.count('createBindGroup'), 2);
});

test('a reservation fills the record its holder keeps, and a copy of it is its place', ()=>{
    const gpu = createFakeDevice();
    const rooms = createScratches(freshSpace('recorded').hold);
    const nextPage = ()=>rooms.scratch('webgpu/uniforms');
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        capacity: 512,
        staging: nextPage(), nextPage });
    const recording = pool.recording();
    const first = recording.reserve(4);
    const kept = recording.reserve(4, first);
    assert.equal(kept, first, 'the record given, filled again');
    assert.equal(kept.dynamicOffset, 256, 'at the place reserved now');
    // A record of another place, of another generation, made this one.
    const own = new UniformSlot(kept.page, 0, 0);
    own.generation = -1;
    own.take(kept);
    assert.deepEqual([own.buffer, own.dynamicOffset, own.size, own.generation],
        [kept.buffer, kept.dynamicOffset, kept.size, kept.generation]);
    assert.ok(own.same(kept));
    own.generation++;
    assert.ok(!own.same(kept), 'the same offset of a ring written over since is not the same');
    assert.ok(!recording.reserve(4).same(kept), 'another place is another');
});

test('queued uniform slots survive other submits and expire when their page is recycled', ()=>{
    const gpu = createFakeDevice();
    const rooms = createScratches(freshSpace('recorded').hold);
    const nextPage = ()=>rooms.scratch('webgpu/uniforms');
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        capacity: 512,
        staging: nextPage(), nextPage });
    const first = pool.recording();
    const second = pool.recording();
    const a = first.reserve(4);
    a.floats().fill(42);
    const b = first.reserve(4);
    b.floats().fill(19);
    assert.ok(second.reuse(b));
    pool.flush();
    pool.endFrame();
    first.release();

    const c = second.reserve(4);
    c.floats().fill(7);
    assert.notEqual(c.buffer, b.buffer);
    assert.deepEqual(pool.address(b.floats()), { gpu: b.buffer, offset: 256 });
    assert.deepEqual(pool.address(c.floats()), { gpu: c.buffer, offset: 0 });
    const immediate = pool.allocate(new Float32Array([11]));
    pool.flush();
    assert.equal(new Float32Array(b.buffer.bytes.buffer)[64], 19);
    assert.equal(new Float32Array(immediate.buffer.bytes.buffer)[64], 11);
    pool.endFrame();
    second.release();

    const third = pool.recording();
    assert.ok(third.reuse(c));
    const d = third.reserve(4);
    assert.equal(d.buffer, a.buffer);
    assert.equal(third.reuse(a), false);
    assert.equal(third.reuse(b), false);
    assert.deepEqual([...d.floats()], [0, 0, 0, 0]);
    d.floats()[1] = -1;
    pool.flush();
    assert.deepEqual([...new Float32Array(d.buffer.bytes.buffer, 0, 4)], [0, -1, 0, 0]);
    third.release();
    pool.release();
    assert.equal(rooms.figures().held, 0);
});

test('uniforms given back are the next recording\'s, and one recording\'s alone', ()=>{
    const gpu = createFakeDevice();
    const rooms = createScratches(freshSpace('recorded').hold);
    const nextPage = ()=>rooms.scratch('webgpu/uniforms');
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        capacity: 512,
        staging: nextPage(), nextPage });
    const first = pool.recording();
    first.reserve(4);
    first.release();
    first.release();
    const second = pool.recording();
    const third = pool.recording();
    assert.equal(second, first, 'not made anew');
    assert.notEqual(third, second, 'given back twice, it is given out once');
    assert.equal(second.bytes, 0, 'nothing reserved in it yet');
    second.reserve(4);
    assert.equal(second.pages, 1);
    pool.release();
});

test('the groups are held two generations: one asked for again moves to the newer, one not'
    + ' asked for goes, and the held count stays bounded however many are made', ()=>{
    const gpu = createFakeDevice();
    const cache = createBindingCache({ device: gpu.device, generation: 2 });
    const layout = gpu.device.createBindGroupLayout({});
    const texture = gpu.device.createTexture({ size: [1, 1], format: 'rgba8unorm', usage: 4 });
    const views = Array.from({ length: 4 }, ()=>texture.createView());
    const bind = (/** @type {number} */ k)=>cache.get(layout, [{ binding: 0, resource: views[k] }]);
    const a = bind(0);
    const b = bind(1);
    bind(2);
    assert.equal(bind(0), a, 'found in the older generation');
    assert.equal(gpu.count('createBindGroup'), 3);
    bind(3);
    assert.notEqual(bind(1), b, 'b was asked for in neither of the last two: it went, made anew');
    assert.equal(gpu.count('createBindGroup'), 5);
    assert.equal(bind(0), a, 'a, moved to the newer, stayed');
    for (let k = 0; k < 40; k++)
    {
        cache.get(layout, [{ binding: 0, resource: texture.createView() }]);
    }
    const stats = cache.stats();
    assert.ok(stats.held <= 4, `held ${stats.held}`);
    assert.equal(stats.created - stats.held, stats.letGo, 'each group made is held or let go');
    // The first group met its layout first; b made again met nothing new.
    assert.deepEqual(stats.missedFor, { layout: 1, view: 43, combination: 1 });
});

test('a group over a destroyed texture is never found for its successor: another object,'
    + ' another group, its own view in it', ()=>{
    const gpu = createFakeDevice();
    const cache = createBindingCache({ device: gpu.device });
    const layout = gpu.device.createBindGroupLayout({});
    const sampler = {};
    const descriptor = { size: [4, 4], format: 'rgba8unorm', usage: 4 };
    const first = gpu.device.createTexture(descriptor);
    const before = cache.get(layout, [{ binding: 0, resource: first.createView() },
        { binding: 1, resource: sampler }]);
    first.destroy();
    const next = gpu.device.createTexture(descriptor);
    const view = next.createView();
    const after = cache.get(layout, [{ binding: 0, resource: view },
        { binding: 1, resource: sampler }]);
    assert.notEqual(after, before);
    assert.equal(gpu.of('createBindGroup')[1].descriptor.entries[0].resource, view);
    assert.equal(cache.stats().missedFor.view, 1, 'the new view is what made it');
});

/** Blocks laid by a pool past 2^30 bytes laid, in a process that inlines no call. */
const LAYS_PROGRAM = `
import { Session } from 'node:inspector/promises';
const at = path=>import(new URL(path, ${JSON.stringify(import.meta.url)}).href);
const { createUniformPool } = await at('./bindings.js');
const { createFakeDevice } = await at('./fake-device.fixture.js');
const { testScratch } = await at('../../../cache/testing.fixture.js');
const gpu = createFakeDevice({ quiet: true });
const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
    staging: testScratch('webgpu/uniforms') });
// A long run's bytes, laid two megabytes a frame.
const big = new Float32Array(1 << 19);
while (pool.stats().laid < 2 ** 31)
{
    pool.allocate(big);
    pool.flush();
    pool.endFrame();
}
const blocks = Array.from({ length: 64 }, ()=>new Float32Array(64));
const into = { buffer: null, offset: 0, size: 0, dynamicOffset: 0 };
const lays = ()=>{
    for (let n = 0; n < 2000; n++)
    {
        pool.allocate(blocks[n & 63], into);
        if ((n & 63) === 63)
        {
            pool.flush();
            pool.endFrame();
        }
    }
};
for (let round = 0; round < 5; round++) lays();
const session = new Session();
session.connect();
await session.post('HeapProfiler.enable');
// The least of the windows: what tier-up makes is not in the last of them.
let least = Infinity;
for (let window = 0; window < 20 && least >= 2048; window++)
{
// The optimised code, made on another thread, is taken in between two turns.
await new Promise(resolve=>setImmediate(resolve));
await session.post('HeapProfiler.startSampling', { samplingInterval: 256,
    includeObjectsCollectedByMajorGC: true, includeObjectsCollectedByMinorGC: true });
lays();
const { profile } = await session.post('HeapProfiler.stopSampling');
let bytes = 0;
const walk = node=>{
    bytes += node.callFrame.url.endsWith('/bindings.js') ? node.selfSize : 0;
    node.children.forEach(walk);
};
walk(profile.head);
least = Math.min(least, bytes);
}
const bytes = least;
console.log(bytes, pool.stats().laid > 2 ** 31 ? 1 : 0);
`;

test('a uniform pool that has laid past 2^30 bytes lays a block making nothing', async()=>{
    const { execFileSync } = await import('node:child_process');
    const out = execFileSync(process.execPath, ['--max-inlined-bytecode-size=0',
        '--input-type=module', '-e', LAYS_PROGRAM], { encoding: 'utf8' });
    const [bytes, far] = out.trim().split('\n').at(-1)?.split(' ').map(Number) ?? [];
    // Its counts in a closure's variables, each step past 2^30 a number of its own, and an
    // iterator at every frame's end: 35 KB here.
    assert.ok(bytes < 2048, `${bytes} bytes for 2000 blocks`);
    assert.equal(far, 1);
});

test('the ring\'s pages share a buffer: each block is on the GPU where its draw reads it, and what'
    + ' it is bound by stays the same', ()=>{
    const gpu = createFakeDevice();
    const pool = createUniformPool({ device: gpu.device, queue: gpu.queue, usage: 0x48,
        staging: staging(), nextPage: staging });
    let seed = 7;
    const random = (/** @type {number} */ below)=>{
        seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
        return Math.floor(seed / 2 ** 32 * below);
    };
    /** Recordings not replayed yet, and what each draw of them is to read. @type {any[]} */
    const waiting = [];
    /** @type {Set<any>} */
    const bound = new Set();
    let most = 0;
    for (let frame = 0; frame < 120; frame++)
    {
        const recording = pool.recording();
        /** @type {[any, Float32Array][]} */
        const draws = [];
        for (let left = random(700_000); left > 0;)
        {
            const count = 64 + random(12_000);
            const given = Float32Array.from({ length: count }, ()=>random(1 << 20));
            const slot = recording.reserve(count);
            slot.floats().set(given);
            draws.push([slot, given]);
            left -= count;
        }
        waiting.push({ recording, draws });
        while (waiting.length > random(4))
        {
            const { recording: done, draws: read } = waiting.shift();
            pool.flush();
            for (const [slot, given] of read)
            {
                bound.add(slot.buffer);
                assert.ok(slot.dynamicOffset % 256 === 0);
                assert.deepEqual(new Float32Array(slot.buffer.bytes.slice(slot.dynamicOffset,
                    slot.dynamicOffset + slot.size).buffer), given, `frame ${frame}`);
            }
            done.release();
            pool.endFrame();
            pool.shown();
        }
        most = Math.max(most, waiting.length);
    }
    assert.ok(most >= 3, 'frames waited together');
    assert.ok(bound.size <= 4, `${bound.size} buffers for ${most} frames under way`);
    assert.deepEqual(gpu.errors, []);
    waiting.forEach(({ recording })=>recording.release());
    pool.release();
    assert.ok([...bound].every(buffer=>buffer.destroyed), 'every buffer goes with the pool');
});

test('a group is the one a plain table of names would give, whatever was asked before it', ()=>{
    for (let seed = 1; seed <= 30; seed++)
    {
        let state = seed;
        const random = (/** @type {number} */ below)=>{
            state = state * 48271 % 0x7fffffff;
            return state % below;
        };
        const gpu = createFakeDevice({ quiet: true });
        // Turned over every few groups, so the last found at a place outlives the table's.
        const cache = createBindingCache({ device: gpu.device, generation: 4 });
        const layouts = [{}, {}];
        const things = Array.from({ length: 5 }, ()=>({}));
        const buffers = Array.from({ length: 3 }, ()=>gpu.device.createBuffer({}));
        /** What each group was made to bind, by the group. @type {Map<any, string>} */
        const named = new Map();
        const entries = Array.from({ length: 3 }, (_, k)=>({ binding: k,
            resource: /** @type {any} */ (null) }));
        for (let ask = 0; ask < 400; ask++)
        {
            const layout = random(2);
            let name = `${layout}`;
            for (const entry of entries)
            {
                const thing = random(8);
                entry.binding = random(2) * 4 + entries.indexOf(entry);
                const [offset, size] = [random(2) * 256, 64 + random(2) * 64];
                entry.resource = thing < 5 ? things[thing] : { buffer: buffers[thing - 5],
                    offset, size, dynamicOffset: random(4) * 256 };
                name += `|${entry.binding}:${thing}${thing < 5 ? '' : `@${offset}+${size}`}`;
            }
            for (let again = random(3); again >= 0; again--)
            {
                const group = cache.get(layouts[layout], entries, undefined, random(3));
                assert.equal(named.get(group) ?? name, name, `seed ${seed}, ask ${ask}`);
                named.set(group, name);
            }
        }
        const { reused, letGo } = cache.stats();
        assert.ok(reused > 0 && letGo > 0, `seed ${seed}: ${reused} found, ${letGo} let go`);
    }
});

test('a group goes by the numbers of what it binds, not by a buffer\'s offset or size', ()=>{
    const { device } = createFakeDevice();
    const cache = createBindingCache({ device });
    const layout = device.createBindGroupLayout({ entries: [] });
    const [view, buffer] = [{}, { descriptor: { size: 1 << 20 } }];
    const entries = [{ binding: 0, resource: { buffer, offset: 1 << 16, size: 1 << 17 } },
        { binding: 1, resource: view }];
    layout.descriptor.entries = entries.map(({ binding })=>({ binding }));
    const group = cache.get(layout, entries);
    cache.dropNaming(new Set([1 << 16, 1 << 17]));
    assert.equal(cache.get(layout, entries), group);
    cache.dropNaming(new Set([resourceId(buffer)]));
    assert.equal(cache.held(), 0);
    const again = cache.get(layout, entries);
    assert.notEqual(again, group);
    cache.dropNaming(new Set([resourceId(view)]));
    assert.notEqual(cache.get(layout, entries), again);
});
