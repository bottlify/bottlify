/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { caseOf, sameTexels } from './vertex-pull-gate.mjs';

const bitsOf = (/** @type {number} */ value)=>new Uint32Array(Float32Array.of(value).buffer)[0];

/** The seeds of a format's cases among the gate's first. @param {string} format */
const casesOf = format=>Array.from({ length: 400 }, (_, seed)=>caseOf(seed + 1))
    .filter(scene=>scene.format === format);

/**
 * A normalised case's texels as `convert` makes a byte a float.
 *
 * @param {ReturnType<typeof caseOf>} scene @param {(byte: number) => number} convert
 */
const texels = (scene, convert)=>{
    const { bytes, stride } = scene.arms[1];
    return Array.from({ length: scene.instances * scene.vertices }, (_, at)=>{
        const element = scene.perInstance ? Math.floor(at / scene.vertices)
            : scene.startVertex + at % scene.vertices;
        return [0, 0, 0, 1].map((missing, channel)=>bitsOf(channel < scene.size
            ? convert(bytes[element * stride + channel]) : missing));
    }).flat();
};
const exact = (/** @type {number} */ byte)=>byte / 255;
/** A card's: by a reciprocal rounded once. @param {number} byte */
const reciprocal = byte=>Math.fround(byte * Math.fround(1 / 255));

test('a card one unit off n / 255 agrees with a reading that is exact, and not the other way', ()=>{
    for (const format of ['unorm8', 'unorm8x2', 'unorm8x4'])
    {
        const scenes = casesOf(format);
        assert.ok(scenes.length > 0, format);
        let off = 0;
        for (const scene of scenes)
        {
            const right = texels(scene, exact);
            const card = texels(scene, reciprocal);
            assert.ok(sameTexels(scene, right, right));
            assert.ok(sameTexels(scene, right, card), `${format}, seed ${scene.seed}`);
            if (card.some((word, at)=>word !== right[at]))
            {
                off++;
                assert.ok(!sameTexels(scene, card, right), 'the unit is the fetch\'s alone');
            }
            const other = [...right];
            other[0] ^= 2;
            assert.ok(!sameTexels(scene, right, other), 'two units are no rounding');
        }
        assert.ok(off > 0, `${format}: some values differ`);
    }
});

test('every other format is the same bits', ()=>{
    for (const format of ['unorm16x2', 'snorm8x2', 'float32x2'])
    {
        const [scene] = casesOf(format);
        assert.ok(scene, format);
        assert.ok(sameTexels(scene, [5, 6, 7, 8], [5, 6, 7, 8]));
        assert.ok(!sameTexels(scene, [5, 6, 7, 8], [5, 6, 7, 9]));
    }
});
