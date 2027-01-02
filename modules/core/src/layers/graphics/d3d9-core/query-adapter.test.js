/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { queryAdapter } from './query-adapter.mjs';

/** A device whose sets count `each` samples a slot, and give them when told. */
function counting(){
    /** @type {(() => void)[]} */
    const waiting = [];
    let fails = false;
    const device = { sets: 0,
        createQuerySet: ()=>({ n: ++device.sets, destroy(){} }),
        createBuffer: (/** @type {any} */ { size })=>{
            const bytes = new ArrayBuffer(size);
            return { bytes, destroy(){}, unmap(){},
                getMappedRange: (/** @type {number} */ at, /** @type {number} */ length)=>
                    bytes.slice(at, at + length),
                mapAsync: ()=>new Promise((resolve, reject)=>{
                    waiting.push(()=>(fails ? reject(new Error('lost')) : resolve(undefined)));
                }) };
        } };
    /** The commands' end: a slot has as many samples as it was told. */
    const pass = { slot: -1, beginOcclusionQuery(/** @type {number} */ slot){
        assert.equal(this.slot, -1);
        this.slot = slot;
    }, endOcclusionQuery(){
        this.slot = -1;
    }, end(){} };
    const samples = new Map();
    const encoder = {
        resolveQuerySet(){},
        /** @param {any} _from @param {number} _at @param {any} to */
        copyBufferToBuffer(_from, _at, to){
            const words = new BigUint64Array(to.bytes);
            samples.forEach((n, slot)=>{
                words[slot] = BigInt(n);
            });
            samples.clear();
        } };
    return { device, pass, encoder, lose(){
        fails = true;
    }, draw(/** @type {number} */ n){
        pass.slot < 0 || samples.set(pass.slot, (samples.get(pass.slot) ?? 0) + n);
    }, async give(){
        waiting.splice(0).forEach(one=>one());
        await new Promise(go=>setImmediate(go));
    } };
}

test('a query adds up what is drawn while it is open, over passes, submits and other queries',
    async()=>{
        const gpu = counting();
        /** @type {[number, number, number][]} */
        const stored = [];
        let told = 0;
        const queries = queryAdapter(gpu.device, {
            storeCount: (/** @type {number} */ a, /** @type {number} */ b,
                /** @type {number} */ c)=>void stored.push([a, b, c]),
            occlusionCounted: ()=>told++ });
        const { createOcclusionQuery, beginOcclusion, occlusionResult } = queries.api;
        const [one, two] = [createOcclusionQuery(), createOcclusionQuery()];
        assert.equal(occlusionResult(one).state, 'none');
        for (let round = 0; round < 5; round++)
        {
            beginOcclusion(one);
            assert.equal(occlusionResult(one).state, 'building');
            queries.start();
            queries.begin(gpu.pass);
            gpu.draw(3);
            queries.change(gpu.pass, two, true);
            gpu.draw(10);
            Object.assign(one, { block: 7, measurement: round });
            queries.change(gpu.pass, one, false);
            gpu.draw(100);
            queries.finish(gpu.pass);
            assert.ok(queries.waits(one));
            queries.resolve(gpu.encoder);
            queries.submitted();
            assert.equal(occlusionResult(one).state, 'pending');
            // The second goes on in the next submit.
            queries.start();
            queries.begin(gpu.pass);
            gpu.draw(1000);
            queries.change(gpu.pass, two, false);
            queries.finish(gpu.pass);
            queries.resolve(gpu.encoder);
            queries.submitted();
            const waited = round === 2 ? occlusionResult(two).settled : null;
            await gpu.give();
            assert.equal(occlusionResult(one).state, 'done');
            assert.equal(occlusionResult(one).value, 13);
            assert.equal(occlusionResult(two).value, 1110);
            waited && assert.equal(await waited, 1110);
        }
        assert.deepEqual(stored, [0, 1, 2, 3, 4].map(round=>[7, round, 13]));
        assert.equal(told, 10);
        assert.ok(gpu.device.sets <= 2, 'the sets go round');
    });

test('a query over nothing drawn is none, once its caller is done, and a count kept is its own',
    async()=>{
        const gpu = counting();
        const queries = queryAdapter(gpu.device, {});
        const { createOcclusionQuery, beginOcclusion, endOcclusion, occlusionResult } = queries.api;
        const query = createOcclusionQuery();
        beginOcclusion(query);
        endOcclusion(query);
        assert.equal(occlusionResult(query).state, 'pending');
        await null;
        assert.deepEqual([occlusionResult(query).state, occlusionResult(query).value], ['done', 0]);
        // Begun again before the count of the one before is known: each has its own.
        /** @type {Promise<number>[]} */
        const waited = [];
        for (const drawn of [5, 6, 7])
        {
            beginOcclusion(query);
            queries.start();
            queries.begin(gpu.pass);
            gpu.draw(drawn);
            queries.finish(gpu.pass);
            endOcclusion(query);
            queries.resolve(gpu.encoder);
            queries.submitted();
            waited.push(occlusionResult(query).settled);
        }
        await gpu.give();
        assert.deepEqual(await Promise.all(waited), [5, 6, 7]);
        beginOcclusion(query);
        queries.start();
        queries.begin(gpu.pass);
        queries.finish(gpu.pass);
        endOcclusion(query);
        queries.submitted();
        gpu.lose();
        const lost = occlusionResult(query).settled;
        await Promise.all([gpu.give(), assert.rejects(lost, /lost/)]);
    });
