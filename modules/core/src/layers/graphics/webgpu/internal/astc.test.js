/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bytesPerCall } from '../../../../../../../tools/fixtures/allocation.mjs';
import { decodeS3tc } from '../../../media/internal/s3tc.js';
import { BLOCK_BYTES, blocksToAstc, hasFourthColour } from './astc.js';
import { decodeAstc } from './astc-decode.fixture.js';

/** @typedef {import('./astc.js').BlockKind} BlockKind */

/** @param {number} seed */
const random = seed=>(/** @type {number} */ below)=>{
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return (seed >>> 8) % below;
};

/** Random blocks, those of DXT1 without its fourth colour.
 * @param {BlockKind} kind @param {number} count @param {number} seed */
function blocksOf(kind, count, seed){
    const next = random(seed);
    const bytes = Uint8Array.from({ length: count * BLOCK_BYTES[kind] }, ()=>next(256));
    const view = new DataView(bytes.buffer);
    if (kind !== 'dxt1')
    {
        return bytes;
    }
    for (let at = 0; at < bytes.length; at += 8)
    {
        const indices = view.getUint32(at + 4, true);
        if (view.getUint16(at, true) <= view.getUint16(at + 2, true))
        {
            view.setUint32(at + 4, indices & ~((indices & indices >>> 1 & 0x55555555) << 1), true);
        }
    }
    return bytes;
}

/** @param {BlockKind} kind @param {Uint8Array} blocks */
const astcOf = (kind, blocks)=>{
    const count = blocks.length / BLOCK_BYTES[kind];
    const words = new Uint32Array(count * 4);
    blocksToAstc(kind, blocks, 0, words, 0, count);
    return new Uint8Array(words.buffer);
};

/**
 * The worst difference of colour and of alpha between a kind's blocks and what they became.
 *
 * @param {BlockKind} kind @param {Uint8Array} blocks @param {number} width
 * @param {number} height
 */
const worst = (kind, blocks, width, height)=>{
    const got = decodeAstc(astcOf(kind, blocks), width, height);
    const want = /** @type {Uint8Array} */ (decodeS3tc(blocks, kind, width, height));
    const most = [0, 0];
    want.forEach((value, at)=>{
        const what = (at & 3) === 3 ? 1 : 0;
        most[what] = Math.max(most[what], Math.abs(value - got[at]));
    });
    return most;
};

test('DXT1 decodes from ASTC within two steps, of four stops or of three', ()=>{
    const blocks = blocksOf('dxt1', 4096, 1);
    const [colour, alpha] = worst('dxt1', blocks, 256, 256);
    assert.ok(colour <= 2 && alpha === 0, `colour ${colour}, alpha ${alpha}`);
});

test('DXT3 and DXT5 of one alpha a block decode within two steps, and that alpha exactly', ()=>{
    for (const kind of /** @type {const} */ (['dxt3', 'dxt5']))
    {
        const next = random(2);
        const blocks = blocksOf(kind, 4096, 3);
        for (let at = 0; at < blocks.length; at += 16)
        {
            const alpha = next(256);
            blocks.fill(kind === 'dxt3' ? alpha % 16 * 17 : 0, at, at + 8);
            blocks[at] = kind === 'dxt5' ? alpha : blocks[at];
        }
        const [colour, alpha] = worst(kind, blocks, 256, 256);
        assert.ok(colour <= 2 && alpha === 0, `${kind}: colour ${colour}, alpha ${alpha}`);
    }
});

test('alpha of two values is kept exactly where they are none and whole, and any other within a'
    + ' sixth of what its block spans', ()=>{
    for (const kind of /** @type {const} */ (['dxt3', 'dxt5']))
    {
        const blocks = blocksOf(kind, 4096, 4);
        const got = decodeAstc(astcOf(kind, blocks), 16384, 4);
        const want = /** @type {Uint8Array} */ (decodeS3tc(blocks, kind, 16384, 4));
        for (let block = 0; block < 4096; block++)
        {
            const texels = Array.from({ length: 16 }, (_, k)=>
                ((k >> 2) * 16384 + block * 4 + (k & 3)) * 4);
            const alphas = texels.map(at=>want[at + 3]);
            const span = Math.max(...alphas) - Math.min(...alphas);
            for (const at of texels)
            {
                // The ends are at 48 levels, three of 255 off at the most.
                assert.ok(Math.abs(got[at + 3] - want[at + 3]) <= span / 6 + 4, `block ${block}`);
                for (let channel = 0; channel < 3; channel++)
                {
                    assert.ok(Math.abs(got[at + channel] - want[at + channel]) <= 6);
                }
            }
        }
        // Cut out: none and whole alone.
        const cut = blocksOf(kind, 1024, 5);
        const next = random(6);
        for (let at = 0; at < cut.length; at += 16)
        {
            const shape = Uint8Array.from({ length: 16 }, ()=>next(2));
            cut.fill(0, at, at + 8);
            if (kind === 'dxt5')
            {
                cut[at + 1] = 255;
                shape.forEach((whole, k)=>{
                    const bit = 16 + k * 3;
                    cut[at + (bit >> 3)] |= whole << (bit & 7);
                });
                continue;
            }
            shape.forEach((whole, k)=>{
                cut[at + (k >> 1)] |= whole * 15 << (k & 1) * 4;
            });
        }
        assert.equal(worst(kind, cut, 128, 128)[1], 0, `${kind} cut out`);
    }
});

test('the blocks of an image keep their order, one past its edge whole, from any byte to any word'
    + ' and with nothing written beside', ()=>{
    for (const kind of /** @type {const} */ (['dxt1', 'dxt3', 'dxt5']))
    {
        const blocks = blocksOf(kind, 6, 7);
        const [colour] = worst(kind, blocks, 10, 6);
        assert.ok(colour <= 6);
        const shifted = new Uint8Array(blocks.length + 3);
        shifted.set(blocks, 3);
        const words = new Uint32Array(6 * 4 + 2).fill(7);
        blocksToAstc(kind, shifted, 3, words, 1, 6);
        assert.deepEqual([words[0], words[25]], [7, 7]);
        assert.deepEqual(new Uint8Array(words.buffer, 4, 96), astcOf(kind, blocks));
    }
});

test('a fourth colour is found in blocks of three stops alone', ()=>{
    const block = new Uint8Array(8);
    const view = new DataView(block.buffer);
    view.setUint16(0, 0x0010, true);
    view.setUint16(2, 0x8000, true);
    view.setUint32(4, 0b11 << 10, true);
    assert.equal(hasFourthColour(block), true);
    view.setUint16(0, 0x8000, true);
    view.setUint16(2, 0x0010, true);
    assert.equal(hasFourthColour(block), false, 'the same index of a four-stop block is a colour');
    assert.equal(hasFourthColour(blocksOf('dxt1', 2000, 8)), false);
});

test('a level is transcoded with nothing made', async()=>{
    for (const kind of /** @type {const} */ (['dxt1', 'dxt3', 'dxt5']))
    {
        const blocks = blocksOf(kind, 256, 9);
        const words = new Uint32Array(1024);
        const made = await bytesPerCall(()=>blocksToAstc(kind, blocks, 0, words, 0, 256));
        assert.ok(made < 2, `${kind}: ${made} bytes a level of 256 blocks`);
    }
});

test('no channel is written brighter or darker than it was: their errors come out even', ()=>{
    // A tie between two levels taken up at both ends drew Doom 3's lit walls paler all over.
    for (const kind of /** @type {const} */ (['dxt3', 'dxt5']))
    {
        const blocks = blocksOf(kind, 16384, 10);
        const got = decodeAstc(astcOf(kind, blocks), 512, 512);
        const want = /** @type {Uint8Array} */ (decodeS3tc(blocks, kind, 512, 512));
        const sums = [0, 0, 0, 0];
        want.forEach((value, at)=>{
            sums[at & 3] += got[at] - value;
        });
        const means = sums.map(sum=>sum / (512 * 512));
        assert.ok(means.every(mean=>Math.abs(mean) < 0.1), `${kind}: ${means}`);
    }
});
