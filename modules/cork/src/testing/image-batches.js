/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Batch modules of the micro workloads' images, for the tests of what is read off one
 * (`cut-module.js`, `module-functions.js`).
 */

import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion } from '../region.js';
import { emitBatch } from '../runtime/emit-built.js';
import { ownLayout } from '../runtime/layout.js';
import { features } from '../wasm/features.js';

const IMAGE_BASE = 0x401000;
export const FEATURES = features();

/** The first regions of an image, `most` of them, and what they were formed by.
 * @param {number} bits @param {string} name @param {number} [most] */
export function regionsOf(bits, name, most = 24){
    const image = readFileSync(new URL(`../../bench/micro/images${bits === 64 ? '64' : ''}/${name}`,
        import.meta.url));
    const read = (/** @type {number} */ at)=>image[at - IMAGE_BASE] ?? 0xf4;
    const mode = bits === 64 ? { mode: MODE_64 } : {};
    const translatable = (/** @type {number} */ at)=>at >= IMAGE_BASE
        && at < IMAGE_BASE + image.length;
    const entries = [IMAGE_BASE];
    const regions = [];
    for (let i = 0; i < entries.length && i < most; i++)
    {
        const region = formRegion(read, entries[i], { ...mode, translatable });
        regions.push(region);
        for (const target of region.blocks.flatMap(block=>block.exit.targets))
        {
            if (translatable(target) && !entries.includes(target))
            {
                entries.push(target);
            }
        }
    }
    return { regions, read, mode, layout: ownLayout({ ramSize: 8 << 20, hashSlots: 1 << 16,
        ...bits === 64 ? { bits } : {} }) };
}

/** An image's first regions as one batch; every third with its copies.
 * @param {number} bits @param {string} name @param {boolean} place
 * @param {Parameters<typeof emitBatch>[3]} [options]  beside those */
export function batchOf(bits, name, place, options = {}){
    const { regions, layout } = regionsOf(bits, name);
    return emitBatch(regions.map((region, i)=>({ region, entryTop: 0, copies: i % 3 === 0 })),
        layout, FEATURES, { hash: true, place, ...options }).module;
}

/** The batches the tests go over: each image's, its functions placed and not. */
export const BATCHES = [32, 64].flatMap(bits=>readdirSync(new URL(
    `../../bench/micro/images${bits === 64 ? '64' : ''}/`, import.meta.url))
    .filter(name=>/^(crc|fmath|game|load|lua|sort|str|switch)/.test(name)).sort()
    .flatMap(name=>[false, true].map(place=>({ bits, name, place,
        where: `${name}, ${place ? 'placed' : 'free'}` }))));
