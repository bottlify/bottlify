/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The gate of a batch's module made by the Rust (`emit-rust-module.js`): under every layout, host
 * and option set its bytes are those `prepareModule` and `ModuleBuilder` make, whether a region's
 * functions were emitted just now or taken from a stored module; in a room that has to grow too.
 */

import { before, test } from 'node:test';
import assert from 'node:assert/strict';
import { batchesOf } from '../../../tools/lib/two-emitters.mjs';
import { beginRustModule } from './emit-rust-module.js';
import { loadRustEmitter } from './emit-rust-file.js';
import { rustEmitter } from './emit-rust-told.js';
import { PLACE_BYTES } from './emit-rust.js';
import { addFirstCall, noFirstCalls } from './runtime/first-calls.js';
import { emitBatch } from './runtime/emit-built.js';
import { ModuleFunctions } from './runtime/module-functions.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

const MODULE = await loadRustEmitter();

const PAGE = 65536;
const ROOM = 16 << 20;
const AT = 1024;
const pages = Math.ceil((AT + PLACE_BYTES + ROOM) / PAGE) + 1;
const memory = new WebAssembly.Memory({ initial: pages, maximum: pages, shared: true });
/** Past the emitter's own place. */
const MODULE_AT = Math.ceil((AT + PLACE_BYTES) / PAGE) * PAGE;

before(placeTestWorkspace);

/** @typedef {{ jobs: any[], layout: any, features: any, options: any }} Batch */

/**
 * The batch's module by the Rust: null where its options are the JavaScript's.
 * @param {ReturnType<typeof rustEmitter>} emitting @param {Batch} batch @param {number} room
 *     the bytes it is given at first
 * @param {(index: number, m: import('./emit-rust-module.js').RustModule) => number} [take]
 *     puts a job's functions in and answers its own's index, or -1
 * @param {boolean} [moves]  whether a longer room is another, the old one no more its own
 */
function moduleOf(emitting, { jobs, layout, features, options }, room, take = ()=>-1,
    moves = false)
{
    let times = 0;
    /** @type {import('./emit-rust-module.js').ModuleRoom} */
    const place = { at: MODULE_AT, bytes: room, grow(by){
        room += by;
        if (moves)
        {
            place.at = MODULE_AT + (++times % 2) * (ROOM / 2);
            emitting.rust.bytes.fill(0xa5, place.at, place.at + room);
        }
        return room;
    } };
    const m = beginRustModule(emitting, place,
        layout, features, options, jobs.length);
    if (typeof m === 'string')
    {
        return null;
    }
    const firstCalls = noFirstCalls();
    jobs.forEach((job, index)=>{
        if (job === null)
        {
            return;
        }
        const count = m.nextFunction;
        let own = take(index, m);
        let copies = own >= 0 && m.nextFunction - count === 2 ? own + 1 : -1;
        if (own < 0)
        {
            const made = emitting.emitter.ask(m.context, job.region, { ...job,
                copies: job.copies === true });
            if (made === null)
            {
                return;
            }
            own = made.functionIndex;
            copies = made.copiesIndex;
        }
        m.region(index, job.region.entry, own, copies);
        addFirstCall(firstCalls, m.ownBytes);
        if (copies >= 0)
        {
            addFirstCall(firstCalls, m.copiesBytes);
        }
    });
    return { module: Buffer.from(m.end()), firstCalls };
}

/** The first byte two modules differ at, and where. @param {Uint8Array} one @param {Buffer} other */
const apart = (one, other)=>{
    const at = one.findIndex((byte, k)=>byte !== other[k]);
    return `${one.length} and ${other.length} bytes, apart at ${at}: ${
        Buffer.from(one.subarray(at - 8, at + 24)).toString('hex')} and ${
        other.subarray(at - 8, at + 24).toString('hex')}`;
};

/** @param {number} room @param {number} every */
function gate(room, every, moves = false){
    const emitting = rustEmitter(memory, AT, MODULE);
    let made = 0, left = 0;
    for (const { name, jobs, ...under } of [...batchesOf(32)].filter((_, k)=>k % every === 0))
    {
        const batch = { ...under, jobs: jobs() };
        const wanted = emitBatch(batch.jobs, batch.layout, batch.features, batch.options);
        const got = moduleOf(emitting, batch, room, undefined, moves);
        if (got === null)
        {
            left++;
            continue;
        }
        made++;
        assert.ok(got.module.equals(wanted.module), `${name}: ${apart(wanted.module, got.module)}`);
        assert.deepEqual(got.firstCalls, wanted.firstCalls, name);
    }
    return { made, left };
}

test('every batch\'s module is the JavaScript\'s, byte for byte', t=>{
    const { made, left } = gate(ROOM, 1);
    t.diagnostic(`${made} modules, ${left} left to the JavaScript`);
    assert.ok(made > 8 * left, `${made} made, ${left} left`);
});

test('in a room too small, grown as it is met where it lies and by moving', ()=>{
    assert.ok(gate(8192, 9).made > 50);
    assert.ok(gate(8192, 9, true).made > 50);
});

test('in a room that does not grow: what fits is a module, the rest is left for want of room', ()=>{
    const emitting = rustEmitter(memory, AT, MODULE);
    let whole = 0, part = 0, next = 0;
    for (const { jobs, ...under } of [...batchesOf(32)].filter((_, k)=>k % 9 === 0))
    {
        // From too little for any region to enough for all.
        const bytes = 20480 << next++ % 6;
        const rows = { left: 0, taken: 0 };
        const m = beginRustModule(emitting, { at: MODULE_AT, bytes }, under.layout, under.features,
            under.options, 64);
        if (typeof m === 'string')
        {
            continue;
        }
        const stored = new ModuleFunctions();
        const batch = jobs();
        stored.open(emitBatch(batch, under.layout, under.features, under.options).module);
        batch.forEach((job, index)=>{
            if (job === null)
            {
                return;
            }
            const had = m.nextFunction;
            try
            {
                let own = index % 2 === 0 && m.context.hash ? stored.put(m, index) : -1;
                let copies = own >= 0 && m.nextFunction - had === 2 ? own + 1 : -1;
                if (own < 0)
                {
                    assert.equal(m.nextFunction, had, 'a function put in halfway');
                    const made = emitting.emitter.ask(m.context, job.region, { ...job,
                        copies: job.copies === true });
                    if (made === null)
                    {
                        return;
                    }
                    own = made.functionIndex;
                    copies = made.copiesIndex;
                }
                m.region(index, job.region.entry, own, copies);
                rows.taken++;
            }
            catch (e){
                assert.match(String(e), /too short$/);
                assert.equal(m.nextFunction, had);
                rows.left++;
            }
        });
        const module = m.end();
        assert.ok(module.byteOffset >= MODULE_AT + 128
            && module.byteOffset + module.length <= MODULE_AT + bytes, 'outside its room');
        assert.ok(WebAssembly.validate(new Uint8Array(module)), `${rows.taken} of ${batch.length}`);
        whole += Number(rows.left === 0);
        part += Number(rows.left > 0 && rows.taken > 0);
    }
    assert.ok(whole > 20 && part > 10, `${whole} whole, ${part} in part`);
});

test('of long mode, every function from a stored module: all around them is the same', t=>{
    const emitting = rustEmitter(memory, AT, MODULE);
    let made = 0, left = 0;
    for (const { name, jobs, ...under } of batchesOf(64))
    {
        const batch = { ...under, jobs: jobs() };
        const wanted = emitBatch(batch.jobs, batch.layout, batch.features, batch.options);
        const stored = new ModuleFunctions();
        stored.open(wanted.module);
        const got = moduleOf(emitting, batch, ROOM, (index, m)=>
            (m.context.hash ? stored.put(/** @type {any} */ (m), index) : -1));
        // One with no entry hash is never stored, and the Rust emits no region of long mode yet.
        if (got === null || !batch.options.hash || !batch.features.tailCalls)
        {
            left++;
            continue;
        }
        made++;
        assert.ok(got.module.equals(wanted.module), `${name}: ${apart(wanted.module, got.module)}`);
    }
    t.diagnostic(`${made} modules, ${left} left to the JavaScript`);
    assert.ok(made > 100, `${made} made, ${left} left`);
});

test('functions taken from a stored module among those emitted: the same', ()=>{
    const emitting = rustEmitter(memory, AT, MODULE);
    let taken = 0;
    for (const { name, jobs, ...under } of [...batchesOf(32)].filter((_, k)=>k % 5 === 0))
    {
        const batch = { ...under, jobs: jobs() };
        const wanted = emitBatch(batch.jobs, batch.layout, batch.features, batch.options);
        const stored = new ModuleFunctions();
        stored.open(wanted.module);
        const got = moduleOf(emitting, batch, ROOM, (index, m)=>{
            // One with no entry hash is never stored.
            const own = index % 2 === 0 && m.context.hash ? stored.put(/** @type {any} */ (m), index) : -1;
            taken += Number(own >= 0);
            return own;
        });
        assert.ok(got === null || got.module.equals(wanted.module),
            `${name}: ${apart(wanted.module, got?.module ?? Buffer.alloc(0))}`);
    }
    assert.ok(taken > 500, `${taken} taken`);
});
