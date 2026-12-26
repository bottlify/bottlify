/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A program whose thread emits nothing itself (`index-rust.js`) in a run that refuses its
 * translators room now and then - their workspaces, the emitter's own, a range more in a batch's
 * middle: the same sums, nothing lost, and code translated in the end.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createMemory } from '@bottlify/cellar';
import * as engine from '../../../../../cork/src/index-rust.js';
import { RUST_BYTES } from '../../../../../cork/src/runtime/emitters.js';
import { random } from '../../../../../cork/src/testing/sequences.js';
import { testAccount } from '../testing.fixture.js';
import { createCorkHost } from './cork-host.js';

const IMAGES = new URL('../../../../../cork/bench/micro/images/', import.meta.url);
const IMAGE_BASE = 0x401000, ENTRY_VECTOR = 0x7000, STACK = 0x800000;
const CALLS = 6;
/** How long code is waited for: one refused is asked for again ever more seldom, 13 s for a dozen
 * times, however many looks a machine takes in that. */
const WAIT_MS = 50_000;

/** @param {string | Uint8Array} name  a program of the benchmark's, or code that ends in `hlt`
 * @param {(what: string, bytes: number, waits: boolean) => boolean} refuses  a place
 * @param {() => boolean} [full]  whether the run has no page free */
async function sumsOf(name, refuses, full = ()=>false){
    const image = typeof name !== 'string' ? name
        : new Uint8Array(readFileSync(new URL(`${name}-x87.bin`, IMAGES)));
    const memory = await createMemory({ memory: { hot: 128 << 20 } });
    let begun = false;
    let refused = 0;
    // A batch takes its room of those free before it asks for a place.
    const pages = Object.create(memory.pages, { free: {
        value: ()=>(begun && full() ? 0 : memory.pages.free()) } });
    const run = /** @type {typeof memory} */ (Object.create(memory, { pages: { value: pages },
        place: { value: (/** @type {number} */ bytes, /** @type {any} */ options)=>{
            if (begun && refuses(options?.name, bytes, options?.wait !== false))
            {
                refused++;
                if (options?.wait === false)
                {
                    return -1;
                }
                throw Object.assign(new RangeError(`no room for ${bytes} bytes`),
                    { name: 'RoomRefused' });
            }
            return memory.place(bytes, options);
        } } }));
    /** @type {string[]} */
    const said = [];
    const host = createCorkHost({ memoryBudget: testAccount(), engine, space: 2 ** 31, run,
        memorySize: 64 << 20, trapPort: 0xb077, entryVector: ENTRY_VECTOR, initialStack: STACK,
        onLoss: (/** @type {string} */ loss)=>void said.push(loss),
        cork: { bundleId: 'bench', timings: true, hotThreshold: 2, hotDecay: 0, sliceMs: Infinity,
            hashSlots: 1 << 16, worker: true, emitRust: 'alone' } });
    begun = true;
    host.back(0, 0x10000);
    host.back(IMAGE_BASE & ~0xffff, (IMAGE_BASE + image.length + 0x2ffff) & ~0xffff);
    host.back(STACK - 0x10000, STACK);
    host.writePhysical(IMAGE_BASE, image);
    host.writePhysical(ENTRY_VECTOR, Uint8Array.of(0, 0x10, 0x40, 0));
    const sums = [];
    let firstAt = 0;
    const none = ()=>{
        const some = host.cork().diagnostics().regions > 0;
        firstAt ||= some ? performance.now() : 0;
        return !some;
    };
    const until = performance.now() + WAIT_MS;
    for (let call = 0; call < CALLS || none() && performance.now() < until; call++)
    {
        call < CALLS || await new Promise(resolve=>setTimeout(resolve, 2));
        host.runSlice(100_000);
        while (!host.halted())
        {
            host.formPending();
            firstAt > 0 || none();
            await new Promise(resolve=>setImmediate(resolve));
            host.runSlice(100_000);
        }
        call < CALLS && sums.push((host.readReg32('eax') >>> 0).toString(16));
    }
    const did = host.cork().diagnostics();
    await host.cork().flush();
    host.cork().dispose?.();
    memory.close();
    return { sums, said, did, refused, firstAt };
}

for (const name of ['crc', 'load', 'vcall', 'game'])
{
    for (const seed of [1, 2, 3])
    {
        test(`${name}, its translators refused room now and then (seed ${seed})`,
            { timeout: 120_000 }, async t=>{
                const next = random(seed);
                const whole = await sumsOf(name, ()=>false);
                const short = await sumsOf(name, ()=>next() < 0.5);
                t.diagnostic(`${short.refused} refused, ${short.did.noTables} waited; regions `
                    + `${whole.did.regions}, ${short.did.regions}`);
                assert.deepEqual(short.sums, whole.sums);
                assert.deepEqual(short.said, []);
                assert.ok(short.refused > 0, 'room was refused');
                assert.ok(short.did.regions > 0, 'and code was translated');
                assert.equal(short.did.refused?.batch ?? 0, 0, 'no module refused');
            });
    }
}

for (const name of ['game', 'vcall'])
{
    test(`${name}, no page free for its batches for a while: translated once there is one`,
        { timeout: 120_000 }, async t=>{
            const whole = await sumsOf(name, ()=>false);
            // The translator has its own places; its batches then find none, more often than any
            // region is asked for again at once.
            let placed = false, asked = 0;
            const full = ()=>placed && asked < 40;
            const short = await sumsOf(name, (what, bytes)=>{
                const refused = what === 'emit' && full();
                placed ||= what === 'emit' && bytes === RUST_BYTES;
                asked += Number(refused);
                return refused;
            }, full);
            t.diagnostic(`${short.refused} refused, ${short.did.noTables} waited; regions `
                + `${whole.did.regions}, ${short.did.regions}`);
            assert.deepEqual(short.sums, whole.sums);
            assert.deepEqual(short.said, []);
            assert.ok(short.refused >= 40, 'room was refused');
            assert.ok(short.did.regions > 0, 'and code was translated');
        });
}

test('no page is ever free: a batch has the run make room for it, and code is translated',
    { timeout: 120_000 }, async t=>{
        // A program that holds more than its bottle leaves none, and what waited for one never ran.
        const whole = await sumsOf('game', ()=>false);
        const short = await sumsOf('game', (what, bytes, waits)=>!waits, ()=>true);
        t.diagnostic(`${short.refused} refused; regions ${whole.did.regions}, `
            + short.did.regions);
        assert.deepEqual(short.sums, whole.sums);
        assert.deepEqual(short.said, []);
        assert.ok(short.did.regions > 0, 'code was translated');
    });

test('a run full for a while: the batch that waits is made tens of milliseconds after room is'
    + ' given, however long that was, and the thread that runs the program stands for none',
{ timeout: 120_000 }, async t=>{
    for (const fullMs of [50, 850])
    {
        let placed = false, since = 0, given = 0, stood = 0;
        const { said, did, firstAt } = await sumsOf('game', (what, bytes, waits)=>{
            if (what !== 'emit')
            {
                return false;
            }
            const now = performance.now();
            const refused = placed && (since === 0 || now - since < fullMs);
            placed ||= bytes === RUST_BYTES;
            if (refused)
            {
                since ||= now;
                stood += Number(waits);
            }
            else if (since > 0)
            {
                given ||= since + fullMs;
            }
            return refused;
        }, ()=>placed && (since === 0 || performance.now() - since < fullMs));
        t.diagnostic(`full ${fullMs} ms: translated ${(firstAt - given).toFixed(0)} ms after`);
        assert.deepEqual(said, []);
        assert.ok(did.regions > 0);
        assert.equal(stood, 0, 'places waited for');
        // A look each 10 ms, then the batch itself: the machine's own share is the rest.
        assert.ok(firstAt - given < 250, `${firstAt - given} ms after room was given`);
    }
});

/** A loop near as long as a region is, whose tables pass the emitter's own room, over and over. */
function largeLoop(){
    const code = [0xb8, 0, 0, 0, 0, 0xb9, 30, 0, 0, 0];
    const from = code.length;
    for (let k = 0; k < 1100; k++)
    {
        // add eax, k; xor eax, ecx; rol eax, 3
        code.push(5, k & 255, k >> 8, 1, 0, 0x31, 0xc8, 0xc1, 0xc0, 3);
    }
    code.push(0x49, 0x0f, 0x85);
    const back = from - code.length - 4;
    code.push(back & 255, back >> 8 & 255, back >> 16 & 255, back >> 24 & 255, 0xf4, 0xe9);
    const again = -code.length - 4;
    code.push(again & 255, again >> 8 & 255, again >> 16 & 255, again >> 24 & 255);
    return Uint8Array.from(code);
}

test('a region larger than the emitter\'s own room, none lent for a while: translated later',
    { timeout: 120_000 }, async t=>{
        const code = largeLoop();
        const whole = await sumsOf(code, ()=>false);
        // Asked for again after 0.1 s, then twice as late each time: six are six seconds.
        let placed = false, asked = 0;
        const short = await sumsOf(code, (what, bytes)=>{
            const refused = placed && asked < 6 && what === 'emit' && bytes >= RUST_BYTES;
            placed ||= what === 'emit' && bytes === RUST_BYTES;
            asked += Number(refused);
            return refused;
        });
        t.diagnostic(`${short.refused} refused, ${short.did.noTables} waited; regions `
            + `${whole.did.regions}, ${short.did.regions}`);
        assert.deepEqual(short.sums, whole.sums);
        assert.deepEqual(short.said, []);
        assert.ok(whole.did.emitters.grown > 0, 'no region passed the emitter\'s own room');
        assert.ok(short.refused >= 6, 'room was refused');
        assert.ok(short.did.regions > 0, 'and code was translated');
    });
