/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An OpenGL upload's source lent to the played side where it lies: the batch
 * carries its address, the pages are held from the program's writes until the
 * played side has read them, and a write there first claims the lend, which
 * stashes what the played side has not begun to read.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createOpengl } from '../opengl/exports.js';
import { GL } from '../opengl/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/fake-device.js';
import { createReceiver, createSender } from './channel.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
import { createLocker } from './fence.js';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { createBorrower, createLender } from './lending.js';
import { lendingOver } from './lending.fixture.js';
import { whileWaiting } from '@bottlify/cellar';

/**
 * A program's OpenGL over a recorded root and a played one on one thread, its
 * memory a RAM in a run's memory, the played side's batches played when the
 * program asks (`play`).
 *
 * @param {{ remote?: boolean, holdsWait?: boolean, apart?: number }} [options]  `remote`
 *     false: the contexts draw themselves, no played side, the reference; `holdsWait`
 *     false: a write over a held page goes on at once, as a program's would with no lock;
 *     `apart`, a frame placed apart from the one before it
 */
async function harness({ remote = true, holdsWait = true, apart = -1 } = {}){
    // The frame table in the RAM's last 256 KiB, every frame where it is but `apart`,
    // whose bytes lie a frame up from it: a space's heap over frames placed apart.
    const { run, ram: bytes, lending, frames, placed, borrowing } = await lendingOver(32 << 20,
        apart < 0 ? -1 : (32 << 20) - 0x40000);
    if (apart >= 0)
    {
        new Int32Array(bytes.buffer, frames, 0x10000)[apart] = 0x10000;
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.length);
    const gpu = createFakeDevice();
    const backend = createBackend({ scratches: testScratch, device: gpu.device, queue: gpu.queue,
        presentTo: ()=>{}, now: ()=>0 });
    /** Pages closed to the program's writes. @type {Set<number>} */
    const closed = new Set();
    /** @type {string[]} */
    const losses = [];
    const holds = createPageHolds({
        close: (address, length)=>{
            for (let at = address; at < address + length; at += 4096)
            {
                closed.add(at / 4096);
            }
            return true;
        },
        open: (address, length)=>{
            for (let at = address; at < address + length; at += 4096)
            {
                closed.delete(at / 4096);
            }
        },
        lost: detail=>losses.push(detail),
    });
    const lent = { lending, identity: run.identity, ramAt: bytes.byteOffset,
        ramBytes: bytes.length, frames };
    const borrower = remote ? createBorrower(lending, placed, borrowing) : null;
    /** @type {ReturnType<typeof createReceiver> | null} */
    let receiver = null;
    /** @type {ReturnType<typeof createSender> | null} */
    let sender = null;
    let next = 24 << 20;
    const opengl = createOpengl({
        guest: portOver(bytes),
        holds: roomy.api.hold,
        scratch: { allocate: (/** @type {number} */ length)=>{
            const at = next;
            next += length + 15 & ~15;
            return at;
        } },
        screen: ()=>({ width: 64, height: 64 }),
        present: ()=>{},
        presenter: ()=>({ claim: ()=>{} }),
        backend: ()=>backend,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        frameQueued: ()=>null,
        remote: remote ? (/** @type {any} */ factory, /** @type {any} */ services)=>{
            const rings = { calls: createRingMemory({ capacity: CALLS_BYTES }),
                replies: createRingMemory({ capacity: REPLIES_BYTES }) };
            const played = playedOpengl(factory, { ...services,
                writeBack: services.guest.setBytes,
                borrower: /** @type {import('./lending.js').Borrower} */ (borrower) });
            receiver = createReceiver({ played: /** @type {any} */ (played), rings, serve: false });
            sender = createSender({ rings, lending: lent,
                on: { divergence: (_, detail)=>losses.push(detail) } });
            return recordedOpengl(factory, services, /** @type {any} */ (sender),
                holdsWait ? holds.hold : ()=>true);
        } : undefined,
    });
    const table = /** @type {Record<string, { handler: (args: number[]) => any }>} */ (
        opengl.table);
    /** @param {string} name @param {number[]} args */
    const gl = (name, ...args)=>table[name].handler(args);
    assert.equal(gl('wglSetPixelFormat', 0x900d, 1, 0), 1);
    assert.equal(gl('wglMakeCurrent', 0x900d, gl('wglCreateContext', 0x900d)), 1);
    return {
        gl, bytes, view, gpu, closed, losses, holds,
        /**
         * The program writes its memory: over a held page it waits first, as
         * a store the page's closure stops does.
         *
         * @param {number} address @param {number} length @param {number} value
         */
        write(address, length, value){
            holds.writing(address, length);
            for (let at = address; at < address + length; at += 4096)
            {
                assert.ok(!holdsWait || !closed.has(Math.floor(at / 4096)),
                    'no write lands on a held page');
            }
            bytes.fill(value, address, address + length);
        },
        /** What the played side has been sent, played: what a thread of its own would do. */
        take: ()=>receiver?.take(),
        /** Everything recorded played. */
        play(){
            sender?.flush();
            receiver?.take();
        },
        lentBy: ()=>/** @type {any} */ (sender).lentBy(),
        sent: ()=>/** @type {any} */ (sender).sent(),
        close(){
            gl('wglMakeCurrent', 0, 0);
            sender?.close();
            receiver?.close();
            borrower?.close();
        },
    };
}

/**
 * Every texture drawn once, so each of its levels reaches the device.
 *
 * @param {Awaited<ReturnType<typeof harness>>} h @param {number[]} names
 */
function drawEach(h, names){
    h.gl('glEnable', GL.TEXTURE_2D);
    h.gl('glEnableClientState', GL.VERTEX_ARRAY);
    h.gl('glVertexPointer', 2, GL.FLOAT, 0, 0x200000);
    for (const name of names)
    {
        h.gl('glBindTexture', GL.TEXTURE_2D, name);
        h.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
    }
    h.gl('glDisableClientState', GL.VERTEX_ARRAY);
    h.gl('glDisable', GL.TEXTURE_2D);
}

/** @param {Awaited<ReturnType<typeof harness>>} h @param {number} count @returns {number[]} */
function textures(h, count){
    h.gl('glGenTextures', count, 0x3000);
    return Array.from({ length: count }, (_, index)=>h.view.getUint32(0x3000 + index * 4, true));
}

/** What the device was handed for its textures, in order. @param {Awaited<ReturnType<typeof harness>>} h */
const texelWrites = h=>h.gpu.of('writeTexture').map(call=>({ size: call.size,
    origin: call.destination.origin, mip: call.destination.mipLevel,
    bytes: Buffer.from(call.bytes).toString('base64') }));

test('a source the program writes over right after the upload reaches the device as it was'
    + ' handed over: the write claims it first', async()=>{
    const h = await harness();
    try
    {
        const staging = 0x100000;
        const [name] = textures(h, 1);
        h.gl('glBindTexture', GL.TEXTURE_2D, name);
        h.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        h.write(staging, 256 * 256 * 4, 0x11);
        h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 256, 256, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            staging);
        assert.ok(h.closed.has(staging / 4096), 'the source\'s pages are held');
        assert.equal(h.lentBy().texels, 256 * 256 * 4, 'lent where it lies');
        // The program fills the staging buffer for its next upload at once.
        h.write(staging, 256 * 256 * 4, 0x22);
        assert.equal(h.closed.size, 0, 'the write let the hold go');
        drawEach(h, [name]);
        h.play();
        const writes = h.gpu.of('writeTexture');
        assert.equal(writes.length, 1);
        assert.ok(writes[0].bytes.every((/** @type {number} */ byte)=>byte === 0x11),
            'the bytes the call was given');
        assert.deepEqual(h.losses, []);
    }
    finally
    {
        h.close();
    }
});

test('an upload the stash has no room for is read before the call returns: the program\'s'
    + ' next write over its source changes nothing', async()=>{
    const h = await harness();
    // The played side plays while the program's thread waits, as its own thread would.
    whileWaiting(()=>h.take());
    try
    {
        const staging = 0x100000;
        const names = textures(h, 5);
        // Four sources of 4 MiB lent and not yet read fill the stash: the fifth is refused.
        names.forEach((name, index)=>{
            h.gl('glBindTexture', GL.TEXTURE_2D, name);
            h.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            h.write(staging, 4 << 20, 0x11 * (index + 1));
            h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 1024, 1024, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, staging);
        });
        assert.equal(h.lentBy().texels, 4 * (4 << 20), 'four lent, the fifth not');
        h.write(staging, 4 << 20, 0x66);
        drawEach(h, names);
        h.play();
        const writes = h.gpu.of('writeTexture');
        assert.equal(writes.length, 5);
        writes.forEach((/** @type {any} */ write, index)=>assert.ok(write.bytes.every(
            (/** @type {number} */ byte)=>byte === 0x11 * (index + 1)), `texture ${index}`));
        assert.deepEqual(h.losses, []);
    }
    finally
    {
        whileWaiting(null);
        h.close();
    }
});

test('without the hold the same write reaches the device in place of the upload', async()=>{
    // The same program with nothing holding the pages: the test above sees the hold.
    const h = await harness({ holdsWait: false });
    try
    {
        const staging = 0x100000;
        const [name] = textures(h, 1);
        h.gl('glBindTexture', GL.TEXTURE_2D, name);
        h.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        h.write(staging, 256 * 256 * 4, 0x11);
        h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 256, 256, 0, GL.RGBA, GL.UNSIGNED_BYTE,
            staging);
        h.write(staging, 256 * 256 * 4, 0x22);
        drawEach(h, [name]);
        h.play();
        assert.ok(h.gpu.of('writeTexture')[0].bytes.every((/** @type {number} */ byte)=>byte === 0x22));
    }
    finally
    {
        h.close();
    }
});

/**
 * A seeded program of uploads and updates, plain and compressed, from
 * sources at any offset into pages, rewritten between calls.
 *
 * @param {Awaited<ReturnType<typeof harness>>} h @param {number} seed
 */
function seededUploads(h, seed){
    let state = seed >>> 0;
    const random = (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
        return state % below;
    };
    const names = textures(h, 6);
    const staging = 0x100000;
    for (let step = 0; step < 24; step++)
    {
        const name = names[random(names.length)];
        h.gl('glBindTexture', GL.TEXTURE_2D, name);
        h.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
        const at = staging + random(3) * 0x10000 + random(4096);
        const size = [64, 128, 256][random(3)];
        const kind = random(3);
        const length = kind === 1 ? size * size : size * size * 4;
        for (let offset = 0; offset < length; offset += 4096)
        {
            h.write(at + offset, Math.min(4096, length - offset), random(256));
        }
        if (kind === 0)
        {
            h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, size, size, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, at);
        }
        else if (kind === 1)
        {
            h.gl('glCompressedTexImage2DARB', GL.TEXTURE_2D, 0,
                GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, size, size, 0, length, at);
        }
        else
        {
            h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, size, size, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, 0);
            const part = size / 2;
            h.gl('glTexSubImage2D', GL.TEXTURE_2D, 0, random(part), random(part), part, part,
                GL.RGBA, GL.UNSIGNED_BYTE, at);
        }
        // The source written over at once, the next upload's.
        h.write(at, length, random(256));
        if (random(4) === 0)
        {
            drawEach(h, names);
        }
    }
    drawEach(h, names);
    h.play();
}

test('seeded uploads and updates hand the device, lent, the bytes the contexts that draw'
    + ' themselves hand it', async()=>{
    for (const seed of [1, 7, 42])
    {
        /** @type {any[][]} */
        const runs = [];
        for (const remote of [false, true])
        {
            const h = await harness({ remote });
            try
            {
                seededUploads(h, seed);
                runs.push(texelWrites(h));
                assert.deepEqual(h.losses, []);
            }
            finally
            {
                h.close();
            }
        }
        assert.ok(runs[0].length > 0);
        assert.deepEqual(runs[1], runs[0], `seed ${seed}`);
    }
});

test('a level\'s uploads from page-aligned sources put none of their texels in the'
    + ' batches', async()=>{
    const h = await harness();
    try
    {
        const names = textures(h, 8);
        let handed = 0;
        names.forEach((name, index)=>{
            h.gl('glBindTexture', GL.TEXTURE_2D, name);
            h.write(0x100000, 256 * 256 * 4, index + 1);
            if (index % 2 === 0)
            {
                h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 256, 256, 0, GL.RGBA,
                    GL.UNSIGNED_BYTE, 0x100000);
                handed += 256 * 256 * 4;
            }
            else
            {
                h.gl('glCompressedTexImage2DARB', GL.TEXTURE_2D, 0,
                    GL.COMPRESSED_RGBA_S3TC_DXT5_EXT, 256, 256, 0, 256 * 256, 0x100000);
                handed += 256 * 256;
            }
        });
        h.play();
        assert.equal(h.lentBy().texels, handed, 'every byte lent');
    }
    finally
    {
        h.close();
    }
});

test('a range is lent as it is, the pages it lies on held; pages that cannot be held lend'
    + ' nothing', ()=>{
    /** @type {[number, number][]} */
    const lent = [];
    const lender = /** @type {import('./lending.js').Lender} */ (/** @type {unknown} */ ({
        lend: (/** @type {number} */ address, /** @type {number} */ length)=>
            lent.push([address, length]) + 6,
        pieces: (/** @type {number} */ address, /** @type {number} */ length)=>[address, length],
        settled: ()=>false, claim: ()=>true }));
    /** @type {[number, number][]} */
    const held = [];
    const locker = createLocker({ lender,
        pages: { hold: (address, length)=>{
            held.push([address, length]);
            return true;
        } } });
    assert.deepEqual(locker.lendWhole(0x1800, 0x10), [{ address: 0x1800, length: 0x10, slot: 7 }]);
    assert.deepEqual(held, [[0x1000, 0x1000]], 'the one page it lies on');
    assert.deepEqual(locker.lendWhole(0x1ff0, 0x20), [{ address: 0x1ff0, length: 0x20, slot: 8 }]);
    assert.deepEqual(held[1], [0x1000, 0x2000], 'both pages it lies across');
    assert.deepEqual(lent, [[0x1800, 0x10], [0x1ff0, 0x20]], 'lent as it is');
    assert.deepEqual(locker.lendWhole(0x1800, 0), [], 'nothing to lend');
    const refused = createLocker({ lender, pages: { hold: ()=>false } });
    assert.deepEqual(refused.lendWhole(0, 1 << 20), [], 'pages that cannot be held are not lent');
    assert.equal(lent.length, 2, 'and not lent: a lend never sent would hold the stash');
});

// In a space a lend's pages lie where the frame table puts them: the reader reads them
// there, and a range over frames apart is lent as one lend a run of frames that lie
// together - refused whole, its call was fenced (a glBufferData of a heap block).
test('a lend is read where the frame table puts its pages, and frames apart are lent apart',
    async()=>{
        const { run, ram, lending, frames, placed, borrowing } = await lendingOver(0x80000,
            0x40000);
        const table = new Int32Array(ram.buffer, frames, 0x10000);
        // Frame 1's bytes two frames up; frame 2 apart from it, at its own place.
        table[1] = 0x20000;
        ram.fill(7, 0x30000, 0x30000 + 0x8000);
        const lender = createLender({ lending, identity: run.identity,
            ramAt: ram.byteOffset, ramBytes: ram.length, frames,
            lost: ()=>{} });
        const borrower = createBorrower(lending, placed, borrowing);
        const locker = createLocker({ lender, pages: { hold: ()=>true } });
        const lent = locker.lendWhole(0x10000, 0x8000);
        assert.equal(lent.length, 1, 'one frame, one lend');
        const { slot } = lent[0];
        assert.deepEqual([...borrower.begin(slot, 0x10000, 4)], [7, 7, 7, 7], 'read where it lies');
        borrower.done(slot);
        ram.fill(7, 0x30000, 0x40000);
        ram.fill(9, 0x20000, 0x30000);
        const apart = locker.lendWhole(0x1c000, 0x8000);
        assert.deepEqual(apart.map(({ address, length })=>[address, length]),
            [[0x1c000, 0x4000], [0x20000, 0x4000]], 'a lend each frame');
        assert.deepEqual([...borrower.begin(apart[0].slot, 0x1c000, 4)], [7, 7, 7, 7]);
        assert.deepEqual([...borrower.begin(apart[1].slot, 0x20000, 4)], [9, 9, 9, 9]);
    });

test('a write the played side never reads for is let through after the wait, said as a loss',
    ()=>{
        /** @type {string[]} */
        const losses = [];
        const holds = createPageHolds({ close: ()=>true, open: ()=>{},
            lost: detail=>losses.push(detail) });
        holds.hold(0x10000, 0x4000, { settled: ()=>false, wait: ()=>false });
        holds.writing(0x11000, 4);
        assert.equal(losses.length, 1);
        assert.match(losses[0], /did not/);
        assert.equal(holds.figures().holding, 0, 'the pages are let go');
    });

test('an access to a page whose reader is done opens every page of every hold that is done',
    ()=>{
        /** @type {Set<number>} */
        const closed = new Set();
        const holds = createPageHolds({
            close: (address, length)=>{
                for (let at = address; at < address + length; at += 4096)
                {
                    closed.add(at);
                }
                return true;
            },
            open: (address, length)=>{
                for (let at = address; at < address + length; at += 4096)
                {
                    closed.delete(at);
                }
            },
            lost: detail=>assert.fail(detail),
        });
        let read = false;
        const until = { settled: ()=>read, wait: ()=>assert.fail('no wait for a read done') };
        holds.hold(0x10000, 0x4000, until);
        holds.hold(0x20000, 0x4000, until);
        assert.equal(holds.faulted(0x30000), false, 'not a held page');
        read = true;
        assert.equal(holds.faulted(0x11000), true);
        assert.equal(closed.size, 0);
        assert.equal(holds.faulted(0x21000), false, 'opened by the first');
    });

/** What the device was handed for its buffers, in order. @param {Awaited<ReturnType<typeof harness>>} h */
const bufferWrites = h=>h.gpu.of('writeBuffer')
    .map(call=>Buffer.from(call.bytes ?? []).toString('base64'));

test('the data the program writes over right after glBufferData and glBufferSubData reaches'
    + ' the device as it was handed over, lent as the contexts that draw themselves take it',
async()=>{
    /** @type {string[][]} */
    const runs = [];
    for (const remote of [false, true])
    {
        const h = await harness({ remote });
        try
        {
            const staging = 0x100000;
            h.gl('glGenBuffersARB', 2, 0x3800);
            const [one, two] = [0, 1].map(at=>h.view.getUint32(0x3800 + at * 4, true));
            h.write(staging, 1 << 16, 0x31);
            h.gl('glBindBufferARB', GL.ARRAY_BUFFER, one);
            h.gl('glBufferDataARB', GL.ARRAY_BUFFER, 1 << 16, staging, GL.STATIC_DRAW);
            assert.equal(h.closed.size > 0, remote, 'held only where lent');
            h.write(staging, 1 << 16, 0x32);
            h.gl('glBindBufferARB', GL.ARRAY_BUFFER, two);
            h.gl('glBufferDataARB', GL.ARRAY_BUFFER, 1 << 17, 0, GL.DYNAMIC_DRAW);
            h.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 0x2000, 1 << 16, staging);
            h.write(staging, 1 << 16, 0x33);
            for (const name of [one, two])
            {
                h.gl('glBindBufferARB', GL.ARRAY_BUFFER, name);
                h.gl('glEnableClientState', GL.VERTEX_ARRAY);
                h.gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
                h.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            }
            h.play();
            if (remote)
            {
                assert.equal(h.lentBy().buffers, 2 << 16);
            }
            runs.push(bufferWrites(h));
            assert.deepEqual(h.losses, []);
        }
        finally
        {
            h.close();
        }
    }
    const handed = runs[0].map(bytes=>Buffer.from(bytes, 'base64'));
    assert.ok(handed.some(bytes=>bytes.length === 1 << 16 && bytes.every(byte=>byte === 0x31)),
        'the first data as it was');
    assert.ok(handed.some(bytes=>bytes.length >= 1 << 16 && bytes.includes(0x32)),
        'the update as it was');
    assert.ok(!handed.some(bytes=>bytes.includes(0x33)));
    assert.deepEqual(runs[1], runs[0]);
});

test('glBufferData from a block over frames placed apart lends the part in each frame where it'
    + ' lies, and its call waits for nothing', async()=>{
    const h = await harness({ apart: 2 });
    try
    {
        const source = 0x10000 + 0x8000;
        h.gl('glGenBuffersARB', 1, 0x3800);
        h.gl('glBindBufferARB', GL.ARRAY_BUFFER, h.view.getUint32(0x3800, true));
        h.gl('glBufferDataARB', GL.ARRAY_BUFFER, 0x10000, source, GL.STATIC_DRAW);
        h.play();
        assert.equal(h.sent().fences, 0, 'no fence');
        assert.equal(h.lentBy().buffers, 0x10000, 'all of it lent');
        assert.deepEqual(h.losses, []);
    }
    finally
    {
        h.close();
    }
});

test('a texture a display list holds is the source as it was at the list\'s compile, the source'
    + ' written over after it', async()=>{
    /** @type {string[][]} */
    const runs = [];
    for (const remote of [false, true])
    {
        const h = await harness({ remote });
        try
        {
            const staging = 0x100000;
            const [name] = textures(h, 1);
            h.gl('glBindTexture', GL.TEXTURE_2D, name);
            h.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            const list = h.gl('glGenLists', 1);
            h.write(staging, 128 * 128 * 4, 0x41);
            h.gl('glNewList', list, GL.COMPILE);
            h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 128, 128, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, staging);
            h.gl('glEndList');
            h.write(staging, 128 * 128 * 4, 0x42);
            h.gl('glCallList', list);
            h.write(staging, 128 * 128 * 4, 0x43);
            drawEach(h, [name]);
            h.play();
            runs.push(texelWrites(h).map(one=>one.bytes));
            assert.deepEqual(h.losses, []);
        }
        finally
        {
            h.close();
        }
    }
    assert.equal(runs[0].length, 1);
    assert.ok(Buffer.from(runs[0][0], 'base64').every(byte=>byte === 0x41));
    assert.deepEqual(runs[1], runs[0]);
});
