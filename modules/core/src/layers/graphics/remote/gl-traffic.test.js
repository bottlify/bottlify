/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import { KEPT_FRAMES } from '../opengl/kept-ranges.js';
import assert from 'node:assert/strict';
import { glTraffic } from './gl-traffic.fixture.js';
import { glReadsAs } from './opengl.js';
import { openRunCache } from '../../../process/run-cache.js';
import { channelSpace } from '../../cache/module.js';

/** What the fixture's load and frames read of the program's memory, by kind. */
const TEXTURES = 4;
const FRAMES = 3;
const RGBA_LEVEL = 256 * 256 * 4;
const DXT5_LEVEL = 256 * 256;
const STILL = 1 << 20;
const DYNAMIC = 64 << 10;
const CLIENT = 3 * 8 * 1024;

test('the bytes a GL call reads of the program\'s memory are lent, counted under what it read'
    + ' them for', async()=>{
    const traffic = await glTraffic({ textures: TEXTURES, frames: FRAMES });
    assert.deepEqual(traffic.lentBy, {
        texels: TEXTURES / 2 * (RGBA_LEVEL + DXT5_LEVEL),
        buffers: STILL + FRAMES * DYNAMIC,
        mapped: FRAMES * DYNAMIC,
        arrays: FRAMES * CLIENT,
    });
});
test('a map sends none of the store it writes into the mapping: the played map writes the same',
    async()=>{
        const traffic = await glTraffic({ textures: 0, frames: FRAMES });
        assert.equal(traffic.lentBy.writes ?? 0, 0);
        const map = traffic.methods.find(method=>method.name === 'glMapBufferARB');
        assert.ok(map && map.count === FRAMES, 'every frame maps');
        assert.ok(map.bytes < FRAMES * 256, `the maps' records carry no store: ${map.bytes} bytes`);
        // A frame sends its calls and where its data lies, none of the data.
        for (const bytes of traffic.frameBytes)
        {
            assert.ok(bytes < 4096,
                `a frame of ${traffic.frameDataBytes} bytes of data sent ${bytes}`);
        }
    });

test('a ring draw whose copied indices still lie in the program\'s memory sends a long copy once,'
    + ' then names it by address; a short one goes with its record each time', async()=>{
    /** @param {number} indices @param {number} frames */
    const sent = async(indices, frames)=>(await glTraffic({ textures: 0, frames,
        ringIndices: indices })).methods
        .filter(method=>/^(glDrawElements|commands)$/.test(method.name))
        .reduce((sum, method)=>sum + method.bytes, 0);
    /** What each later frame's draw sent. @param {number} indices */
    const later = async indices=>{
        const [few, many] = [await sent(indices, 2), await sent(indices, 2 + FRAMES)];
        assert.ok(few >= indices * 4, `the copy was sent: ${few} bytes`);
        return (many - few) / FRAMES;
    };
    const long = await later(1024);
    assert.ok(long < 256, `each later draw of 4096 bytes of indices sent ${long} bytes`);
    const short = await later(300);
    assert.ok(short >= 1200 && short < 1456, `and one of 1200 bytes ${short}`);
});

test('a client range no draw read for long goes on both sides at once: its next draw sends it',
    async()=>{
        /** What the last frame sent, after so many swaps without a draw. @param {number} swaps */
        const last = async swaps=>{
            const { frameBytes, diagnostics } = await glTraffic({ textures: 0, frames: 4,
                ringIndices: 1024, restSwaps: swaps });
            return { sent: /** @type {number} */ (frameBytes.at(-1)),
                kept: diagnostics.keptRanges };
        };
        const soon = await last(KEPT_FRAMES - 2);
        const late = await last(KEPT_FRAMES + 2);
        assert.ok(late.sent - soon.sent > 4000, `${soon.sent} bytes, then ${late.sent}`);
        assert.equal(soon.kept.aged, 0);
        assert.equal(late.kept.aged, soon.kept.ranges);
        // A ring's indices are watched at one draw and kept from the next.
        assert.equal(late.kept.bytes, soon.kept.bytes - 4096);
    });

test('what a GL call reads for is named by its kind', ()=>{
    assert.equal(glReadsAs('glTexSubImage2D'), 'texels');
    assert.equal(glReadsAs('glCompressedTexImage2DARB'), 'texels');
    assert.equal(glReadsAs('glTextureSubImage3D'), 'texels');
    assert.equal(glReadsAs('glDrawPixels'), 'texels');
    assert.equal(glReadsAs('glBufferSubDataARB'), 'buffers');
    assert.equal(glReadsAs('glNamedBufferData'), 'buffers');
    assert.equal(glReadsAs('glUnmapBufferARB'), 'mapped');
    assert.equal(glReadsAs('glFlushMappedBufferRange'), 'mapped');
    assert.equal(glReadsAs('glDrawElements'), 'arrays');
    assert.equal(glReadsAs('glMultiDrawArrays'), 'arrays');
    assert.equal(glReadsAs('glCallLists'), 'arrays');
    assert.equal(glReadsAs('glShaderSourceARB'), 'programs');
    assert.equal(glReadsAs('glLightfv'), 'other');
});

/** What the load of 16 levels (2.5 MB) hands the device's store, the cache's ceiling under a level. */
const LOAD = 8 * (RGBA_LEVEL + DXT5_LEVEL);
const STAGED = 512 << 10;

/** @param {any} diagnostics */
const keptOf = diagnostics=>({ store: diagnostics.keptTexels, held: diagnostics.heldTexels });

test('a load the cache has no room for goes to the device as it is given: nothing is left'
    + ' undrawn for the cache, nothing is lost, every texture is drawn', async()=>{
    const refusing = {
        space: { look: ()=>null, with: ()=>undefined, put: ()=>false, drop: ()=>{},
            dropPrefix: ()=>{},
            fill: ()=>false,
            hold: ()=>null },
        ask: async()=>false,
        put: ()=>false,
        forgo: ()=>{},
        inFlightLimit: STAGED,
    };
    const traffic = await glTraffic({ textures: 16, frames: 2, idleSwaps: 60,
        texelCache: refusing });
    const { store, held } = keptOf(traffic.diagnostics);
    assert.ok(LOAD > 4 * STAGED, 'the load is far over the limit');
    // Each texture went up once the program went on to the next (`levelsGiven`).
    // The blocks of the eight the device has only decoded are offered after, and stay.
    assert.equal(store.offered, 8, 'no undrawn level waited for the cache');
    assert.ok(store.peakInFlightBytes <= STAGED, `${store.peakInFlightBytes} bytes in flight`);
    assert.ok(store.peakPlainBytes <= STAGED, `${store.peakPlainBytes} plain bytes in the store`);
    assert.equal(store.declined, store.offered, 'every refused offer went back to its level');
    assert.equal(store.lost, 0);
    assert.equal(held.undrawn, 0, 'every texture reached the device');
});

test('a load into a cache with a ceiling under a level stays within the in-flight limit and'
    + ' draws every texture', async()=>{
    // The channel is now charged to this cache too. Leave less than
    // even the smaller compressed level available for textures.
    const run = await openRunCache({ budget: 192 << 10 });
    const joined = run.join();
    const names = channelSpace(joined, run.serve('texels'));
    try
    {
        const { ceiling, bytes } = run.figures().account.kinds.cache;
        assert.ok(ceiling !== null && ceiling > bytes && ceiling - bytes < DXT5_LEVEL);
        const traffic = await glTraffic({ textures: 16, frames: 2, idleSwaps: 60,
            texelCache: { ...names, ask: names.ask, put: names.put, forgo: names.forgo,
                space: names.space, inFlightLimit: STAGED } });
        const { store, held } = keptOf(traffic.diagnostics);
        assert.ok(store.peakInFlightBytes <= STAGED, `${store.peakInFlightBytes} bytes in flight`);
        assert.ok(store.peakPlainBytes <= STAGED, `${store.peakPlainBytes} plain bytes`);
        assert.equal(store.lost, 0);
        assert.equal(held.undrawn, 0, 'every texture reached the device');
    }
    finally
    {
        await names.close();
        run.close();
    }
});

test('a level\'s texels and buffer data leave the batches: the load\'s bytes are its calls',
    async()=>{
        const lent = await glTraffic({ textures: 16, frames: 2 });
        assert.ok(lent.loadBytes < 16 << 10, `the load carries ${lent.loadBytes} bytes`);
        // The load's data, and each frame's update of its dynamic buffer (64 KB).
        assert.equal((lent.lentBy.texels ?? 0) + (lent.lentBy.buffers ?? 0),
            lent.uploadedBytes + 2 * (64 << 10));
    });
test('after a level\'s uploads, before any draw, the worker holds the texels of none of its'
    + ' textures but the last one given, and the batches carried none', async()=>{
    /** @type {any} */
    let held = null;
    await glTraffic({ textures: 16, frames: 1,
        loaded: diagnostics=>{
            held = diagnostics()?.heldTexels;
        } });
    // The last texture given, a DXT5 level, waits for the program to go on.
    assert.equal(held.undrawnBytes, 0);
    assert.ok(held.undrawn <= 1 && held.undrawnBlockBytes <= 256 * 256, JSON.stringify(held));
});
