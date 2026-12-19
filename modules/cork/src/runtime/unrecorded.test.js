/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The gate of a region kept without its instruction records (`withoutRecords`): what the
// runtime asks of it answers as the region with its records does, and formed again for
// the emitter (`withRecords`) it is that region, records and all. Over the micro
// workloads' images and seeded programs, 32- and 64-bit.

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion, withRecords } from '../region.js';
import { CODE, POOL, bodyOf, preambleOf, programBytes, random } from '../testing/sequences.js';
import { nested, pool } from '../testing/long-machine.js';
import { callsOf, codeSpansOf, crtOf, emptiesOf, spansOf, summaryOf, throughStack, usesX87,
    withoutRecords } from './summary.js';

const IMAGE_BASE = 0x401000;
const REGIONS = 40;

/** @typedef {import('../region.js').Region} Region */
/** @typedef {{ name: string, read: (address: number) => number, entries: number[],
 *     form: Parameters<typeof formRegion>[2] }} Body */

/** @param {Region} region @param {number} top */
const answers = (region, top)=>({
    x87: usesX87(region),
    stack: throughStack(region),
    calls: callsOf(region, top),
    spans: spansOf(region),
    code: codeSpansOf(region),
    empties: [...emptiesOf(region)],
    crt: crtOf(region),
    summary: summaryOf(region, top),
});

/** Everything forming decides but the records. @param {Region} region */
const decided = region=>{
    const rest = { .../** @type {Region & { unrecorded?: unknown }} */ (region) };
    delete rest.unrecorded;
    return { ...rest, blocks: region.blocks.map(({ start, end, exit })=>({ start, end, exit })) };
};

/**
 * The regions of an image, found as its code reaches them: breadth first from its entry
 * over every block's exits (`emit-digest.mjs`).
 * @param {number} bits @returns {Body[]}
 */
function images(bits){
    const folder = new URL(bits === 64 ? '../../bench/micro/images64/'
        : '../../bench/micro/images/', import.meta.url);
    return readdirSync(folder).filter(name=>name.endsWith('.bin')).sort().map(name=>{
        const image = readFileSync(new URL(name, folder));
        const end = IMAGE_BASE + image.length;
        /** @param {number} address */
        const read = address=>(address >= IMAGE_BASE && address < end
            ? image[address - IMAGE_BASE] : 0xf4);
        const form = { ...bits === 64 ? { mode: MODE_64 } : {},
            translatable: (/** @type {number} */ address)=>address >= IMAGE_BASE && address < end };
        const queue = [IMAGE_BASE];
        const seen = new Set(queue);
        const entries = [];
        while (queue.length > 0 && entries.length < REGIONS)
        {
            const entry = /** @type {number} */ (queue.shift());
            entries.push(entry);
            for (const block of formRegion(read, entry, form).blocks)
            {
                for (const target of block.exit.targets)
                {
                    if (target >= IMAGE_BASE && target < end && !seen.has(target))
                    {
                        seen.add(target);
                        queue.push(target);
                    }
                }
            }
        }
        return { name, read, entries, form };
    });
}

/** @param {Uint8Array} code @param {number} at @param {string} name
 * @param {Parameters<typeof formRegion>[2]} form @returns {Body} */
const program = (code, at, name, form)=>({ name, entries: [at], form,
    read: address=>code[address - at] ?? 0xf4 });

/** @param {Body[]} bodies */
function judge(bodies){
    let regions = 0;
    let x87 = 0;
    for (const { name, read, entries, form } of bodies)
    {
        for (const entry of entries)
        {
            const where = `${name} at 0x${entry.toString(16)}`;
            const full = formRegion(read, entry, form);
            const tops = usesX87(full) ? [0, 5] : [0];
            x87 += tops.length - 1;
            for (const top of tops)
            {
                const lean = withoutRecords(formRegion(read, entry, form), top);
                assert.deepEqual(decided(lean), decided(full), `${where}: formed otherwise`);
                assert.deepEqual(answers(lean, top), answers(formRegion(read, entry, form), top),
                    `${where}, top ${top}: answers otherwise`);
                if (lean.blocks.length > 0)
                {
                    assert.throws(()=>lean.blocks[0].instructions, /without its instructions/);
                }
                if (tops.length > 1)
                {
                    assert.throws(()=>summaryOf(lean, (top + 1) & 7), /summed at top/, where);
                }
                const given = { ...form, translatable: undefined };
                assert.deepEqual(withRecords(lean, given), full,
                    `${where}: formed again otherwise`);
            }
            regions++;
        }
    }
    return { regions, x87 };
}

test('a region kept without its records answers as with them, and forms again as it was: 32-bit',
    ()=>{
        const next = random(0x1ea4);
        const sequences = Array.from({ length: 200 }, (_, i)=>program(
            programBytes([...preambleOf(next), ...bodyOf(next, { pool: POOL })]), CODE,
            `sequence ${i}`, {}));
        const { regions, x87 } = judge([...images(32), ...sequences]);
        // Not hollow: the images and sequences hold x87 regions and many others.
        assert.ok(regions > 700 && x87 > 100, `${regions} regions, ${x87} x87`);
    });

test('a region kept without its records answers as with them, and forms again as it was: 64-bit',
    ()=>{
        const instructions = pool();
        const programs = Array.from({ length: 150 }, (_, i)=>{
            const { code } = nested(instructions, 0x2005 + i);
            return program(Buffer.from(code, 'hex'), 0x10000, `nested ${i}`, { mode: MODE_64 });
        });
        const { regions } = judge([...images(64), ...programs]);
        assert.ok(regions > 500, `${regions} regions`);
    });

test('a region whose code was written while it was formed is not formed again as another', ()=>{
    // Forming reads the code a byte at a time and copies what it read once it is done: a
    // store by another thread in between leaves a region whose blocks are not its bytes'.
    const code = Uint8Array.from([0x40, 0x41, 0x42, 0xc3]);
    const region = withoutRecords(formRegion(address=>code[address - CODE] ?? 0xf4, CODE), 0);
    assert.notEqual(withRecords(region, {}), null);
    region.sources?.[0].bytes.set([0xeb, 0xfe], 1);
    assert.equal(withRecords(region, {}), null);
});
