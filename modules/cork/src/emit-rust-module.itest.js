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
import { rustEmitter } from './emit-rust-told.js';
import { PLACE_BYTES } from './emit-rust.js';
import { emitBatch } from './runtime/emit-built.js';
import { ModuleFunctions } from './runtime/module-functions.js';
import { placeTestWorkspace } from './testing/workspace.fixture.js';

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
 */
function moduleOf(emitting, { jobs, layout, features, options }, room, take = ()=>-1){
    const m = beginRustModule(emitting, { at: MODULE_AT, bytes: room, grow: by=>room += by },
        layout, features, options, jobs.length);
    if (typeof m === 'string')
    {
        return null;
    }
    /** @type {{ name: string, bytes: number }[]} */
    const bodies = [];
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
        const lengths = m.region(index, job.region.entry, own, copies);
        bodies.push({ name: `r${index}`, bytes: lengths.own });
        if (copies >= 0)
        {
            bodies.push({ name: `r${index}-copies`, bytes: lengths.copies });
        }
    });
    return { module: Buffer.from(m.end()), bodies };
}

/** The first byte two modules differ at, and where. @param {Uint8Array} one @param {Buffer} other */
const apart = (one, other)=>{
    const at = one.findIndex((byte, k)=>byte !== other[k]);
    return `${one.length} and ${other.length} bytes, apart at ${at}: ${
        Buffer.from(one.subarray(at - 8, at + 24)).toString('hex')} and ${
        other.subarray(at - 8, at + 24).toString('hex')}`;
};

/** @param {number} room @param {number} every */
function gate(room, every){
    const emitting = rustEmitter(memory, AT);
    let made = 0, left = 0;
    for (const { name, jobs, ...under } of [...batchesOf(32)].filter((_, k)=>k % every === 0))
    {
        const batch = { ...under, jobs: jobs() };
        const wanted = emitBatch(batch.jobs, batch.layout, batch.features, batch.options);
        const got = moduleOf(emitting, batch, room);
        if (got === null)
        {
            left++;
            continue;
        }
        made++;
        assert.ok(got.module.equals(wanted.module), `${name}: ${apart(wanted.module, got.module)}`);
        assert.deepEqual(got.bodies, wanted.bodies, name);
    }
    return { made, left };
}

test('every batch\'s module is the JavaScript\'s, byte for byte', t=>{
    const { made, left } = gate(ROOM, 1);
    t.diagnostic(`${made} modules, ${left} left to the JavaScript`);
    assert.ok(made > 8 * left, `${made} made, ${left} left`);
});

test('in a room too small, grown as it is met', ()=>{
    assert.ok(gate(8192, 9).made > 50);
});

test('of long mode, every function from a stored module: all around them is the same', t=>{
    const emitting = rustEmitter(memory, AT);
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
    const emitting = rustEmitter(memory, AT);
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
