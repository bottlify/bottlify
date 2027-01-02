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
import { NumberList } from '../internal/number-list.js';
import { createOpengl } from '../opengl/exports.js';
import { GL } from '../opengl/constants.js';
import { createBackend } from '../webgpu/backend.js';
import { createFakeDevice } from '../webgpu/internal/checked-device.fixture.js';
import { createReceiver, createSender } from './channel.js';
import { fencedLine } from './connect.js';
import { CALLS_BYTES, REPLIES_BYTES, createRingMemory } from './ring.js';
import { playedOpengl, recordedOpengl } from './opengl.js';
import { SHORT, createLocker } from './fence.js';
import { createPageHolds } from '../../memory/internal/page-holds.js';
import { roomy, testScratch } from '../../cache/testing.fixture.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { STASH_BYTES, createBorrower, createLender } from './lending.js';
import { lendingOver } from './lending.fixture.js';
import { serveWhileWaiting } from '@bottlify/cellar';
import { createWriteStamps } from './write-stamps.js';
import { createGpuRenderer } from '../opengl/gpu.js';
import { glRun } from '../opengl/run.fixture.js';

/**
 * A program's OpenGL over a recorded root and a played one on one thread, its
 * memory a RAM in a run's memory, the played side's batches played when the
 * program asks (`play`).
 *
 * @param {{ remote?: boolean, holdsWait?: boolean, apart?: number, watch?: boolean,
 *     stack?: { address: number, length: number },
 *     keepFrames?: import('./read-back.js').KeepFrames }} [options]
 *     `remote` false: the contexts draw themselves, no played side, the reference;
 *     `holdsWait` false: a write over a held page goes on at once, as a program's would
 *     with no lock; `apart`, a frame placed apart from the one before it; `watch`, the
 *     engine's write watch over the program's writes (`watchWrites`); `stack`, a range whose
 *     stores test no page, as a thread's stack's through esp, so no hold stops them;
 *     `keepFrames`, the memory layer's, with which nothing can be lent
 */
async function harness({ remote = true, holdsWait = true, apart = -1, watch = false,
    stack = { address: 0, length: 0 }, keepFrames = undefined } = {})
{
    // The frame table in the RAM's last 256 KiB, every frame where it is but `apart`,
    // whose bytes lie a frame up from it: a space's heap over frames placed apart.
    const { run, ram: bytes, lending, frames, placed, borrowing } = await lendingOver(32 << 20,
        apart < 0 ? -1 : (32 << 20) - 0x40000);
    const stamps = createWriteStamps(run);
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
        untested: (address, length)=>address < stack.address + stack.length
            && stack.address < address + length,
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
        run: glRun,
        guest: portOver(bytes, {
            /** @param {number} address @param {Uint8Array} data */
            writeBytes(address, data){
                holds.writing(address, data.length);
                bytes.set(data, address);
                stamps.mark(address, data.length);
            },
        }),
        holds: roomy.api.hold,
        watchWrites: watch ? stamps.watch : undefined,
        scratch: { allocate: (/** @type {number} */ length)=>{
            const at = next;
            next += length + 15 & ~15;
            return at;
        } },
        screen: ()=>({ width: 64, height: 64 }),
        present: ()=>{},
        backend: ()=>backend,
        createRenderer: createGpuRenderer,
        createSampler: (/** @type {any} */ descriptor)=>({ kind: 'sampler', descriptor }),
        frameQueued: ()=>null,
        remote: remote ? (/** @type {any} */ factory, /** @type {any} */ services)=>{
            const rings = { calls: createRingMemory({ capacity: CALLS_BYTES, align: 8 }),
                replies: createRingMemory({ capacity: REPLIES_BYTES, align: 8 }) };
            const played = playedOpengl(factory, { ...services,
                writeBack: (/** @type {number} */ address, /** @type {Uint8Array} */ data)=>
                    receiver?.writeBack(address, data),
                borrower: /** @type {import('./lending.js').Borrower} */ (borrower) });
            receiver = createReceiver({ played: /** @type {any} */ (played), rings, serve: false });
            // One thread is both sides: a fence is played as it waits.
            sender = createSender({ rings, lending: lent, keepFrames,
                whileFull: keepFrames && (()=>receiver?.take()),
                on: { wrote: services.guest.setBytes,
                    divergence: (_, detail)=>losses.push(detail) } });
            return recordedOpengl(factory, services, /** @type {any} */ (sender),
                keepFrames ? ()=>null : holdsWait ? holds.hold : ()=>({ lend: -1 }));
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
            stamps.mark(address, length);
        },
        /**
         * The program stores `values` at `address`, as `write` does.
         *
         * @param {number} address @param {ArrayLike<number>} values @param {1 | 2 | 4} size
         */
        store(address, values, size){
            const length = values.length * size;
            holds.writing(address, length);
            for (let index = 0; index < values.length; index++)
            {
                const at = address + index * size;
                if (size === 4)
                {
                    view.setUint32(at, values[index], true);
                }
                else if (size === 2)
                {
                    view.setUint16(at, values[index], true);
                }
                else
                {
                    bytes[at] = values[index];
                }
            }
            stamps.mark(address, length);
        },
        /** What the played side has been sent, played: what a thread of its own would do. */
        take: ()=>receiver?.take(),
        /** Everything recorded played. */
        play(){
            sender?.flush();
            receiver?.take();
        },
        /** @param {number} address @param {Uint8Array} data */
        writeBack(address, data){
            receiver?.writeBack(address, data);
            sender?.take();
        },
        lentBy: ()=>/** @type {any} */ (sender).lentBy(),
        sent: ()=>/** @type {any} */ (sender).sent(),
        fencedFor: ()=>/** @type {any} */ (sender).fencedFor(),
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

test('a graphics read-back settles a held guest page before overwriting it', async()=>{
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
        assert.ok(h.closed.has(staging / 4096));
        h.writeBack(staging + 1, new Uint8Array(64).fill(0x22));
        assert.equal(h.closed.has(staging / 4096), false);
        assert.equal(h.bytes[staging + 1], 0x22, 'the result reached guest memory');
        drawEach(h, [name]);
        h.play();
        const writes = h.gpu.of('writeTexture');
        assert.equal(writes.length, 1);
        assert.ok(writes[0].bytes.every((/** @type {number} */ byte)=>byte === 0x11),
            'the earlier lend still reads its original bytes');
        assert.deepEqual(h.losses, []);
    }
    finally
    {
        h.close();
    }
});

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

test('an upload the stash has no room for is lent with none, and the program\'s next write'
    + ' over its source waits for its read: it changes nothing', async()=>{
    const h = await harness();
    // The played side plays while the program's thread waits, as its own thread would.
    const stop = serveWhileWaiting(()=>h.take());
    try
    {
        const staging = 0x100000;
        const names = textures(h, 5);
        // Four sources of 4 MiB lent and not yet read fill the stash: the fifth takes no
        // room, and the write over its source waits for its read.
        names.forEach((name, index)=>{
            h.gl('glBindTexture', GL.TEXTURE_2D, name);
            h.gl('glTexParameteri', GL.TEXTURE_2D, GL.TEXTURE_MIN_FILTER, GL.LINEAR);
            h.write(staging, 4 << 20, 0x11 * (index + 1));
            h.gl('glTexImage2D', GL.TEXTURE_2D, 0, GL.RGBA, 1024, 1024, 0, GL.RGBA,
                GL.UNSIGNED_BYTE, staging);
        });
        assert.equal(h.lentBy().texels, 5 * (4 << 20), 'all five lent, the fifth with no room');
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
        stop();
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

/** The range as one run. @param {number} address @param {number} length @param {NumberList} into */
const onePiece = (address, length, into)=>{
    into.clear();
    into.push(address);
    into.push(length);
};

test('a range is lent as it is, the pages it lies on held; a long one whose pages cannot be held'
    + ' is not lent', ()=>{
    /** @type {[number, number][]} */
    const lent = [];
    const lender = /** @type {import('./lending.js').Lender} */ (/** @type {unknown} */ ({
        lend: (/** @type {number} */ address, /** @type {number} */ length)=>
            lent.push([address, length]) + 6,
        pieces: onePiece,
        claim: ()=>true, reader: {} }));
    /** @type {[number, number][]} */
    const held = [];
    const locker = createLocker({ lender,
        pages: { hold: (address, length)=>{
            held.push([address, length]);
            return { lend: -1 };
        } } });
    const into = new NumberList();
    assert.equal(locker.lendWhole(0x1800, 0x10, undefined, into), 0x10);
    assert.deepEqual(into.slice(), [0x1800, 0x10, 7], 'its address, length and slot on the array');
    assert.deepEqual(held, [[0x1000, 0x1000]], 'the one page it lies on');
    assert.equal(locker.lendWhole(0x1ff0, 0x20, undefined, into), 0x20);
    assert.deepEqual(into.slice(), [0x1800, 0x10, 7, 0x1ff0, 0x20, 8], 'put after the one before');
    assert.deepEqual(held[1], [0x1000, 0x2000], 'both pages it lies across');
    assert.deepEqual(lent, [[0x1800, 0x10], [0x1ff0, 0x20]], 'lent as it is');
    assert.equal(locker.lendWhole(0x1800, 0, undefined, into), 0, 'nothing to lend');
    const refused = createLocker({ lender, pages: { hold: ()=>null } });
    into.clear();
    assert.equal(refused.lendWhole(0, 2 << 20, undefined, into), 0);
    assert.deepEqual(into.slice(), [], 'pages that cannot be held are not lent');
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
        const locker = createLocker({ lender, pages: { hold: ()=>({ lend: -1 }) } });
        const lent = new NumberList();
        locker.lendWhole(0x10000, 0x8000, undefined, lent);
        assert.equal(lent.length, 3, 'one frame, one lend');
        /** The first bytes of a lend, read. @param {number} lend */
        const first = lend=>{
            const into = new Uint8Array(0x8000);
            assert.ok(borrower.lends.copyInto(lend, into));
            return [...into.subarray(0, 4)];
        };
        assert.deepEqual(first(lent.at(2)), [7, 7, 7, 7], 'read where it lies');
        ram.fill(7, 0x30000, 0x40000);
        ram.fill(9, 0x20000, 0x30000);
        const apart = new NumberList();
        locker.lendWhole(0x1c000, 0x8000, undefined, apart);
        assert.deepEqual([0, 1, 3, 4].map(at=>apart.at(at)),
            [0x1c000, 0x4000, 0x20000, 0x4000], 'a lend each frame');
        assert.deepEqual(first(apart.at(2)), [7, 7, 7, 7]);
        assert.deepEqual(first(apart.at(5)), [9, 9, 9, 9]);
    });

test('a write the played side never reads for is let through after the wait, said as a loss',
    ()=>{
        /** @type {string[]} */
        const losses = [];
        const holds = createPageHolds({ close: ()=>true, open: ()=>{},
            lost: detail=>losses.push(detail) });
        holds.hold(0x10000, 0x4000, { reads: ()=>0, kindOf: ()=>'texels', claim: ()=>false,
            readsInPlace: ()=>true, closed: ()=>false });
        holds.writing(0x11000, 4);
        assert.equal(losses.length, 1);
        assert.match(losses[0], /did not/);
        assert.equal(holds.figures().timedOut, 1);
    });

test('a range written again each frame, its lend read by then, is neither copied nor faulted for:'
    + ' a batch sent and a frame played open what was read', async t=>{
    const { run, ram, lending, placed, borrowing } = await lendingOver(STASH_BYTES + 0x10000);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, placed, borrowing);
    t.after(()=>{
        lender.close();
        borrower.close();
    });
    /** @type {Set<number>} */
    const closed = new Set();
    const pages = createPageHolds({ close: address=>!!closed.add(address),
        open: address=>void closed.delete(address), lost: detail=>assert.fail(detail) });
    const locker = createLocker({ lender, pages });
    const sent = new NumberList();
    const read = new Uint8Array(0x1000);
    for (let frame = 0; frame < 20; frame++)
    {
        sent.clear();
        for (let model = 0; model < 6; model++)
        {
            const at = model * 0x1000;
            if (closed.has(at))
            {
                pages.faulted(at);
            }
            ram.fill(frame + model, at, at + 0x1000);
            assert.equal(locker.lendWhole(at, 0x1000, 'buffers', sent), 0x1000);
        }
        lender.sent();
        assert.equal(closed.size, 6, 'held until read');
        for (let model = 0; model < 6; model++)
        {
            assert.ok(borrower.lends.copyInto(sent.at(model * 3 + 2), read));
            assert.ok(read.every(value=>value === frame + model));
        }
        // Either is enough.
        (frame & 1 ? lender.sent : lender.played)();
    }
    assert.equal(pages.figures().faulted, 0);
    assert.equal(lender.diagnostics().stashed, 0);
});

test('an access to a page whose reader is done opens it, and the ranges looked at with it',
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
        const reader = { reads: ()=>(read ? -1 : 0), kindOf: ()=>'other',
            claim: ()=>assert.fail('no claim of a read done'), readsInPlace: ()=>!read,
            closed: ()=>false };
        holds.hold(0x10000, 0x4000, reader);
        holds.hold(0x20000, 0x4000, reader);
        read = true;
        assert.equal(holds.faulted(0x11000), true);
        assert.equal(closed.size, 0, 'every page of every range nothing reads');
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

for (const missing of [0, 2])
{
    test(`what cannot be lent is kept where it lies until the played side has read it, ${missing}`
        + ' frames of it gone for good', async()=>{
        /** @type {string[]} */
        const kept = [];
        /** @type {() => number} */
        let batches = ()=>0;
        const h = await harness({ keepFrames: (address, length)=>{
            kept.push(`${address} ${length} before ${batches()} batches`);
            return { missing, letGo(){
                kept.push(`let go after ${batches()}`);
                // As a frame that went, another's bytes in its place.
                h.bytes.fill(0xee, address, address + length);
            } };
        } });
        batches = ()=>h.sent().batches;
        try
        {
            h.gl('glGenBuffersARB', 1, 0x3800);
            h.gl('glBindBufferARB', GL.ARRAY_BUFFER, h.view.getUint32(0x3800, true));
            // Longer than is copied where its pages cannot be held.
            const length = 0x108000;
            h.write(0x10000, length, 0x5a);
            const before = batches();
            h.gl('glBufferDataARB', GL.ARRAY_BUFFER, length, 0x10000, GL.STATIC_DRAW);
            assert.deepEqual(kept, [`65536 ${length} before ${before} batches`,
                `let go after ${before + 1}`]);
            h.gl('glEnableClientState', GL.VERTEX_ARRAY);
            h.gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            h.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            h.play();
            const given = bufferWrites(h).map(bytes=>Buffer.from(bytes, 'base64'));
            assert.ok(given.some(bytes=>bytes.equals(Buffer.alloc(length, 0x5a))));
            assert.ok(!given.some(bytes=>bytes.includes(0xee)));
            const { fences, unlent, fenceMs } = h.sent();
            assert.deepEqual({ fences, unlent }, { fences: 1, unlent: length });
            const { ms, mostMs, ...one } = h.fencedFor()['pages not held, past 1 MiB'];
            assert.deepEqual(one, { fences: 1, bytes: length, kind: 'buffers' });
            assert.ok(ms === fenceMs && mostMs === ms);
            assert.match(fencedLine([h, h]), new RegExp('^pages not held, past 1 MiB 2 \\(.* ms,'
                + ` at most .* for ${length} bytes of buffers\\)$`));
            assert.equal(h.losses.length, missing > 0 ? 1 : 0);
            missing > 0 && assert.match(h.losses[0], /2 frames of 1081344 bytes at 0x10000/);
        }
        finally
        {
            h.close();
        }
    });
}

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

/**
 * What each draw of the frames submitted so far drew, but the frame's showing: every
 * vertex it reached, by the bytes of each vertex buffer slot at the index the draw
 * read, as the buffers hold them now - a draw given bytes that a later write changed
 * in place shows it.
 *
 * @param {Awaited<ReturnType<typeof harness>>} h
 * @returns {string[][]}
 */
const drawnVertices = h=>{
    /** @type {any} */
    let pipeline = null;
    /** @type {any} */
    let index = null;
    /** @type {Map<number, { buffer: any, offset: number }>} */
    const slots = new Map();
    /** @type {string[][]} */
    const draws = [];
    /** @param {number} vertex */
    const vertexBytes = vertex=>(pipeline?.descriptor?.vertex?.buffers ?? []).map(
        (/** @type {any} */ layout, /** @type {number} */ slot)=>{
            const bound = slots.get(slot);
            const at = (bound?.offset ?? 0) + vertex * layout.arrayStride;
            return Buffer.from(bound?.buffer.bytes?.subarray(at, at + layout.arrayStride) ?? [])
                .toString('hex');
        }).join('/');
    for (const call of h.gpu.calls)
    {
        if (call.op === 'setPipeline')
        {
            pipeline = call.pipeline;
        }
        else if (call.op === 'setVertexBuffer')
        {
            slots.set(call.slot, { buffer: call.buffer, offset: call.offset ?? 0 });
        }
        else if (call.op === 'setIndexBuffer')
        {
            index = call;
        }
        else if (call.op === 'drawIndexed')
        {
            const [count, , first, base] = call.args;
            const size = index.format === 'uint32' ? 4 : 2;
            const view = new DataView(index.buffer.bytes.buffer, index.buffer.bytes.byteOffset);
            draws.push(Array.from({ length: count }, (_, at)=>{
                const where = index.offset + (first + at) * size;
                return vertexBytes(base + (size === 4 ? view.getUint32(where, true)
                    : view.getUint16(where, true)));
            }));
        }
        else if (call.op === 'draw' && pipeline?.descriptor?.label !== 'gl:show')
        {
            const [count, , first] = call.args;
            draws.push(Array.from({ length: count }, (_, at)=>vertexBytes(first + at)));
        }
    }
    return draws;
};

/** Client arrays a test draws from: indices, and four float2 vertices. */
const INDICES = 0x200000;
const VERTICES = 0x210000;
const TRIANGLES = [0, 1, 2, 2, 1, 3];
const TURNED = [3, 1, 2, 2, 1, 0];

/**
 * The client arrays a test draws from, set and stored.
 *
 * @param {Awaited<ReturnType<typeof harness>>} h
 */
const clientArrays = h=>{
    h.store(VERTICES, [0, 0, 0x3f800000, 0, 0, 0x3f800000, 0x3f800000, 0x3f800000], 4);
    h.store(INDICES, TRIANGLES, 2);
    h.gl('glEnableClientState', GL.VERTEX_ARRAY);
    h.gl('glVertexPointer', 2, GL.FLOAT, 0, VERTICES);
};

/** @param {Awaited<ReturnType<typeof harness>>} h */
const drawClient = h=>h.gl('glDrawElements', GL.TRIANGLES, 6, GL.UNSIGNED_SHORT, INDICES);

/**
 * The frame swapped and played, and waited for until the device was given it: its
 * pipelines are made in promises.
 *
 * @param {Awaited<ReturnType<typeof harness>>} h
 */
const finish = async h=>{
    const submitted = h.gpu.count('submit');
    h.gl('wglSwapBuffers', 0x900d);
    h.play();
    for (let turn = 0; turn < 1000 && h.gpu.count('submit') === submitted; turn++)
    {
        await new Promise(resolve=>setTimeout(resolve, 0));
        h.play();
    }
    assert.ok(h.gpu.count('submit') > submitted, 'the frame reached the device');
};

test('two draws from client arrays the program has not written since lend them once',
    async()=>{
        const h = await harness({ watch: true });
        try
        {
            clientArrays(h);
            drawClient(h);
            drawClient(h);
            await finish(h);
            assert.equal(h.lentBy().arrays, TRIANGLES.length * 2 + 4 * 8,
                'the indices and the vertices lent once');
            const drawn = drawnVertices(h);
            assert.equal(drawn.length, 2);
            assert.deepEqual(drawn[1], drawn[0], 'the second draw drew what the first did');
            assert.deepEqual(h.losses, []);
        }
        finally
        {
            h.close();
        }
    });

test('a write between two draws from client indices lends them again, and the second draw'
    + ' reads the new ones', async()=>{
    const h = await harness({ watch: true });
    try
    {
        clientArrays(h);
        drawClient(h);
        h.store(INDICES, TURNED, 2);
        drawClient(h);
        await finish(h);
        assert.equal(h.lentBy().arrays, TRIANGLES.length * 2 * 2 + 4 * 8,
            'the indices lent again, the vertices once');
        const [before, after] = drawnVertices(h);
        assert.equal(after[0], before[5], 'the second draw starts at the first one\'s last vertex');
        assert.notDeepEqual(after, before);
        assert.deepEqual(h.losses, []);
    }
    finally
    {
        h.close();
    }
});

test('a write right after a draw from kept client indices leaves what that draw drew',
    async()=>{
        const h = await harness({ watch: true });
        try
        {
            clientArrays(h);
            drawClient(h);
            await finish(h);
            const lent = h.lentBy().arrays;
            const [first] = drawnVertices(h);
            h.gpu.reset();
            drawClient(h);
            assert.equal(h.lentBy().arrays, lent, 'kept: nothing lent');
            // Before the played side has played it, and in its frame.
            h.store(INDICES, TURNED, 2);
            drawClient(h);
            await finish(h);
            const [kept, turned] = drawnVertices(h);
            assert.deepEqual(kept, first, 'the kept draw drew the indices it was given');
            assert.equal(turned[0], first[5], 'the next draw the new ones');
            assert.deepEqual(h.losses, []);
        }
        finally
        {
            h.close();
        }
    });

/**
 * A seeded program of draws from client arrays and buffer objects, the program
 * writing its arrays and the buffers' sources between them: every vertex its draws
 * drew, in order. `alone`: each draw a frame of its own, submitted before the next
 * call - the reference, where no write can reach a draw not yet submitted.
 *
 * @param {Awaited<ReturnType<typeof harness>>} h @param {number} seed
 * @param {boolean} [alone]
 * @returns {Promise<string[]>}
 */
async function seededDraws(h, seed, alone = false){
    let state = seed;
    const next = (/** @type {number} */ below)=>{
        state = (Math.imul(state, 1103515245) + 12345) >>> 0;
        return (state >>> 8) % below;
    };
    const VERTEX_COUNT = 16;
    // Two vertex arrays and four index lists in client memory, one of them 32-bit.
    const arrays = [0x220000, 0x221000];
    /** @type {{ at: number, type: number, size: 2 | 4 }[]} */
    const lists = [{ at: 0x230000, type: GL.UNSIGNED_SHORT, size: 2 },
        { at: 0x230040, type: GL.UNSIGNED_SHORT, size: 2 },
        { at: 0x231000, type: GL.UNSIGNED_INT, size: 4 },
        { at: 0x232000, type: GL.UNSIGNED_SHORT, size: 2 }];
    const COUNT = 6;
    const vertices = ()=>Array.from({ length: VERTEX_COUNT * 2 },
        ()=>(0x3f000000 + next(0x800000)) >>> 0);
    for (const at of arrays)
    {
        h.store(at, vertices(), 4);
    }
    for (const list of lists)
    {
        h.store(list.at, Array.from({ length: COUNT }, ()=>next(VERTEX_COUNT)), list.size);
    }
    h.gl('glGenBuffersARB', 1, 0x3800);
    const buffer = h.view.getUint32(0x3800, true);
    const staging = 0x240000;
    h.store(staging, vertices(), 4);
    h.gl('glBindBufferARB', GL.ARRAY_BUFFER, buffer);
    h.gl('glBufferDataARB', GL.ARRAY_BUFFER, VERTEX_COUNT * 8, staging, GL.DYNAMIC_DRAW);
    h.gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
    h.gl('glEnableClientState', GL.VERTEX_ARRAY);
    /** @type {string[]} */
    const drawn = [];
    const swap = async()=>{
        await finish(h);
        // Two draws the renderer joined into one draw the same vertices.
        drawn.push(...drawnVertices(h).flat());
        h.gpu.reset();
    };
    for (let frame = 0; frame < 4; frame++)
    {
        for (let step = 0; step < 24; step++)
        {
            if (alone)
            {
                await swap();
            }
            const what = next(10);
            if (what < 5)
            {
                const fromBuffer = next(4) === 0;
                h.gl('glBindBufferARB', GL.ARRAY_BUFFER, fromBuffer ? buffer : 0);
                h.gl('glVertexPointer', 2, GL.FLOAT, 0, fromBuffer ? 0 : arrays[next(2)]);
                h.gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
                h.gl('glShadeModel', next(5) === 0 ? GL.FLAT : GL.SMOOTH);
                const list = lists[next(lists.length)];
                h.gl('glDrawElements', next(4) === 0 ? GL.TRIANGLE_STRIP : GL.TRIANGLES, COUNT,
                    list.type, list.at);
            }
            else if (what < 6)
            {
                h.gl('glVertexPointer', 2, GL.FLOAT, 0, arrays[next(2)]);
                h.gl('glDrawArrays', GL.TRIANGLES, next(4), 6);
            }
            else if (what < 8)
            {
                const list = lists[next(lists.length)];
                h.store(list.at + next(COUNT) * list.size, [next(VERTEX_COUNT)], list.size);
            }
            else if (what < 9)
            {
                h.store(arrays[next(2)] + next(VERTEX_COUNT * 2) * 4,
                    [(0x3f000000 + next(0x800000)) >>> 0], 4);
            }
            else
            {
                h.store(staging + next(VERTEX_COUNT) * 8, vertices().slice(0, 2), 4);
                h.gl('glBindBufferARB', GL.ARRAY_BUFFER, buffer);
                h.gl('glBufferSubDataARB', GL.ARRAY_BUFFER, 0, VERTEX_COUNT * 8, staging);
                h.gl('glBindBufferARB', GL.ARRAY_BUFFER, 0);
            }
        }
        await swap();
    }
    return drawn;
}

// The gate of the kept client ranges: a draw binding a range the played side kept,
// lent once until written, draws what a draw handed every range draws.
test('seeded draws from client arrays and buffers written between them draw the same, kept or'
    + ' handed over at every draw, as each drawn alone', async()=>{
    for (let seed = 1; seed <= 12; seed++)
    {
        /** @type {string[][]} */
        const runs = [];
        /** @type {number[]} */
        const arrays = [];
        for (const arm of [{ remote: false, watch: true, alone: true },
            { remote: true, watch: false }, { remote: true, watch: true }])
        {
            const h = await harness(arm);
            try
            {
                runs.push(await seededDraws(h, seed, arm.alone));
                assert.deepEqual(h.losses, [], `seed ${seed}: nothing lost`);
                if (arm.remote)
                {
                    arrays.push(h.lentBy().arrays ?? 0);
                }
            }
            finally
            {
                h.close();
            }
        }
        assert.ok(runs[0].length > 0, `seed ${seed} drew`);
        assert.deepEqual(runs[1], runs[0], `seed ${seed}: handed over every draw, as drawn alone`);
        assert.deepEqual(runs[2], runs[0], `seed ${seed}: kept, as drawn alone`);
        assert.ok(arrays[1] < arrays[0], `seed ${seed}: kept ranges lent less`
            + ` (${arrays[1]} of ${arrays[0]} bytes)`);
    }
});

test('glBufferData from a thread\'s stack, whose stores no hold stops, reaches the device as it'
    + ' was handed over though the program stores over it at once, and its call waits for'
    + ' nothing', async()=>{
    // A stack array a caller filled: the next call's frame grows down over its end, and a
    // translated store through esp tests no page, so nothing holds it.
    const source = 0x109960;
    const length = 90752;
    const stack = { address: 0x100000, length: 0x20000 };
    /** @type {string[][]} */
    const runs = [];
    for (const remote of [false, true])
    {
        const h = await harness({ remote, stack });
        try
        {
            h.bytes.fill(0x41, source, source + length);
            h.gl('glGenBuffersARB', 1, 0x3800);
            h.gl('glBindBufferARB', GL.ARRAY_BUFFER, h.view.getUint32(0x3800, true));
            h.gl('glBufferDataARB', GL.ARRAY_BUFFER, length, source, GL.STATIC_DRAW);
            assert.equal(h.closed.size, 0, 'no page of the stack closed');
            h.bytes.fill(0x7e, source + length - 96, source + length + 64);
            h.gl('glEnableClientState', GL.VERTEX_ARRAY);
            h.gl('glVertexPointer', 2, GL.FLOAT, 0, 0);
            h.gl('glDrawArrays', GL.TRIANGLES, 0, 3);
            h.play();
            if (remote)
            {
                assert.equal(h.sent().fences, 0, 'no fence');
                assert.equal(h.lentBy().buffers, length, 'lent whole');
                assert.equal(h.holds.figures().untested, 1);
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
    assert.ok(handed.some(bytes=>bytes.length >= length && bytes.subarray(0, length)
        .every(byte=>byte === 0x41)), 'the data as it was handed over');
    assert.deepEqual(runs[1], runs[0]);
});

test('a range the program writes again before each lend is read is copied as it is lent,'
    + ' and held where the stash has no room', async t=>{
    const { run, ram, lending, placed, borrowing } = await lendingOver(STASH_BYTES + 0x10000);
    const at = STASH_BYTES;
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, placed, borrowing);
    t.after(()=>{
        lender.close();
        borrower.close();
    });
    /** @type {Set<number>} */
    const closed = new Set();
    const pages = createPageHolds({ close: address=>!!closed.add(address),
        open: address=>void closed.delete(address), lost: detail=>assert.fail(detail) });
    const locker = createLocker({ lender, pages });
    /** The program's store of `value`, which faults where the page is held. @param {number} value */
    const store = value=>{
        if (closed.has(at))
        {
            pages.faulted(at + 4);
        }
        ram.fill(value, at, at + 16);
    };
    const sent = new NumberList();
    for (let frame = 0; frame < 6; frame++)
    {
        store(frame);
        assert.equal(locker.lendWhole(at, 16, 'arrays', sent), 16);
        lender.sent();
    }
    store(9);
    for (let frame = 0; frame < 6; frame++)
    {
        const read = new Uint8Array(16);
        assert.ok(borrower.lends.copyInto(sent.at(frame * 3 + 2), read));
        assert.deepEqual([...new Set(read)], [frame], 'as it was lent');
    }
    assert.equal(pages.figures().faulted, 1, 'the first lend\'s alone');
    assert.equal(lender.diagnostics().stashedAtOnce, 5);
    // The stash full of a lend not read: held, and the store's claim waits as before.
    assert.ok(lender.lend(0, STASH_BYTES, 'other', true) >= 0);
    assert.equal(locker.lendWhole(at, 16, 'arrays', sent), 16);
    assert.equal(closed.has(at), true);
});

test('a range whose pages cannot be held is copied as it is lent, up to a mebibyte, and where the'
    + ' stash has room; else its call is fenced', async t=>{
    const { run, ram, lending, placed, borrowing } = await lendingOver(STASH_BYTES);
    const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
        ramBytes: ram.length, lost: detail=>assert.fail(detail) });
    const borrower = createBorrower(lending, placed, borrowing);
    t.after(()=>{
        lender.close();
        borrower.close();
    });
    const pages = createPageHolds({ close: ()=>'closed', open: ()=>{},
        lost: detail=>assert.fail(detail) });
    const locker = createLocker({ lender, pages });
    const sent = new NumberList();
    ram.fill(5, 0x100, 0x100 + 9000);
    assert.equal(locker.lendWhole(0x100, 9000, 'texels', sent), 9000);
    ram.fill(0xee, 0x100, 0x100 + 9000);
    const read = new Uint8Array(9000);
    assert.ok(borrower.lends.copyInto(sent.at(2), read));
    assert.deepEqual([...new Set(read)], [5], 'as it was lent');
    assert.equal(locker.lendWhole(0, (1 << 20) + 1, 'texels', sent), 0, 'longer than is copied');
    assert.ok(lender.lend(0, STASH_BYTES, 'other', true) >= 0, 'all of it, and not read');
    assert.equal(locker.lendWhole(0, 1 << 20, 'texels', sent), 0, 'no room');
    assert.equal(sent.length, 3);
    assert.equal(lender.diagnostics().stashRoomless, 1);
});

test('a stack lend made ahead cannot be published without room for its immediate copy',
    async t=>{
        const at = STASH_BYTES;
        const { run, ram, lending, placed, borrowing } = await lendingOver(at + 0x10000);
        /** @type {string[]} */
        const losses = [];
        const lender = createLender({ lending, identity: run.identity,
            ramAt: ram.byteOffset, ramBytes: ram.length, recordOpen: ()=>true,
            lost: detail=>losses.push(detail) });
        const borrower = createBorrower(lending, placed, borrowing);
        t.after(()=>{
            lender.close();
            borrower.close();
        });
        const pages = createPageHolds({ untested: address=>address === at,
            close: ()=>assert.fail('an untested page cannot be held'), open: ()=>{},
            lost: detail=>losses.push(detail) });
        const locker = createLocker({ lender, pages });
        const full = lender.lend(0, STASH_BYTES, 'other', true);
        assert.ok(full >= 0);
        lender.sent();
        const sent = new NumberList();
        assert.equal(locker.lendWhole(at, 4, 'outside', sent, true), 0);
        assert.deepEqual(sent.slice(), []);
        assert.equal(lender.unsent(), false);
        assert.equal(lender.reader.reads(at, 4), -1);
        assert.equal(lender.diagnostics().stashRoomless, 1);
        assert.equal(lender.diagnostics().aheadRoomless, 0);
        assert.equal(lender.diagnostics().stashedAtOnce, 0);
        assert.deepEqual(losses, []);
        // Once the played side caught up the retry must preserve the stack bytes.
        assert.ok(borrower.lends.borrow(full, ()=>{}));
        ram.set([1, 2, 3, 4], at);
        assert.equal(locker.lendWhole(at, 4, 'outside', sent, true), 4);
        lender.sent();
        ram.fill(9, at, at + 4);
        const read = new Uint8Array(4);
        assert.ok(borrower.lends.copyInto(sent.at(2), read));
        assert.deepEqual([...read], [1, 2, 3, 4]);
        assert.equal(lender.diagnostics().stashedAtOnce, 1);
        assert.deepEqual(losses, []);
    });

for (const room of [true, false])
{
    test('a range is read as it was lent, whatever its length and whatever is stored beside it'
        + ` or over it since${room ? '' : ', the stash full'}`, async t=>{
        const { run, ram, lending, placed, borrowing } = await lendingOver(STASH_BYTES + 0x80000);
        const lender = createLender({ lending, identity: run.identity, ramAt: ram.byteOffset,
            ramBytes: ram.length, lost: detail=>assert.fail(detail) });
        const borrower = createBorrower(lending, placed, borrowing);
        t.after(()=>{
            lender.close();
            borrower.close();
        });
        /** @type {Set<number>} */
        const closed = new Set();
        /** @param {number} address @param {number} length @param {(page: number) => void} each */
        const pagesOf = (address, length, each)=>{
            for (let page = address >>> 12; page * 4096 < address + length; page++)
            {
                each(page);
            }
        };
        const pages = createPageHolds({ close: (address, length)=>{
            pagesOf(address, length, page=>closed.add(page));
            return true;
        }, open: (address, length)=>pagesOf(address, length, page=>closed.delete(page)),
        lost: detail=>assert.fail(detail) });
        const locker = createLocker({ lender, pages, alone: true });
        let state = room ? 77 : 1077;
        /** @param {number} n */
        const pick = n=>{
            state = (Math.imul(state, 1103515245) + 12345) >>> 0;
            return (state >>> 8) % n;
        };
        const from = STASH_BYTES;
        if (!room)
        {
            assert.ok(lender.lend(0, STASH_BYTES, 'other', true) >= 0);
        }
        /** @type {{ slot: number, was: Uint8Array }[]} */
        let out = [];
        const readAll = ()=>{
            for (const { slot, was } of out)
            {
                const read = new Uint8Array(was.length);
                assert.ok(borrower.lends.copyInto(slot, read));
                assert.equal(Buffer.compare(read, was), 0, `${was.length} bytes as they were lent`);
            }
            out = [];
        };
        const sent = new NumberList();
        for (let step = 0; step < 600; step++)
        {
            const length = [1 + pick(600), SHORT - 1 + pick(3), SHORT + pick(9000),
                4096 * (1 + pick(6))][pick(4)];
            const at = from + pick(0x80000 - length);
            sent.clear();
            assert.equal(locker.lendWhole(at, length, 'arrays', sent), length);
            out.push({ slot: sent.at(2), was: ram.slice(at, at + length) });
            lender.sent();
            // The program's stores, over it and on the same pages beside it.
            for (let stores = room ? pick(4) : 0; stores > 0; stores--)
            {
                const to = Math.min(from + 0x80000 - 64,
                    Math.max(from, at - 64 + pick(length + 128)));
                pagesOf(to, 64, page=>closed.has(page) && pages.faulted(page * 4096));
                ram.fill(pick(256), to, to + 64);
            }
            if (pick(6) === 0 || out.length > 40)
            {
                readAll();
                lender.played();
            }
        }
        readAll();
        const { copied, roomless, ranges } = pages.figures();
        const [done, not] = room ? [copied, roomless] : [roomless, copied];
        assert.ok(done > 200, `${done} short ones, copied or held for no room`);
        assert.equal(not, 0);
        assert.ok(ranges > roomless, 'and long ones held');
    });
}
