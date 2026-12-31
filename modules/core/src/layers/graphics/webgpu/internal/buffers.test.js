/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan } from '../../internal/guest-span.js';
import { portOver } from '../../../memory/pointers.fixture.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { LockFlags, SPARES_AWAITED, SPARES_JUDGED, SPARE_FRAMES, alignOutward, createCarries,
    createDynamicBuffer } from './buffers.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { testScratch } from '../../../cache/testing.fixture.js';
import { bytesMadeIn } from '../../opengl/allocation-by-file.fixture.js';
import { bytesAllocatedBy } from '../../opengl/allocation.fixture.js';

/** @param {number} size @param {number} [alignment] */
function buffer(size, alignment = 4, /** @type {any} */ frames = undefined){
    const gpu = createFakeDevice();
    const dynamic = createDynamicBuffer({ room: testScratch('dynamic'),
        device: gpu.device,
        queue: gpu.queue,
        size,
        usage: 0x2c,
        label: 'vertices',
        alignment,
    }, undefined, undefined, frames);
    return { gpu, dynamic };
}

/**
 * Writes a recognisable pattern through a lease and closes it.
 *
 * @param {any} dynamic @param {number} offset @param {number} length
 * @param {number} flags @param {number} [seed]
 */
function fill(dynamic, offset, length, flags, seed = 0x11){
    const lock = dynamic.lock(offset, length, flags);
    lock.data.fill(seed);
    dynamic.unlock(lock);
}

test('an outward alignment never trims the written bytes off either end', ()=>{
    assert.deepEqual(alignOutward(5, 8, 4), { start: 4, end: 8 });
    assert.deepEqual(alignOutward(5, 9, 4), { start: 4, end: 12 });
    assert.deepEqual(alignOutward(0, 1, 256), { start: 0, end: 256 });
    assert.deepEqual(alignOutward(8, 16, 4), { start: 8, end: 16 },
        'an already-aligned range is left alone');
});

test('bytes put into a lock are what a view of it written gives, few or many', ()=>{
    const source = Uint8Array.from({ length: 2048 }, (_, at)=>(at * 7 + (at >> 8)) & 0xff);
    for (const length of [1, 4, 255, 256, 257, 1024])
    {
        const [put, viewed] = [carrying(4096), carrying(4096)].map(({ dynamic })=>dynamic);
        fill(put, 0, 4096, LockFlags.DISCARD);
        fill(viewed, 0, 4096, LockFlags.DISCARD);
        const [one, other] = [put, viewed].map(dynamic=>dynamic.lock(260, length, LockFlags.NONE));
        one.put(source, 13, 13 + length);
        other.data.set(source.subarray(13, 13 + length));
        put.unlock(one);
        viewed.unlock(other);
        const [written, expected] = [put, viewed].map(dynamic=>
            [...dynamic.lock(0, 4096, LockFlags.NOOVERWRITE).data]);
        assert.deepEqual(written, expected, `${length} bytes`);
    }
});

test('DISCARD sends only the dirty range, from that range own offset', ()=>{
    // The rest of the contents is carried on the GPU, not sent.
    const { gpu, dynamic } = carrying(4096);

    fill(dynamic, 260, 40, LockFlags.DISCARD);
    dynamic.flush();

    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].bufferOffset, 260, 'the upload starts where the guest wrote');
    assert.equal(writes[0].dataOffset, 260, 'and reads the shadow copy from the same offset');
    assert.equal(writes[0].size, 40);
});

test('a lock with neither flag sends only the locked range when no draw has read it', ()=>{
    // The ordinary case: a program fills a range and then draws from it. The
    // bytes that were not locked are already in the live backing, so resending
    // the whole buffer is traffic the guest never asked for.
    const { gpu, dynamic } = buffer(1 << 20);

    fill(dynamic, 4096, 4096, LockFlags.NONE);
    dynamic.flush();

    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].bufferOffset, 4096, 'the upload starts where the guest wrote');
    assert.equal(writes[0].size, 4096);
    assert.equal(dynamic.renames, 0, 'nothing had read it, so nothing had to be renamed');
});

test('a rename carries a partial write in the backing itself', async()=>{
    const { dynamic, endFrame } = carrying(32);
    const frames = ()=>{
        for (let at = 0; at < 500; at++)
        {
            const lock = dynamic.lock(8, 16, LockFlags.DISCARD);
            lock.bytes[lock.offset] = at;
            dynamic.unlock(lock);
            dynamic.markPresent();
            endFrame();
        }
    };
    frames();
    const made = await bytesMadeIn('webgpu/internal/buffers.js', frames,
        { windows: 5, interval: 128 });
    assert.ok(made < 8192, `${made} bytes for 500 carries`);
});

test('a lock with neither flag after a read renames and resends the whole buffer', ()=>{
    // A draw already recorded this frame reads the bytes the lock would write
    // over, so the backing has to be renamed and the old contents carried into
    // the new one, which means all of it travels.
    const { gpu, dynamic } = buffer(4096);

    dynamic.markRead();
    fill(dynamic, 64, 16, LockFlags.NONE);
    dynamic.flush();

    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].bufferOffset, 0,
        'the old contents stayed observable, so all of it travels');
    assert.equal(writes[0].size, 4096);
    assert.equal(dynamic.renames, 1);
});

test('a submitted frame forgets its reads, so the next lock writes in place again', ()=>{
    const { gpu, dynamic } = buffer(1 << 20);

    dynamic.markRead();
    fill(dynamic, 0, 16, LockFlags.NONE);
    dynamic.flush();
    assert.equal(dynamic.renames, 1);
    assert.equal(gpu.of('writeBuffer').at(-1).size, 1 << 20);

    dynamic.endFrame();
    fill(dynamic, 32, 16, LockFlags.NONE);
    dynamic.flush();
    assert.equal(dynamic.renames, 1, 'no second rename once the read had been submitted');
    assert.equal(gpu.of('writeBuffer').at(-1).size, 16);
});

test('NOOVERWRITE writes into the live buffer and uploads only what was locked', ()=>{
    const { gpu, dynamic } = buffer(4096);
    const first = dynamic.gpu;

    fill(dynamic, 128, 32, LockFlags.NOOVERWRITE);
    dynamic.flush();

    assert.equal(dynamic.gpu, first, 'NOOVERWRITE must not rename');
    assert.equal(dynamic.renames, 0);
    const writes = gpu.of('writeBuffer');
    assert.equal(writes[0].bufferOffset, 128);
    assert.equal(writes[0].size, 32);
});

test('several locks since the last upload merge into one range', ()=>{
    const { gpu, dynamic } = carrying(4096);

    fill(dynamic, 260, 8, LockFlags.DISCARD);
    fill(dynamic, 300, 8, LockFlags.NOOVERWRITE);
    dynamic.flush();

    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 1, 'one upload, not one per lock');
    assert.equal(writes[0].bufferOffset, 260);
    assert.equal(writes[0].size, 48, 'the union of both ranges, aligned outward');
});

test('a rename flushes the outgoing buffer before handing out the new one', ()=>{
    const { gpu, dynamic } = buffer(4096);

    fill(dynamic, 0, 16, LockFlags.DISCARD, 0xaa);
    const outgoing = dynamic.gpu;
    fill(dynamic, 0, 16, LockFlags.DISCARD, 0xbb);
    dynamic.flush();

    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 2, 'each generation carries its own bytes');
    assert.equal(writes[0].buffer, outgoing,
        'the outgoing generation was uploaded before it was retired');
    assert.equal(writes[0].bytes[0], 0xaa, 'and with the bytes it had at the time');
    assert.notEqual(writes[1].buffer, outgoing);
    assert.equal(writes[1].bytes[0], 0xbb);
});

test('an unlocked range that was never written still travels, an empty one does not', ()=>{
    const { gpu, dynamic } = buffer(4096);

    dynamic.flush();
    assert.equal(gpu.count('writeBuffer'), 0, 'nothing dirty, nothing sent');

    const lock = dynamic.lock(0, 8, LockFlags.NOOVERWRITE);
    dynamic.unlock(lock);
    assert.equal(dynamic.flush(), 8, 'a closed lock is dirty whether or not it was written');
});

test('retired buffers come back after a frame boundary instead of allocating forever', ()=>{
    const { gpu, dynamic } = buffer(4096);
    const first = dynamic.gpu;

    fill(dynamic, 0, 16, LockFlags.DISCARD);
    const second = dynamic.gpu;
    assert.notEqual(second, first);
    assert.equal(gpu.count('createBuffer'), 2);

    dynamic.endFrame();
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    assert.equal(gpu.count('createBuffer'), 2, 'the retired buffer was reused');
    assert.equal(dynamic.gpu, first);
});

test('a spare a rename left goes back to the GPU once the buffer has not renamed for a while,'
    + ' and a ring keeps its spares', ()=>{
    const { gpu, dynamic } = buffer(4096);
    const first = dynamic.gpu;
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    dynamic.endFrame();
    assert.equal(dynamic.held.spares, 1, 'the retired backing is pooled');
    assert.equal(dynamic.retiring, true, 'the frame end keeps visiting it while it has a spare');
    for (let frame = 2; frame < SPARE_FRAMES; frame++)
    {
        dynamic.endFrame();
    }
    assert.equal(dynamic.held.spares, 1, 'kept while a rename may still come');
    dynamic.endFrame();
    assert.deepEqual({ ...dynamic.held }, { capacity: 4096, shadow: 4096, spares: 0,
        sparesFreed: 1 });
    assert.equal(gpu.of('destroy').at(-1).buffer, first, 'the spare is the backing destroyed');
    assert.equal(dynamic.retiring, false);

    const ring = buffer(4096).dynamic;
    for (let frame = 0; frame < SPARE_FRAMES * 3; frame++)
    {
        fill(ring, 0, 16, LockFlags.DISCARD);
        ring.endFrame();
    }
    assert.equal(ring.held.sparesFreed, 0, 'a buffer renamed every frame keeps its spare');
    assert.equal(ring.held.spares, 1);
});

test('a buffer that renames every so many frames takes its spare each time', ()=>{
    for (const period of [1, 29, 30, 31, 36, 90, SPARES_JUDGED, 250, 1000])
    {
        const { gpu, dynamic } = buffer(4096);
        const frames = (/** @type {number} */ count)=>{
            for (let frame = 1; frame <= count; frame++)
            {
                if (frame % period === 0)
                {
                    fill(dynamic, 0, 16, LockFlags.DISCARD);
                }
                // One of three renames twice, as a ring that a frame fills over again.
                if (frame % (3 * period) === 0)
                {
                    fill(dynamic, 0, 16, LockFlags.DISCARD);
                }
                dynamic.endFrame();
            }
        };
        frames(12 * period);
        const before = [gpu.count('createBuffer'), gpu.count('destroy')];
        frames(30 * period);
        assert.deepEqual([gpu.count('createBuffer'), gpu.count('destroy')], before,
            `every ${period} frames: made and destroyed in a steady scene`);
    }
});

test('a buffer renamed in every draw makes none anew as a frame more is on its way, now and then',
    ()=>{
        const frames = { presents: 0, submits: 0 };
        const { gpu, dynamic } = buffer(256, 4, frames);
        const run = (/** @type {number} */ count)=>{
            for (let frame = 0; frame < count; frame++)
            {
                frames.presents++;
                for (let draw = 0; draw < 50; draw++)
                {
                    fill(dynamic, 0, 16, LockFlags.DISCARD);
                }
                // Two on their way at once, every few hundred frames.
                frames.submits = frame % 300 === 299 ? frames.submits : frames.presents;
                dynamic.endFrame();
            }
        };
        run(900);
        const before = [gpu.count('createBuffer'), gpu.count('destroy')];
        run(3000);
        assert.deepEqual([gpu.count('createBuffer'), gpu.count('destroy')], before);
        assert.ok(dynamic.held.spares <= 150, `${dynamic.held.spares} spares`);
    });

test('a buffer whose renames are over gives its spares back, however far apart they were', ()=>{
    /** @param {number[]} gaps  frames before each rename @param {number} wait */
    const left = (gaps, wait)=>{
        const { dynamic } = buffer(4096);
        for (const gap of gaps)
        {
            for (let frame = 0; frame < gap; frame++)
            {
                dynamic.endFrame();
            }
            fill(dynamic, 0, 16, LockFlags.DISCARD);
        }
        for (let frame = 0; frame < wait; frame++)
        {
            dynamic.endFrame();
        }
        return dynamic.held.spares;
    };
    // A level's load: one rename long after the buffer was made, or a few close together.
    assert.equal(left([5000], SPARE_FRAMES), 0, 'one alone');
    assert.equal(left([5000, 0, 1, 0, 2], SPARE_FRAMES), 0, 'a burst');
    assert.equal(left([10, 36, 36], 71), 1, 'one every 36 frames is awaited twice as long');
    assert.equal(left([10, 36, 36], 72), 0);
    assert.equal(left([10, 5000, 5000], SPARES_AWAITED), 0, 'and none longer than the most');
});

test('the spares of a buffer renamed all the while are as many as its frames need of late', ()=>{
    const { gpu, dynamic } = buffer(4096);
    /** @param {number} renames */
    const frame = renames=>{
        for (let k = 0; k < renames; k++)
        {
            fill(dynamic, 0, 16, LockFlags.DISCARD);
        }
        dynamic.endFrame();
    };
    const made = ()=>gpu.of('createBuffer').length;
    frame(40);
    assert.equal(dynamic.held.spares, 40, 'the heaviest frame');
    for (let k = 0; k < SPARES_JUDGED * 2; k++)
    {
        frame(3);
    }
    // Those its frames take, and a frame's more.
    assert.ok(dynamic.held.spares <= 7, `${dynamic.held.spares} spares for three renames a frame`);
    const before = made();
    for (let k = 0; k < SPARES_JUDGED * 4; k++)
    {
        // Every tenth frame is heavier: its spares are asked for within the time they are judged.
        frame(k % 10 === 9 ? 6 : 3);
    }
    assert.ok(made() - before <= 4, `${made() - before} made in a steady scene`);
    assert.ok(dynamic.held.spares <= 13);
    assert.equal(dynamic.renames, 40 + SPARES_JUDGED * 6 + SPARES_JUDGED * 4 * 3
        + SPARES_JUDGED * 4 / 10 * 3);
});

test('what a frame writes into the copies buffers keep is counted, and the writes that changed'
    + ' nothing a draw not submitted reads; a buffer with no copy counts none', ()=>{
    const gpu = createFakeDevice();
    const copied = { frame: 0, sameOver: 0, sameOverBytes: 0 };
    const made = (/** @type {any} */ options)=>createDynamicBuffer({ device: gpu.device,
        queue: gpu.queue, size: 256, usage: 0x2c, copied, ...options });
    const dynamic = made({ label: 'vertices', room: testScratch('dynamic') });
    fill(dynamic, 0, 64, LockFlags.NONE, 0x22);
    assert.deepEqual(copied, { frame: 64, sameOver: 0, sameOverBytes: 0 });
    dynamic.markRead(0, 32);
    dynamic.rewrite(16, new Uint8Array(32).fill(0x22));
    assert.deepEqual(copied, { frame: 96, sameOver: 1, sameOverBytes: 32 });
    dynamic.rewrite(40, new Uint8Array(8).fill(0x22));
    assert.equal(copied.sameOver, 1, 'read by no draw');
    dynamic.rewrite(0, new Uint8Array(8).fill(0x33));
    assert.deepEqual(copied, { frame: 112, sameOver: 1, sameOverBytes: 32 }, 'a change renames');
    assert.equal(dynamic.renames, 1);
    const store = new Uint8Array(256);
    fill(made({ label: 'its own store', store: { data: store, size: 256 } }), 0, 64,
        LockFlags.NONE, 0x22);
    assert.equal(copied.frame, 112);
});

test('a buffer in flight this frame is not recycled into itself', ()=>{
    const { dynamic } = buffer(4096);

    fill(dynamic, 0, 16, LockFlags.DISCARD);
    const second = dynamic.gpu;
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    assert.notEqual(dynamic.gpu, second,
        'a buffer retired in this frame may still be read by draws already recorded');
});

test('a second outstanding lock and an out-of-range lock are both refused', ()=>{
    const { dynamic } = buffer(4096);

    const lock = dynamic.lock(0, 16, LockFlags.DISCARD);
    assert.throws(()=>dynamic.lock(32, 16, LockFlags.NOOVERWRITE), /already locked/);
    dynamic.unlock(lock);

    assert.throws(()=>dynamic.lock(4090, 16, LockFlags.DISCARD), /out of range/);
    assert.throws(()=>dynamic.lock(0, 0, LockFlags.DISCARD), /out of range/);
});

test('the upload cost is reported per buffer, not just in total', ()=>{
    /** @type {[string, number][]} */
    const uploads = [];
    const gpu = createFakeDevice();
    const dynamic = createDynamicBuffer({ room: testScratch('dynamic'),
        device: gpu.device,
        queue: gpu.queue,
        size: 1024,
        usage: 0x2c,
        label: 'indices',
        onUpload: (label, bytes)=>uploads.push([label, bytes]),
        carry: ()=>{},
    });

    fill(dynamic, 17, 20, LockFlags.DISCARD);
    dynamic.flush();

    assert.deepEqual(uploads, [['indices', 24]], 'aligned outward from 17..37 to 16..40');
});

test('a backing is not reused until the frame that read it has been submitted', ()=>{
    const { gpu, dynamic } = buffer(4096);
    const first = dynamic.gpu;

    // Frame one is recorded and presented; its draws read `first`.
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    const second = dynamic.gpu;
    dynamic.markPresent();

    // Frame two is recorded before either has been submitted -- the guest runs
    // ahead of the replay chain. Its rename retires `second`, which frame two's
    // own draws read.
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    dynamic.markPresent();
    assert.equal(gpu.count('createBuffer'), 3, 'three backings, none reused yet');

    // Frame one submits. Only `first` is free; `second` is still read by frame
    // two, which has not been drawn.
    dynamic.endFrame();
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    assert.equal(dynamic.gpu, first, 'the first frame\'s backing came back');
    assert.notEqual(dynamic.gpu, second, 'the second frame\'s is still in flight');
    assert.equal(gpu.count('createBuffer'), 3, 'and no fourth had to be made');

    // Frame two submits. Now `second` is free.
    dynamic.endFrame();
    fill(dynamic, 0, 16, LockFlags.DISCARD);
    assert.equal(dynamic.gpu, second, 'released once its frame was submitted');
});

/**
 * A buffer whose renames carry the old contents on the GPU, and the frame's
 * end as the backend runs it: uploads flushed, the carries copied in a command
 * buffer submitted ahead of the frame's, then the frame ended.
 *
 * @param {number} size
 */
function carrying(size){
    const gpu = createFakeDevice();
    const carries = createCarries(gpu.device);
    const dynamic = createDynamicBuffer({ room: testScratch('dynamic'),
        device: gpu.device, queue: gpu.queue, size, usage: 0x2c, label: 'vertices',
        carry: carries.add,
    });
    const endFrame = ()=>{
        dynamic.flush();
        const commands = carries.finish();
        if (commands)
        {
            gpu.queue.submit([commands]);
        }
        dynamic.endFrame();
    };
    return { gpu, dynamic, endFrame };
}

test('the first discard of an untouched buffer has nothing to carry', ()=>{
    const { gpu, dynamic, endFrame } = carrying(384);
    fill(dynamic, 0, 96, LockFlags.DISCARD, 0x22);
    endFrame();
    assert.equal(gpu.of('createCommandEncoder').length, 0);
    assert.equal(gpu.of('copyBufferToBuffer').length, 0);
    assert.equal(gpu.of('writeBuffer')[0].size, 96);
    assert.equal(dynamic.gpu.bytes[95], 0x22);
    assert.equal(dynamic.gpu.bytes[96], 0);
    fill(dynamic, 96, 96, LockFlags.DISCARD, 0x33);
    endFrame();
    assert.equal(dynamic.gpu.bytes[95], 0x22);
    assert.equal(dynamic.gpu.bytes[96], 0x33);
});

test('a backing handed to the device can have bytes before its first upload', ()=>{
    const { dynamic, endFrame } = carrying(384);
    dynamic.gpu.bytes[300] = 0x77;
    fill(dynamic, 0, 96, LockFlags.DISCARD, 0x22);
    endFrame();
    assert.equal(dynamic.gpu.bytes[300], 0x77);
});

test('a lock with neither flag after a read carries the rest on the GPU and sends the range', ()=>{
    // World of Warcraft locks part of a large buffer a draw of the frame has
    // read: resending all of it was most of a frame's uploads.
    const { gpu, dynamic, endFrame } = carrying(1 << 20);
    fill(dynamic, 0, 1 << 20, LockFlags.NONE, 0x22);
    endFrame();
    const first = dynamic.gpu;

    dynamic.markRead();
    fill(dynamic, 4096, 64, LockFlags.NONE, 0x33);
    fill(dynamic, 8192, 64, LockFlags.NOOVERWRITE, 0x44);
    const before = gpu.of('writeBuffer').length;
    endFrame();

    assert.notEqual(dynamic.gpu, first, 'renamed: the draw that read it keeps its bytes');
    const uploads = gpu.of('writeBuffer').slice(before);
    assert.equal(uploads.reduce((sum, one)=>sum + one.size, 0), 4096 + 64,
        'only the span the two locks wrote travels');
    const expected = new Uint8Array(1 << 20).fill(0x22);
    expected.fill(0x33, 4096, 4160);
    expected.fill(0x44, 8192, 8256);
    assert.deepEqual(dynamic.gpu.bytes, expected, 'the new backing holds everything');
    assert.ok(first.bytes.subarray(4096, 4160).every((/** @type {number} */ byte)=>byte === 0x22),
        'and the old one what the draw read');
});

test('a lock with neither flag renames while the frame being recorded read the backing, though '
    + 'an earlier frame is submitted in between', ()=>{
    // Frames are recorded ahead of their replay: the frame before ends on the
    // queue while this one is half recorded, and a draw of this one already
    // read the bytes the lock overwrites.
    const gpu = createFakeDevice();
    const frames = { presents: 0, submits: 0, aside: 0 };
    const dynamic = createDynamicBuffer({ room: testScratch('dynamic'),
        device: gpu.device, queue: gpu.queue, size: 256, usage: 0x2c, label: 'vertices', frames,
    });
    fill(dynamic, 0, 64, LockFlags.NONE, 0x22);
    frames.presents++;
    dynamic.markRead();
    const read = dynamic.gpu;
    frames.submits++;
    dynamic.endFrame();
    fill(dynamic, 0, 64, LockFlags.NONE, 0x33);
    assert.notEqual(dynamic.gpu, read, 'renamed: the recorded draw keeps its bytes');

    frames.presents++;
    frames.submits++;
    dynamic.endFrame();
    const live = dynamic.gpu;
    fill(dynamic, 0, 64, LockFlags.NONE, 0x44);
    assert.equal(dynamic.gpu, live, 'once that frame is submitted, a write goes in place');
});

test('a NOOVERWRITE lock over bytes a draw not yet submitted reads renames, and one beside them '
    + 'does not', ()=>{
    const { dynamic, endFrame } = carrying(4096);
    fill(dynamic, 0, 4096, LockFlags.DISCARD, 0x22);
    endFrame();
    dynamic.markRead(1024, 2048);
    const read = dynamic.gpu;
    fill(dynamic, 2048, 512, LockFlags.NOOVERWRITE, 0x33);
    assert.equal(dynamic.gpu, read, 'beside the range: in place');
    fill(dynamic, 1536, 512, LockFlags.NOOVERWRITE, 0x44);
    assert.notEqual(dynamic.gpu, read, 'over it: renamed');
    endFrame();
    assert.ok(read.bytes.subarray(1536, 2048).every((/** @type {number} */ byte)=>byte === 0x22),
        'the draw reads what it was drawn with');
    assert.ok(dynamic.gpu.bytes.subarray(1536, 2048).every(
        (/** @type {number} */ byte)=>byte === 0x44), 'and the next draws the new bytes');
    assert.equal(dynamic.diagnostics().overwrites, 1);
});

test('bytes rewritten under a draw not yet submitted leave it what it read, and the same bytes'
    + ' or others beside it rename nothing', ()=>{
    const { dynamic, endFrame } = carrying(4096);
    fill(dynamic, 0, 4096, LockFlags.DISCARD, 0x22);
    endFrame();
    const lock = dynamic.lock(0, 4096, LockFlags.NONE);
    dynamic.markRead(1024, 2048);
    const read = dynamic.gpu;
    dynamic.rewrite(1000, new Uint8Array(100).fill(0x22));
    dynamic.rewrite(2048, new Uint8Array(64).fill(0x33));
    assert.equal(dynamic.gpu, read, 'the same bytes, and others beside');
    // The first of these the draw reads, the rest it does not.
    dynamic.rewrite(2047, new Uint8Array(8).fill(0x44));
    const second = dynamic.gpu;
    assert.notEqual(second, read);
    dynamic.markRead(2040, 2060);
    dynamic.writeOver(lock);
    assert.notEqual(dynamic.gpu, second, 'nor does the unlock write under a draw made inside');
    const third = dynamic.gpu;
    dynamic.writeOver(lock);
    assert.equal(dynamic.gpu, third, 'once: nothing has read the new one');
    lock.data.fill(0x55);
    dynamic.unlock(lock);
    endFrame();
    assert.equal(read.bytes[2047], 0x22);
    assert.equal(read.bytes[2048], 0x33, 'written before the rename');
    assert.deepEqual([...second.bytes.subarray(2046, 2050)], [0x22, 0x44, 0x44, 0x44]);
    assert.ok(third.bytes.every((/** @type {number} */ byte)=>byte === 0x55));
});

test('a submit forgets the ranges its frame read and keeps those of a frame recorded after it, '
    + 'so a NOOVERWRITE lock renames over these alone', ()=>{
    const { dynamic, endFrame } = carrying(4096);
    fill(dynamic, 0, 4096, LockFlags.DISCARD, 0x22);
    endFrame();
    dynamic.markRead(0, 512);
    dynamic.markPresent();
    // The next frame is recorded while the one before is still to be submitted.
    dynamic.markRead(1024, 1536);
    dynamic.markPresent();
    dynamic.markRead(2048, 2560);
    endFrame();
    const read = dynamic.gpu;
    fill(dynamic, 0, 256, LockFlags.NOOVERWRITE, 0x33);
    assert.equal(dynamic.gpu, read, 'a range the submitted frame read: in place');
    fill(dynamic, 1024, 256, LockFlags.NOOVERWRITE, 0x44);
    assert.notEqual(dynamic.gpu, read, 'a range a frame still to submit reads: renamed');
});

test('seeded reads of a frame rename a NOOVERWRITE lock over any byte of them and no other, and'
    + ' noting them again makes nothing', async()=>{
    let seed = 0x51ed27;
    const next = (/** @type {number} */ below)=>{
        seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
        return (seed >>> 8) % below;
    };
    for (let round = 0; round < 60; round++)
    {
        const { dynamic, endFrame } = carrying(1024);
        fill(dynamic, 0, 1024, LockFlags.DISCARD, 0x22);
        endFrame();
        const read = new Uint8Array(1024);
        for (let step = 0; step < 60; step++)
        {
            const start = next(1000);
            const end = Math.min(1024, start + 1 + next(next(4) ? 24 : 200));
            if (next(3))
            {
                dynamic.markRead(start, end);
                read.fill(1, start, end);
                continue;
            }
            const before = dynamic.gpu;
            const from = start & ~3;
            fill(dynamic, from, 4, LockFlags.NOOVERWRITE, step);
            const over = read.subarray(from, from + 4).includes(1);
            assert.equal(dynamic.gpu !== before, over, `round ${round} step ${step}`);
            if (over)
            {
                // The renamed backing is read by nothing yet.
                read.fill(0);
            }
        }
    }
    // Ranges apart, then joined, then a frame ended: a skinned model's draws each frame.
    const { dynamic, endFrame } = carrying(1 << 16);
    const frame = ()=>{
        for (let n = 0; n < 200; n++)
        {
            dynamic.markRead(n * 96 % 6400 * 8, n * 96 % 6400 * 8 + 64);
        }
        dynamic.markRead(0, 1 << 15);
        endFrame();
    };
    for (let n = 0; n < 60; n++)
    {
        frame();
    }
    const made = await bytesAllocatedBy(()=>{
        for (let n = 0; n < 60; n++)
        {
            frame();
        }
    }, { windows: 5 });
    // The fake device's own is 0.2 MB; a record a range and the list `splice` answers with
    // made it 1.5 MB.
    assert.ok(made < 500_000, `${made} bytes for 12000 reads`);
});

test('a buffer that keeps nothing renames on DISCARD with no carry and sends only what follows',
    ()=>{
        // A renderer's scratch ring: each draw reads what it wrote since the wrap.
        const gpu = createFakeDevice();
        /** @type {any[]} */
        const carries = [];
        const dynamic = createDynamicBuffer({ room: testScratch('dynamic'),
            device: gpu.device, queue: gpu.queue, size: 4096, usage: 0x2c, label: 'scratch',
            keep: false, carry: carry=>carries.push(carry),
        });
        fill(dynamic, 0, 4096, LockFlags.DISCARD, 0x22);
        dynamic.flush();
        const before = gpu.of('writeBuffer').length;
        fill(dynamic, 0, 64, LockFlags.DISCARD, 0x33);
        dynamic.flush();
        assert.equal(carries.length, 0, 'nothing carried');
        const sent = gpu.of('writeBuffer').slice(before);
        assert.equal(sent.reduce((sum, one)=>sum + one.size, 0), 64, 'only the new bytes');
    });

test('a rename copies just the gaps between uploads, before the next rename reads it', ()=>{
    const { gpu, dynamic, endFrame } = carrying(100);
    fill(dynamic, 0, 100, LockFlags.DISCARD, 1);
    endFrame();
    assert.equal(gpu.count('createCommandEncoder'), 0, 'a whole upload owes nothing');

    fill(dynamic, 40, 20, LockFlags.DISCARD, 2);
    dynamic.flush();
    for (const [at, size] of [[0, 8], [48, 24], [80, 8], [72, 8]])
    {
        fill(dynamic, at, size, LockFlags.NOOVERWRITE, 2);
        dynamic.flush();
    }
    const first = dynamic.gpu;
    fill(dynamic, 0, 4, LockFlags.DISCARD, 3);
    endFrame();
    assert.deepEqual(gpu.of('copyBufferToBuffer').map(call=>[call.sourceOffset, call.size]),
        [[8, 32], [88, 12], [4, 96]]);
    const expected = new Uint8Array(100).fill(1).fill(2, 0, 8).fill(2, 40, 88);
    assert.deepEqual(first.bytes, expected);
    assert.deepEqual(dynamic.gpu.bytes, expected.fill(3, 0, 4));
});

test('bytes written before a DISCARD are in the backing a draw after it reads', ()=>{
    // A program fills the end of its ring, wraps the ring with DISCARD for the
    // next batch, and only then draws what it filled first. Its memory still
    // holds those bytes, and a driver hands back the same memory once the GPU
    // is done with it, so the backing the draw reads has to hold them too --
    // a pooled one holds whatever its last generation left.
    const { gpu, dynamic, endFrame } = carrying(4096);
    fill(dynamic, 0, 4096, LockFlags.DISCARD, 0x22);
    endFrame();
    fill(dynamic, 3072, 512, LockFlags.NOOVERWRITE, 0x55);
    const before = gpu.of('writeBuffer').length;
    fill(dynamic, 0, 256, LockFlags.DISCARD, 0x66);
    const read = dynamic.gpu;
    endFrame();

    assert.ok(read.bytes.subarray(3072, 3584).every((/** @type {number} */ byte)=>byte === 0x55),
        'the range written before the discard');
    assert.ok(read.bytes.subarray(0, 256).every((/** @type {number} */ byte)=>byte === 0x66),
        'and the one written after it');
    const uploads = gpu.of('writeBuffer').slice(before);
    assert.equal(uploads.reduce((sum, one)=>sum + one.size, 0), 512 + 256,
        'each range travels once; the rest is a copy on the GPU');
});

test('an unlock that names part of its lock sends that part alone, and nothing for none', ()=>{
    // A renderer that compared the lock with what the buffer holds names
    // what changed: Direct3D 7 locks a vertex buffer whole.
    const { gpu, dynamic } = buffer(1 << 16);
    const lock = dynamic.lock(0, 1 << 16, LockFlags.NOOVERWRITE);
    lock.data.fill(7, 1000, 1200);
    dynamic.unlock(lock, 1000, 1200);
    dynamic.flush();
    const writes = gpu.of('writeBuffer');
    assert.equal(writes.length, 1);
    assert.equal(writes[0].bufferOffset, 1000);
    assert.equal(writes[0].size, 200);

    dynamic.unlock(dynamic.lock(0, 1 << 16, LockFlags.NOOVERWRITE), 0, 0);
    dynamic.flush();
    assert.equal(gpu.of('writeBuffer').length, 1, 'an unlock that changed nothing sends nothing');
});

test('a lock that renamed a backing nothing is carried into sends all of itself', ()=>{
    // keep: false -- the new backing's other bytes were never written, so a
    // part named by the caller is not enough.
    const gpu = createFakeDevice();
    const dynamic = createDynamicBuffer({ room: testScratch('dynamic'), device: gpu.device,
        queue: gpu.queue, size: 4096, usage: 0x2c, label: 'scratch', alignment: 4, keep: false });
    const lock = dynamic.lock(0, 4096, LockFlags.DISCARD);
    dynamic.unlock(lock, 100, 200);
    dynamic.flush();
    const writes = gpu.of('writeBuffer');
    assert.equal(writes.at(-1).bufferOffset, 0);
    assert.equal(writes.at(-1).size, 4096);
});

test('a buffer\'s copy on the processor lies in the run cache, held from its first lock', ()=>{
    const gpu = createFakeDevice();
    const room = testScratch('ring');
    const dynamic = createDynamicBuffer({ room, device: gpu.device, queue: gpu.queue,
        size: 4096, usage: 0x2c, label: 'ring', keep: false });
    assert.equal(dynamic.held.shadow, 0, 'nothing held before a write');
    const lock = dynamic.lock(0, 64, LockFlags.NOOVERWRITE);
    assert.equal(lock.data.buffer, room.bytes(4096).buffer, 'written in the room');
    lock.data.fill(7);
    dynamic.unlock(lock);
    dynamic.flush();
    assert.deepEqual([...gpu.of('writeBuffer').at(-1).bytes.subarray(0, 4)], [7, 7, 7, 7]);
    dynamic.release(()=>{});
    assert.equal(dynamic.held.shadow, 0, 'let go with the buffer');
});

test('a buffer read from its store keeps no shadow and sends what an unlock names at once', ()=>{
    // An OpenGL store: ten bytes in a backing of twelve, its last word partial.
    const gpu = createFakeDevice();
    const store = Uint8Array.from({ length: 512 }, (_, i)=>i + 1);
    const dynamic = createDynamicBuffer({ device: gpu.device, queue: gpu.queue, size: 12,
        usage: 0x2c, label: 'store', store: { data: store, size: 10 } });
    assert.equal(dynamic.held.shadow, 0, 'no copy beside the store');
    const lock = dynamic.lock(6, 4, LockFlags.NOOVERWRITE);
    assert.equal(lock.data.buffer, store.buffer, 'the lock is a view on the store');
    assert.equal(lock.data.byteOffset, 6);
    dynamic.unlock(lock);
    const sent = ()=>gpu.of('writeBuffer').map((/** @type {any} */ write)=>
        [write.bufferOffset, ...write.bytes]);
    assert.deepEqual(sent(), [[4, 5, 6, 7, 8], [8, 9, 10, 0, 0]],
        'the whole words from the store, the partial last one padded, before any flush');
    store.fill(0xee);
    dynamic.flush();
    assert.equal(gpu.of('writeBuffer').length, 2, 'what the store holds after is not sent');
    assert.deepEqual([...gpu.of('createBuffer')[0].createBuffer.bytes.subarray(4, 10)],
        [5, 6, 7, 8, 9, 10], 'the queue kept the bytes as they were at the unlock');

    // A rename with nothing to carry it resends the whole store.
    store.set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    dynamic.unlock(dynamic.lock(0, 2, LockFlags.DISCARD));
    assert.deepEqual(sent().slice(2), [[0, 1, 2, 3, 4, 5, 6, 7, 8], [8, 9, 10, 0, 0]]);
    assert.throws(()=>dynamic.rewrite(0, new Uint8Array(4)), /its store/);
});

test('replacing a client range between draws allocates only its physical backings', async()=>{
    const gpu = createFakeDevice();
    const dynamic = createDynamicBuffer({
        device: gpu.device, queue: gpu.queue,
        size: 12, usage: 0x2c, keep: false, gpuOnly: true,
    });
    const data = new Uint8Array(12);
    const source = new GuestSpan(portOver(data), 0, data.length);
    const frames = ()=>{
        for (let k = 0; k < 250; k++)
        {
            for (let draw = 0; draw < 4; draw++)
            {
                data[0] = draw;
                dynamic.replace(source);
                dynamic.markRead();
            }
            dynamic.markPresent();
            dynamic.endFrame();
        }
    };
    for (let warm = 0; warm < 5; warm++)
    {
        frames();
    }
    const made = await bytesMadeIn('webgpu/internal/buffers.js', frames,
        { windows: 5, interval: 128 });
    assert.equal(gpu.of('createBuffer').length, 4);
    assert.ok(made < 8192, `${made} bytes for 1000 replacements`);
});

test('full GPU uploads keep frame fragments aligned and retain unsubmitted draws', ()=>{
    const fake = createFakeDevice();
    const memory = new Uint8Array(0x6000).map((_, i)=>i * 13 + 5);
    const guest = portOver(memory);
    const at = 4093;
    guest.view = ()=>assert.fail('no joined guest range');
    guest.snapshot = ()=>assert.fail('staged a final word');
    for (const size of [3, 1, 2, 4, 4096, 8199])
    {
        const dynamic = createDynamicBuffer({ device: fake.device, queue: fake.queue,
            size, usage: 0x2c, keep: false, gpuOnly: true });
        const source = new GuestSpan(guest, at, size);
        const first = dynamic.gpu;
        const expected = new Uint8Array(Math.ceil(size / 4) * 4);
        expected.set(memory.subarray(at, at + size));
        dynamic.replace(source);
        assert.equal(dynamic.held.shadow, 0);
        dynamic.markRead();
        memory[at] ^= 0xff;
        assert.throws(()=>dynamic.replace(new GuestSpan(guest, at, size + 1)),
            /more than the .* it has/);
        assert.equal(dynamic.gpu, first);
        dynamic.replace(source);
        assert.notEqual(dynamic.gpu, first);
        assert.deepEqual(first.bytes, expected);
        expected[0] ^= 0xff;
        assert.deepEqual(dynamic.gpu.bytes, expected);
        dynamic.replace(memory.subarray(at, at + size));
        assert.deepEqual(dynamic.gpu.bytes, expected);
    }
    for (const write of fake.of('writeBuffer'))
    {
        assert.equal(write.bufferOffset % 4, 0);
        assert.equal(write.size % 4, 0);
    }
});

test('a GPU-only buffer filled by less than it holds has those bytes at its start', ()=>{
    const fake = createFakeDevice();
    const dynamic = createDynamicBuffer({ device: fake.device, queue: fake.queue, size: 16,
        usage: 0x2c, keep: false, gpuOnly: true });
    dynamic.replace(new Uint8Array(16).fill(1));
    dynamic.markRead();
    const before = dynamic.gpu;
    dynamic.replace(new Uint8Array(6).fill(2));
    assert.notEqual(dynamic.gpu, before, 'a draw not yet submitted reads the one before');
    assert.deepEqual([...dynamic.gpu.bytes.subarray(0, 6)], [2, 2, 2, 2, 2, 2]);
    assert.equal(fake.of('writeBuffer').at(-1).size, 4);
});

test('a buffer\'s one lease, filled again by each lock, gives that lock\'s range alone',
    ()=>{
        const { dynamic } = buffer(256);
        const first = dynamic.lock(16, 8, LockFlags.NOOVERWRITE);
        // Written through the whole copy at the lock's offset, as a writer that makes no view.
        first.bytes.fill(0x22, first.offset, first.offset + first.length);
        dynamic.unlock(first);
        const second = dynamic.lock(64, 4, LockFlags.NOOVERWRITE);
        assert.equal(second, first, 'one lease a buffer');
        assert.equal(second.data.length, 4);
        second.data.fill(0x33);
        dynamic.unlock(second);
        const read = dynamic.lock(0, 256, LockFlags.NOOVERWRITE);
        assert.deepEqual([...read.data.subarray(16, 24)], new Array(8).fill(0x22));
        assert.deepEqual([...read.data.subarray(64, 68)], new Array(4).fill(0x33));
        assert.equal(read.data[24], 0, 'nothing past the first lock');
        assert.equal(read.data[63], 0, 'nothing before the second');
        dynamic.unlock(read);
    });

test('bytes taken in from memory leave the buffer as bytes rewritten do: over random writes, reads'
    + ' of draws, submits and frames', ()=>{
    let renamed = 0;
    let same = 0;
    for (let seed = 1; seed <= 40; seed++)
    {
        let state = seed;
        const next = (/** @type {number} */ below)=>{
            state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
            return (state >>> 8) % below;
        };
        const memory = new Uint8Array(24 << 10);
        // Every other in pieces of 64 bytes, each told by its place in the whole.
        const guest = portOver(memory, seed % 2 ? {} : {
            /** @type {import('../../../../system/port.js').FoldRuns} */
            foldRuns(address, length, take, told){
                for (let done = 0; done < length;)
                {
                    const piece = Math.min(length - done, 64 - (address + done) % 64);
                    told = take(told, done, memory, address + done, piece);
                    done += piece;
                }
                return told;
            } });
        /** A buffer that takes in, and one rewritten. */
        const sides = [true, false].map(takes=>{
            const gpu = createFakeDevice();
            const frames = { presents: 0, submits: 0, aside: 0 };
            const copied = { frame: 0, sameOver: 0, sameOverBytes: 0 };
            return { takes, gpu, frames, copied, dynamic: createDynamicBuffer({
                room: testScratch('dynamic'), device: gpu.device, queue: gpu.queue, size: 10240,
                usage: 0x2c, label: 'vertices', frames, copied }) };
        });
        for (let step = 0; step < 60; step++)
        {
            const what = next(8);
            const offset = next(2400) * 4;
            const length = Math.min(10240 - offset, 4 + next(what % 2 ? 30 : 2200) * 4);
            const address = next(2400) * 4;
            // Bytes that differ from place to place: one taken for another is seen.
            for (let at = next(4) ? address + length : address + next(length);
                at < address + length; at++)
            {
                memory[at] = at * 7 + (step >> 4);
            }
            for (const { takes, gpu, frames, dynamic } of sides)
            {
                if (what < 4)
                {
                    if (takes)
                    {
                        dynamic.takeIn(offset, length, guest, address);
                        continue;
                    }
                    dynamic.rewrite(offset, memory.slice(address, address + length));
                }
                else if (what < 6)
                {
                    dynamic.markRead(offset, offset + length);
                }
                else if (what === 6)
                {
                    dynamic.flush();
                    frames.submits = frames.presents + 1;
                }
                else
                {
                    dynamic.endFrame();
                    frames.presents++;
                }
                assert.deepEqual(gpu.errors, []);
            }
            const [one, other] = sides.map(({ gpu, dynamic, copied })=>({
                bytes: [...dynamic.bytes(0, 10240)], renames: dynamic.renames,
                copied: { ...copied },
                sent: gpu.of('writeBuffer').map((/** @type {any} */ call)=>[
                    call.bufferOffset, [...call.bytes]]) }));
            assert.deepEqual(one, other, `seed ${seed}, step ${step}`);
            renamed = Math.max(renamed, one.renames);
            same = Math.max(same, one.copied.sameOver);
        }
    }
    assert.ok(renamed > 3 && same > 3, `${renamed} renames, ${same} found the same`);
});

test('a buffer made after another was let go of begins as one never used, and that one is refused',
    ()=>{
        const gpu = createFakeDevice();
        const frames = { presents: 0, submits: 0, aside: 0 };
        const made = (/** @type {string} */ label)=>createDynamicBuffer({ device: gpu.device,
            queue: gpu.queue, room: testScratch('dynamic'), size: 64, usage: 0x2c, label, frames });
        const asNew = made('new').diagnostics();
        const first = made('first');
        for (let k = 0; k < 5; k++)
        {
            const lock = first.lock(0, 64, k % 2 ? LockFlags.DISCARD : LockFlags.NONE);
            lock.data.fill(9);
            first.unlock(lock);
            first.markRead(0, 32);
        }
        const kept = first.lock(8, 8, LockFlags.NOOVERWRITE);
        const gone = first.gpu;
        first.release(()=>{});
        const second = made('second');
        assert.deepEqual({ ...second.diagnostics(), id: 0, label: '' },
            { ...asNew, id: 0, label: '' });
        assert.deepEqual([...second.lock(0, 64, LockFlags.NONE).data], new Array(64).fill(0));
        assert.equal(first.gpu, gone, 'a frame recorded before still finds what it drew from');
        assert.throws(()=>first.unlock(kept), /without a matching lock/);
        assert.throws(()=>first.lock(0, 4, LockFlags.NONE), TypeError);
        assert.throws(()=>first.markRead(0, 4), TypeError);
        assert.equal(second.diagnostics().renames, 0);
    });
