/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of regions cut out of a stored batch (`cut-module.js`): two machines over one store,
 * one running the batches whole and one with every region a cut of its own. Each region of the
 * micro workloads' images runs on both from the same seeded registers; how it left, the state
 * page and all of the guest's memory must be the same.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { MODE_64 } from '../decode/decoder.js';
import { formRegion } from '../region.js';
import { random } from '../testing/sequences.js';
import { ownLayout, pagesFor, tablesSize } from './layout.js';
import { createCorkRuntime } from './cork-runtime.js';

const IMAGE_BASE = 0x401000;
const RAM = 6 << 20;
const REGIONS = 240;
const STATES = 5;
const STATE_PAGE = 4096;

/** The entries of an image's first regions, breadth first. @param {Uint8Array} image
 * @param {number} bits */
function entriesOf(image, bits){
    const inside = (/** @type {number} */ at)=>at >= IMAGE_BASE && at < IMAGE_BASE + image.length;
    const read = (/** @type {number} */ at)=>(inside(at) ? image[at - IMAGE_BASE] : 0xf4);
    const entries = new Set([IMAGE_BASE]);
    let formed = 0;
    for (const entry of entries)
    {
        if (++formed > REGIONS)
        {
            break;
        }
        for (const block of formRegion(read, entry, { translatable: inside,
            ...bits === 64 ? { mode: MODE_64 } : {} }).blocks)
        {
            block.exit.targets.filter(inside).forEach(target=>entries.add(target));
        }
    }
    return [...entries].slice(0, REGIONS);
}

/**
 * @param {Uint8Array} image @param {number} bits @param {Map<string, Uint8Array>} records
 * @param {object} config
 */
function machine(image, bits, records, config){
    const long = bits === 64;
    const layout = ownLayout({ ramSize: RAM, hashSlots: 1 << 16, ...long ? { bits: 64 } : {} });
    const memory = new WebAssembly.Memory({ initial: pagesFor(layout, tablesSize(layout)) });
    const all = new Uint8Array(memory.buffer);
    const view = new DataView(memory.buffer);
    const ram = all.subarray(layout.ramBase, layout.ramBase + RAM);
    view.setUint8(layout.x87Empty, 0xff);
    view.setUint16(layout.x87Control, 0x37f, true);
    ram.set(image, IMAGE_BASE);
    const store = {
        get: async(/** @type {string} */ key)=>records.get(key) ?? null,
        put: async(/** @type {string} */ key, /** @type {Uint8Array} */ bytes)=>{
            records.set(key, bytes.slice());
        },
        getManyNow: (/** @type {string[]} */ keys)=>keys.map(key=>records.get(key) ?? null),
    };
    const runtime = createCorkRuntime({ memory, layout, read: address=>ram[address] ?? 0,
        imports: { trap: ()=>0, rdtsc: ()=>0 }, now: ()=>0,
        // The calls not sampled: which runs a sample falls in differs between the two machines,
        // and its flag lies in the state page they are compared by.
        config: { store, bundleId: 'gate', relinkAfter: 0, volatileAfter: Infinity,
            callTargets: false, ...config,
            ...long ? { mode: MODE_64, bits: 64 } : {} } });
    const clean = all.slice(0, STATE_PAGE);
    const start = ram.slice();
    const live = (/** @type {number} */ entry)=>runtime.entryOf(entry, 0) >= 0;
    return {
        runtime, live,
        state: all.subarray(0, STATE_PAGE), ram,
        /** The entries translated, `step` at a time; one refused is left.
         * @param {number[]} entries @param {number} step */
        async translate(entries, step){
            for (let at = 0; at < entries.length; at += step)
            {
                const now = entries.slice(at, at + step);
                for (let turn = 0; turn < 20 && !now.every(live); turn++)
                {
                    now.filter(entry=>!live(entry)).forEach(entry=>runtime.noteHot(entry, 0, 64));
                    await runtime.translatePending();
                    await new Promise(resolve=>setImmediate(resolve));
                }
            }
        },
        reset(){
            all.set(clean);
            ram.set(start);
        },
        /** @param {number} entry @param {number[]} registers @param {number} budget */
        run(entry, registers, budget){
            registers.forEach((value, i)=>(long
                ? view.setBigUint64(layout.regs + i * 8, BigInt(value), true)
                : view.setUint32(layout.regs + i * 4, value, true)));
            view.setUint32(layout.eip, entry, true);
            return runtime.run(runtime.entryOf(entry, 0), budget).kind;
        },
    };
}

/** Pointers into data for the most part, small numbers and any. @param {() => number} next
 * @param {number} bits */
const registersOf = (next, bits)=>Array.from({ length: bits === 64 ? 16 : 8 }, (_, i)=>{
    const what = next();
    return i === 4 ? 0x500000 + Math.floor(next() * 64) * 16
        : what < 0.6 ? 0x480000 + Math.floor(next() * 0x40000)
            : Math.floor(next() * (what < 0.8 ? 64 : 2 ** 32));
});

for (const bits of [32, 64])
{
    test(`every region cut out alone runs as it does in its batch: ${bits}-bit`, async()=>{
        const folder = new URL(`../../bench/micro/images${bits === 64 ? '64' : ''}/`,
            import.meta.url);
        const next = random(bits);
        const counts = { cut: 0, ran: 0, halted: 0 };
        for (const name of readdirSync(folder).filter(file=>file.endsWith('.bin')).sort())
        {
            const image = readFileSync(new URL(name, folder));
            /** @type {Map<string, Uint8Array>} */
            const records = new Map();
            const cold = machine(image, bits, records, {});
            const entries = entriesOf(image, bits);
            await cold.translate(entries, REGIONS);
            await cold.runtime.flush();
            const had = entries.filter(cold.live);
            const whole = machine(image, bits, records, { moduleBytes: Infinity });
            const cuts = machine(image, bits, records, { moduleBytes: -Infinity });
            await whole.translate(had, REGIONS);
            await cuts.translate(had, 1);
            const { cutBatches } = /** @type {any} */ (cuts.runtime.diagnostics());
            assert.equal(/** @type {any} */ (whole.runtime.diagnostics()).cutBatches.cuts, 0);
            counts.cut += cutBatches.regions;
            for (const entry of had)
            {
                for (let state = 0; state < STATES; state++)
                {
                    const registers = registersOf(next, bits);
                    const budget = 1 + Math.floor(next() * 3000);
                    whole.reset();
                    cuts.reset();
                    if (!whole.live(entry) || !cuts.live(entry))
                    {
                        // The run before wrote into its code.
                        await whole.translate([entry], 1);
                        await cuts.translate([entry], 1);
                        if (!whole.live(entry) || !cuts.live(entry))
                        {
                            continue;
                        }
                    }
                    const where = `${name} at 0x${entry.toString(16)}, state ${state}`;
                    const left = whole.run(entry, registers, budget);
                    assert.equal(cuts.run(entry, registers, budget), left, where);
                    assert.equal(Buffer.compare(whole.state, cuts.state), 0, `${where}: state`);
                    assert.equal(Buffer.compare(whole.ram, cuts.ram), 0, `${where}: memory`);
                    counts.ran++;
                    counts.halted += left === 'halt' ? 1 : 0;
                }
            }
            [cold, whole, cuts].forEach(one=>one.runtime.releaseModules?.());
        }
        console.log(counts);
        assert.ok(counts.cut > 220 && counts.ran > 2000 && counts.halted > 10,
            JSON.stringify(counts));
    });
}
