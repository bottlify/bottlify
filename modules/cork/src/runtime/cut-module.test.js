/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Regions cut out of a batch's module (`cut-module.js`): the order of a batch module's
 * functions that a cut rests on, and what a cut holds. That it runs as the batch does is the
 * gate's (`cut-module.itest.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion } from '../region.js';
import { features } from '../wasm/features.js';
import { decodeFunctions } from '../testing/wasm-liveness.js';
import { cutModule } from './cut-module.js';
import { emitBatch } from './emit-built.js';
import { ownLayout } from './layout.js';

const IMAGE_BASE = 0x401000;
const FEATURES = features();

/** The first regions of an image, as one batch; every third with its copies.
 * @param {number} bits @param {string} name @param {boolean} place */
function batchOf(bits, name, place){
    const image = readFileSync(new URL(`../../bench/micro/images${bits === 64 ? '64' : ''}/${name}`,
        import.meta.url));
    const read = (/** @type {number} */ at)=>image[at - IMAGE_BASE] ?? 0xf4;
    const form = { ...bits === 64 ? { mode: MODE_64 } : {}, translatable: (/** @type {number} */ at)=>
        at >= IMAGE_BASE && at < IMAGE_BASE + image.length };
    const entries = [IMAGE_BASE];
    const regions = [];
    for (let i = 0; i < entries.length && i < 24; i++)
    {
        const region = formRegion(read, entries[i], form);
        regions.push(region);
        for (const target of region.blocks.flatMap(block=>block.exit.targets))
        {
            if (form.translatable(target) && !entries.includes(target))
            {
                entries.push(target);
            }
        }
    }
    const layout = ownLayout({ ramSize: 8 << 20, hashSlots: 1 << 16,
        ...bits === 64 ? { bits } : {} });
    return emitBatch(regions.map((region, i)=>({ region, entryTop: 0, copies: i % 3 === 0 })),
        layout, FEATURES, { hash: true, place }).module;
}

/** A module's functions by index: imported ones undefined. @param {Uint8Array} wasm */
function opened(wasm){
    const module = new WebAssembly.Module(/** @type {Uint8Array<ArrayBuffer>} */ (wasm));
    const imported = WebAssembly.Module.imports(module).filter(one=>one.kind === 'function').length;
    const bodies = decodeFunctions(wasm);
    /** @param {number} index @returns {number[]} the module's own functions it calls */
    const calls = index=>bodies[index - imported].ops.filter(({ op })=>op === 0x10 || op === 0x12)
        .map(({ value })=>/** @type {number} */ (value)).filter(value=>value >= imported);
    return { module, imported, count: bodies.length, bodies, calls };
}

/** Where each `r<i>` is, off the exports. @param {Uint8Array} wasm */
function exported(wasm){
    /** @type {Map<string, number>} */
    const found = new Map();
    const text = Buffer.from(wasm).toString('latin1');
    for (const { name } of WebAssembly.Module.exports(opened(wasm).module))
    {
        if (/^r\d+$/.test(name))
        {
            const at = text.indexOf(String.fromCharCode(name.length) + name + '\0')
                + name.length + 2;
            found.set(name, wasm[at] < 128 ? wasm[at] : (wasm[at] & 127) + wasm[at + 1] * 128);
        }
    }
    return found;
}

const modules = [32, 64].flatMap(bits=>readdirSync(new URL(
    `../../bench/micro/images${bits === 64 ? '64' : ''}/`, import.meta.url))
    .filter(name=>/^(crc|fmath|game|load|lua|sort|str|switch)/.test(name)).sort()
    .flatMap(name=>[false, true].map(place=>({ where: `${name}, ${place ? 'placed' : 'free'}`,
        place, wasm: batchOf(bits, name, place) }))));

test('a batch module\'s shared functions come first, then each region\'s own, its copies after it,'
    + ' and a region calls no other', ()=>{
    let copies = 0;
    for (const { where, wasm } of modules)
    {
        const { imported, count, calls } = opened(wasm);
        const starts = [...exported(wasm).values()];
        assert.deepEqual(starts, [...starts].sort((a, b)=>a - b), where);
        starts.forEach((start, i)=>{
            const end = starts[i + 1] ?? imported + count;
            assert.ok(end - start <= 2, `${where}: ${end - start} functions of region ${i}`);
            copies += end - start - 1;
            for (let at = start; at < end; at++)
            {
                assert.ok(calls(at).every(to=>to < starts[0] || to >= start && to < end),
                    `${where}: region ${i} calls ${calls(at)}`);
            }
        });
    }
    assert.ok(copies > 20, `${copies} with copies`);
});

test('a cut holds the regions asked for as they were, and nothing of the others', ()=>{
    let cuts = 0;
    for (const { where, wasm, place } of modules)
    {
        const names = [...exported(wasm).keys()];
        const whole = opened(wasm);
        const at = exported(wasm);
        for (const wanted of [...names.map(name=>[name]), names.filter((_, i)=>i % 4 === 1), names])
        {
            const cut = cutModule(wasm, new Set(wanted));
            assert.ok(cut !== null, where);
            const here = opened(cut);
            const now = exported(cut);
            assert.deepEqual([...now.keys()].sort(), [...wanted].sort(), where);
            for (const name of wanted)
            {
                const [from, to] = [at.get(name) ?? 0, now.get(name) ?? 0];
                assert.deepEqual(here.bodies[to - here.imported],
                    whole.bodies[from - whole.imported], `${where}: ${name}`);
                assert.ok(here.calls(to).every(call=>call < (at.get(names[0]) ?? 0)
                    || from === to), `${where}: ${name} moved, with calls of its own`);
            }
            const others = (/** @type {WebAssembly.Module} */ module)=>
                WebAssembly.Module.exports(module).filter(one=>!/^r\d+$/.test(one.name));
            assert.deepEqual(others(here.module), others(whole.module));
            // A placed module's transfer function names every region's by index.
            assert.ok(place || wanted.length > 1 || here.count <= whole.count);
            cuts++;
        }
    }
    assert.ok(cuts > 300, `${cuts} cuts`);
});

test('a cut of one region without copies holds no function but it and the shared ones', ()=>{
    for (const { where, wasm } of modules.filter(one=>!one.place))
    {
        const starts = [...exported(wasm)];
        const { imported } = opened(wasm);
        starts.forEach(([name, start], i)=>{
            if (i + 1 < starts.length && starts[i + 1][1] === start + 1)
            {
                const cut = cutModule(wasm, new Set([name]));
                assert.equal(opened(/** @type {Uint8Array} */ (cut)).count,
                    starts[0][1] - imported + 1, `${where}: ${name}`);
            }
        });
    }
});

/** What a module's branch hints say, by function: `[index, [offset, taken][]][]`.
 * @param {Uint8Array} wasm */
function hintsIn(wasm){
    const [section] = WebAssembly.Module.customSections(new WebAssembly.Module(
        /** @type {Uint8Array<ArrayBuffer>} */ (wasm)), 'metadata.code.branch_hint');
    const bytes = new Uint8Array(section ?? new ArrayBuffer(1));
    let at = 0;
    const next = ()=>{
        let value = 0;
        for (let scale = 1; ; scale *= 128)
        {
            const byte = bytes[at++];
            value += (byte & 127) * scale;
            if (byte < 128)
            {
                return value;
            }
        }
    };
    return new Map(Array.from({ length: next() }, ()=>[next(), Array.from({ length: next() }, ()=>
        [next(), next(), next()])]));
}

test('a cut keeps its regions\' branch hints and names, at their functions\' places', ()=>{
    let hinted = 0;
    for (const { where, wasm } of modules)
    {
        const at = exported(wasm);
        const hints = hintsIn(wasm);
        for (const [name, from] of at)
        {
            const cut = /** @type {Uint8Array} */ (cutModule(wasm, new Set([name])));
            const to = exported(cut).get(name) ?? 0;
            const now = hintsIn(cut);
            assert.deepEqual(now.get(to), hints.get(from), `${where}: ${name}`);
            const order = [...now.keys()];
            assert.deepEqual(order, [...order].sort((a, b)=>/** @type {number} */ (a)
                - /** @type {number} */ (b)), 'the engine takes them in order alone');
            hinted += hints.has(from) ? 1 : 0;
            assert.equal(WebAssembly.Module.customSections(new WebAssembly.Module(
                /** @type {Uint8Array<ArrayBuffer>} */ (cut)), 'name').length, 1);
        }
    }
    assert.ok(hinted > 100, `${hinted} regions with hints`);
});
