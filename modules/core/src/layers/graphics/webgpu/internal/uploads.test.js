/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as turn } from 'node:timers/promises';
import { createBackend } from '../backend.js';
import { createFakeDevice } from './checked-device.fixture.js';
import { testScratch } from '../../../cache/testing.fixture.js';
import { SMALL_BYTES, UPLOADS_AT_MOST, createUploads } from './uploads.js';

/** @param {number} [uploadsAtMost] @param {any} [fake] @param {any} [device]
 * @param {boolean} [shared]  false where small uploads have no room to share, and are mapped */
const rig = (uploadsAtMost, fake = { workDone: true }, device = {}, shared = true)=>{
    const gpu = createFakeDevice(fake);
    Object.assign(gpu.device, device);
    const backend = createBackend({ device: gpu.device, queue: gpu.queue,
        scratches: name=>(shared || name !== 'webgpu/uploads' ? testScratch(name)
            : /** @type {any} */ (undefined)), presentTo: ()=>{}, uploadsAtMost });
    return { gpu, backend };
};
const textureOf = (/** @type {any} */ backend, format = 'bc1-rgba-unorm', size = 16)=>
    backend.createTexture({ size: { width: size, height: size }, usage: 7, format });
/** A level of 16x16 as blocks of eight bytes: 128 bytes, 1,024 in the staging buffer. */
const blocks = (/** @type {any} */ texture, fill = 1)=>({ texture, format: 'bc1-rgba-unorm',
    mipLevel: 0, width: 16, height: 16, bytesPerRow: 32, data: new Uint8Array(128).fill(fill) });

test('uploads between frames are submitted by the piece, and none waits for a frame', async()=>{
    const { gpu, backend } = rig(6 * 1024);
    const textures = Array.from({ length: 5 }, ()=>textureOf(backend));
    textures.forEach(texture=>backend.uploadTexture(blocks(texture)));
    // A piece is a third of the bound: two uploads, each a whole number of rows.
    assert.equal(gpu.count('submit'), 2);
    const stagings = gpu.calls.filter((/** @type {any} */ call)=>call.op === 'createBuffer'
        && call.descriptor.label?.startsWith('staging:')).map((/** @type {any} */ call)=>
        call.createBuffer);
    await turn();
    assert.equal(stagings.length, 3, 'one for a piece, and none answered for yet');
    backend.beginFrame().end();
    assert.equal(gpu.count('submit'), 4);
    assert.equal(backend.uploadFigures().submits, 3);
    backend.dispose();
    await turn();
    assert.ok(stagings.every((/** @type {any} */ one)=>one.destroyed));
});

test('past the bound the next batch waits until the GPU has done enough, once', async()=>{
    const { gpu, backend } = rig(6 * 1024);
    const texture = textureOf(backend);
    const send = (times = 1)=>{
        for (let k = 0; k < times; k++)
        {
            backend.uploadTexture(blocks(texture));
        }
    };
    send(6);
    assert.equal(backend.uploadRoom(), null, 'as much as the bound');
    send(2);
    const room = /** @type {Promise<void>} */ (backend.uploadRoom());
    assert.equal(backend.uploadRoom(), room, 'one wait for all who ask');
    let went = false;
    room.then(()=>{
        went = true;
    });
    await turn();
    assert.equal(went, false);
    gpu.finish(1);
    await turn();
    assert.equal(went, true);
    assert.equal(backend.uploadRoom(), null);
    const { mostFlying, waits } = backend.uploadFigures();
    assert.deepEqual([mostFlying, waits], [8 * 1024, 1]);
    gpu.finish();
    backend.dispose();
});

test('one upload larger than the bound goes, and is waited for', async()=>{
    const { gpu, backend } = rig(100);
    const texture = textureOf(backend);
    backend.uploadTexture(blocks(texture));
    assert.equal(gpu.count('submit'), 1);
    const room = /** @type {Promise<void>} */ (backend.uploadRoom());
    gpu.finish();
    await room;
    assert.equal(backend.uploadRoom(), null);
    backend.dispose();
});

test('uploads within a frame go with its submit, and are waited for after it', async()=>{
    const { gpu, backend } = rig(100);
    const texture = textureOf(backend);
    const frame = backend.beginFrame();
    backend.uploadTexture(blocks(texture));
    backend.uploadTexture(blocks(texture));
    assert.equal(gpu.count('submit'), 0, 'the frame has the only encoder');
    assert.equal(backend.uploadRoom(), null, 'nothing submitted, nothing to wait for');
    frame.end();
    assert.equal(gpu.count('submit'), 1);
    const room = /** @type {Promise<void>} */ (backend.uploadRoom());
    gpu.finish();
    await room;
    backend.dispose();
});

test('nothing waits for a device that is lost, disposed of, or cannot say what it has done',
    async()=>{
        /** @type {() => void} */
        let lose = ()=>{};
        const lost = new Promise(resolve=>{
            lose = ()=>resolve(undefined);
        });
        const first = rig(100, undefined, { lost });
        first.backend.uploadTexture(blocks(textureOf(first.backend)));
        const room = /** @type {Promise<void>} */ (first.backend.uploadRoom());
        lose();
        await room;
        first.backend.uploadTexture(blocks(textureOf(first.backend)));
        assert.equal(first.backend.uploadRoom(), null);
        first.backend.dispose();

        const second = rig(100);
        second.backend.uploadTexture(blocks(textureOf(second.backend)));
        const disposed = /** @type {Promise<void>} */ (second.backend.uploadRoom());
        second.backend.dispose();
        await disposed;

        const third = rig(100, {});
        third.backend.uploadTexture(blocks(textureOf(third.backend)));
        assert.equal(third.gpu.count('submit'), 1, 'by the piece all the same');
        assert.equal(third.backend.uploadRoom(), null);
        third.backend.dispose();
    });

test('random uploads, frames and destroyed textures: the same texels under the smallest bound,'
    + ' the engine\'s and none', async()=>{
    const FORMATS = ['bc1-rgba-unorm', 'bc3-rgba-unorm', 'rgba8unorm'];
    /** @param {number} seed @param {number} [atMost] @param {boolean} [shared] */
    const run = async(seed, atMost, shared = true)=>{
        const { gpu, backend } = rig(atMost, undefined, undefined, shared);
        const random = (/** @type {number} */ below)=>{
            seed = Math.imul(seed, 1664525) + 1013904223 >>> 0;
            return Math.floor(seed / 2 ** 32 * below);
        };
        /** @type {any[]} */
        const textures = [];
        /** @type {any} */
        let frame = null;
        let waits = 0;
        for (let step = 0; step < 300; step++)
        {
            const what = random(12);
            if (textures.length < 3 || what === 0)
            {
                const format = FORMATS[random(3)];
                textures.push({ format, gpu: textureOf(backend, format) });
            }
            else if (what === 1 && !frame)
            {
                backend.destroyTexture(textures.splice(random(textures.length), 1)[0].gpu);
            }
            else if (what === 2)
            {
                frame ? frame.end() : 0;
                frame = frame ? null : backend.beginFrame();
            }
            else
            {
                const { format, gpu: texture } = textures[random(textures.length)];
                const [wide, high] = [1 + random(4), 1 + random(4)];
                const block = format === 'bc1-rgba-unorm' ? 8 : 16;
                const [columns, rows] = format === 'rgba8unorm' ? [wide * 4, high * 4]
                    : [wide, high];
                const bytes = columns * (format === 'rgba8unorm' ? 4 : block);
                backend.uploadTexture({ texture, format, mipLevel: 0, width: wide * 4,
                    height: high * 4, bytesPerRow: bytes,
                    // Uncompressed texels go either way, and in the order given.
                    ...format === 'rgba8unorm' ? { staging: random(2) === 0 } : {},
                    origin: { x: random(5 - wide) * 4, y: random(5 - high) * 4, z: 0 },
                    data: Uint8Array.from({ length: bytes * rows }, ()=>random(256)) });
            }
            const room = backend.uploadRoom();
            if (room)
            {
                waits++;
                gpu.finish();
                await room;
            }
        }
        frame?.end();
        backend.beginFrame().end();
        const texels = textures.map(({ gpu: texture })=>(texture.blocks
            ? [...texture.blocks.values()] : [texture.bytes])
            .map((/** @type {any} */ level)=>Buffer.from(level.bytes ?? level).toString('base64')));
        assert.deepEqual(gpu.errors, []);
        const submits = gpu.count('submit');
        backend.dispose();
        return { texels, waits, submits };
    };
    for (let seed = 1; seed <= 25; seed++)
    {
        const [none, small, own] = [await run(seed, Infinity), await run(seed, 1),
            await run(seed, UPLOADS_AT_MOST)];
        assert.deepEqual(small.texels, none.texels, `seed ${seed}`);
        assert.deepEqual(own.texels, none.texels, `seed ${seed}`);
        assert.deepEqual((await run(seed, UPLOADS_AT_MOST, false)).texels, none.texels,
            `seed ${seed}: each mapped`);
        assert.ok(small.waits > 0 && small.submits > none.submits, `seed ${seed} was bounded`);
        assert.equal(none.waits, 0);
    }
});

test('the buffers texels become blocks in are one till the submit, and whoever is bound to them is'
    + ' told as they go', async()=>{
    const gpu = createFakeDevice();
    let told = 0;
    const uploads = createUploads({ device: gpu.device, queue: gpu.queue, onLetGo: ()=>{
        told++;
    } });
    const first = uploads.blocks(16);
    assert.equal(uploads.blocks(64 << 10), first);
    const larger = uploads.blocks(65 << 10);
    assert.notEqual(larger, first);
    uploads.pass(gpu.device.createBuffer({ size: 4, usage: 0 }), 0, first, 1, 1);
    assert.equal(told, 0);
    uploads.flush();
    await turn();
    assert.deepEqual([told, first.destroyed, larger.destroyed], [1, true, true]);
    uploads.dispose();
});

// Safari refused the whole submit, and a level's textures stayed black (Doom 3, 26.6.2).
test('no copy, and no pass, is encoded while the buffer it reads is mapped', ()=>{
    const gpu = createFakeDevice();
    /** @type {any[]} */
    const encoded = [];
    const uploads = createUploads({ device: gpu.device, queue: gpu.queue, usage: 4,
        encodeBlocks: (_encoder, buffer)=>encoded.push([buffer.id, buffer.mapped]) });
    const texture = gpu.device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: 2 });
    const buffers = new Set();
    for (let k = 0; k < 40; k++)
    {
        const place = uploads.staging(4096);
        place.bytes[place.offset] = k + 1;
        buffers.add(place.buffer);
        k % 4 === 0 && uploads.pass(place.buffer, place.offset, uploads.blocks(16), 1, 1);
        uploads.copy({ buffer: place.buffer, offset: place.offset, bytesPerRow: 256,
            rowsPerImage: 16 }, { texture, mipLevel: 0, origin: { x: 0, y: 0, z: 0 } },
        { width: 64, height: 16, depthOrArrayLayers: 1 }, false);
    }
    assert.equal(gpu.of('copyBufferToTexture').length, 0, 'none encoded before the submit');
    uploads.flush();
    assert.equal(gpu.of('copyBufferToTexture').length, 40);
    assert.deepEqual([encoded.length, encoded.filter(([, mapped])=>mapped)], [10, []]);
    assert.ok(buffers.size > 1 && buffers.size < 5, `${buffers.size} buffers for 40 copies`);
    assert.deepEqual(gpu.errors, []);
    assert.equal(uploads.waitingCopies(), 0);
    uploads.dispose();
});

test('small uploads share buffers taken again, and larger ones keep to their own', async()=>{
    const gpu = createFakeDevice();
    const uploads = createUploads({ device: gpu.device, queue: gpu.queue, usage: 0xc,
        room: testScratch('uploads') });
    const texture = gpu.device.createTexture({ size: [64, 64], format: 'rgba8unorm', usage: 2 });
    const made = (/** @type {string} */ label)=>gpu.of('createBuffer').filter(call=>
        call.descriptor.label === label).length;
    let shared = 0;
    for (let round = 0; round < 30; round++)
    {
        /** @type {{ buffer: any, offset: number, byte: number }[]} */
        const put = [];
        for (let k = 0; k < 40; k++)
        {
            const large = k % 10 === 9;
            const place = uploads.staging(large ? SMALL_BYTES + 1 : 1 + k * 200);
            const byte = round * 40 + k & 255;
            place.bytes.fill(byte, place.offset, place.offset + 1 + (large ? 0 : k * 200));
            put.push({ buffer: place.buffer, offset: place.offset, byte });
            uploads.copy({ buffer: place.buffer, offset: place.offset, bytesPerRow: 256,
                rowsPerImage: 1 }, { texture, mipLevel: 0, origin: { x: 0, y: k, z: 0 } },
            { width: 1, height: 1, depthOrArrayLayers: 1 }, false);
        }
        uploads.flush();
        assert.deepEqual(put.map(({ buffer, offset })=>buffer.bytes[offset]),
            put.map(({ byte })=>byte), `round ${round}`);
        // Two submits on their way at once, every other round.
        round & 1 && await turn();
        shared = round === 3 ? made('staging:shared') : shared;
    }
    assert.deepEqual(gpu.errors, []);
    assert.ok(shared > 2 && made('staging:shared') === shared, 'none made since the first rounds');
    assert.ok(made('staging:uploads') >= 30);
    uploads.dispose();
    await turn();
    assert.ok(gpu.of('createBuffer').every(call=>call.createBuffer.destroyed));
});
