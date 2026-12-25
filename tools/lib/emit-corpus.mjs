/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../../modules/cork/src/decode/decoder.js';
import { FrameFallback } from '../../modules/cork/src/emit/region.js';
import { formRegion } from '../../modules/cork/src/region.js';
import {
    CODE, POOL, bodyOf, preambleOf, programBytes, random,
} from '../../modules/cork/src/testing/sequences.js';

/** Where the micro runner places an image (`modules/cork/bench/micro/run.mjs`). */
export const IMAGE_BASE = 0x401000;

/**
 * The host every module is emitted for, whatever machine runs the gate: an x64
 * one, which is where the kept digest was written. An arm64 host emits some
 * forms otherwise, and the gate would fail there for a translation nobody changed.
 */
export const HOST = { simd: true, tailCalls: true, sharedMemory: true, defaultNaNNegative: true,
    armHost: false };

/** One run of a space's frames, as a process is given it. */
export const RUN = { at: 128 << 20, bytes: 2 ** 31 - (128 << 20) };

/** The option sets a module is emitted under: the configurations runs use. */
export const OPTIONS = [
    {},
    { hash: true, callReturn: true, looseStacks: true },
    { hash: true, callReturn: true, looseStacks: true, atomic: true, processors: 3 },
    { precise: true },
    { wide: true },
    { checked: false },
].map(options=>({ ...options, hostFeatures: HOST }));

/** Those of a process of one run: its flat code, a region gone to the frame table there, the
 * flat code as a process's executors share it, wherever its range lies, and a region that asks
 * where a page off its home does. */
export const RUN_OPTIONS = [{ frameFallback: 0 }, { frameFallback: FrameFallback.TABLE },
    { frameFallback: 0, placed: true },
    { frameFallback: FrameFallback.ASKS }].map(options=>({ hash: true, callReturn: true,
    looseStacks: true, run: RUN, hostFeatures: HOST, ...options }));

/** @param {Uint8Array} image @param {32 | 64} bits @param {number} [limit] @param {number} [outside] */
export function imageEntries(image, bits, limit = 80, outside = 0xf4){
    const read = (/** @type {number} */ address)=>{
        const offset = address - IMAGE_BASE;
        return offset >= 0 && offset < image.length ? image[offset] : outside;
    };
    // The regions an image's run would form, found as its code reaches them:
    // breadth first from the entry over every block's exits and calls.
    const queue = [IMAGE_BASE];
    const seen = new Set(queue);
    const entries = [];
    while (queue.length > 0 && entries.length < limit)
    {
        const entry = /** @type {number} */ (queue.shift());
        entries.push(entry);
        const region = formRegion(read, entry, bits === 64 ? { mode: MODE_64 } : {});
        for (const block of region.blocks)
        {
            for (const target of block.exit.targets)
            {
                if (target >= IMAGE_BASE && target < IMAGE_BASE + image.length && !seen.has(target))
                {
                    seen.add(target);
                    queue.push(target);
                }
            }
        }
    }
    return entries;
}

/** @param {32 | 64} bits @param {number} [limit] @param {number} [outside] */
export function* images(bits, limit, outside){
    const folder = new URL(`../../modules/cork/bench/micro/images${bits === 64 ? '64' : ''}/`,
        import.meta.url);
    for (const file of readdirSync(folder).filter(name=>name.endsWith('.bin')).sort())
    {
        const code = readFileSync(new URL(file, folder));
        yield { file, code, entries: imageEntries(code, bits, limit, outside) };
    }
}

/** The seeded forms are x86 only. @param {32 | 64} bits @param {number} [limit] @param {number} [sequences] */
export function* corpus(bits, limit, sequences = 400){
    for (const { file, code, entries } of images(bits, limit))
    {
        for (const entry of entries)
        {
            yield { name: `${file}@${entry.toString(16)}`, code, at: IMAGE_BASE, entry };
        }
    }
    if (bits === 32)
    {
        const next = random(0x5eed);
        for (let i = 0; i < sequences; i++)
        {
            const code = programBytes([...preambleOf(next), ...bodyOf(next, { pool: POOL })]);
            yield { name: `sequence${i}`, code, at: CODE, entry: CODE };
        }
    }
}
