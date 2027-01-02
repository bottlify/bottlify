/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { classGraph } from '../../../../scripts/guest-code/class-graph.mjs';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { createTypeFunctions } from './type-errors.js';

const BASE = 0x10000;
const INFO = 0x7000;

/** A class hierarchy at BASE and one runtime's casts over it, what it throws kept.
 * @param {4 | 8} pointerSize */
function runtime(pointerSize){
    const graph = classGraph(BASE, { bits: pointerSize === 8 ? 64 : 32 });
    const bytes = new Uint8Array(0x2000);
    const guest = guestOver(bytes, pointerSize, [], 0, BASE);
    /** @type {string[]} */
    const thrown = [];
    let made = '';
    const crt = { malloc: { handler: ()=>BASE + 0x1800 },
        ...Object.fromEntries(['bad_typeid', 'bad_cast', '__non_rtti_object'].map(name=>[
            `??0${name}@@QAE@PBD@Z`, { handler: (/** @type {number[]} */ [, message])=>{
                made = `${name}: ${guest.optionalText(message, false, 64)}`;
            } }])),
        _CxxThrowException: { handler: (/** @type {number[]} */ [, info])=>{
            assert.equal(info, INFO);
            thrown.push(made);
            return 0;
        } } };
    const table = createTypeFunctions(()=>crt, { guest, namespace: '@std',
        imageBaseOf: ()=>BASE, isMapped: at=>at >= BASE && at < BASE + bytes.length,
        addressOf: name=>(Object.hasOwn(table, name) ? INFO : 0) });
    /** The graph as it stands put in the guest. */
    const place = ()=>bytes.set(graph.image.subarray(0, 0x1800));
    return { graph, guest, table, thrown, place };
}

testAtWidths('typeid and the casts throw what is no object, each under its own class',
    pointerSize=>{
        const { graph, guest, table, thrown, place } = runtime(pointerSize);
        const { types } = graph;
        const object = graph.subobject(8);
        place();
        assert.equal(table.__RTtypeid.handler([object]), types.derived);
        assert.equal(table.__RTCastToVoid.handler([object]), graph.complete);
        assert.equal(table.__RTCastToVoid.handler([0]), 0);
        assert.deepEqual(thrown, []);

        table.__RTtypeid.handler([0]);
        const bare = BASE + 0x1900;
        table.__RTtypeid.handler([bare]);
        guest.setPtr(bare, 0x500);
        table.__RTCastToVoid.handler([bare]);
        table.__RTDynamicCast.handler([object, 0, 0, types.stranger, 1]);
        assert.deepEqual(thrown, ['bad_typeid: Attempted a typeid of NULL pointer!',
            '__non_rtti_object: Access violation - no RTTI data!',
            '__non_rtti_object: Access violation - no RTTI data!', 'bad_cast: Bad dynamic_cast!']);
        assert.equal(table.__RTDynamicCast.handler([object, 0, 0, types.stranger, 0]), 0,
            'a pointer is null instead');
    });

testAtWidths('a locator of signature 0 names its types by the width\'s own way', pointerSize=>{
    const { graph, table, place } = runtime(pointerSize);
    const object = graph.subobject(8, false);
    place();
    const { types, complete } = graph;
    assert.equal(table.__RTtypeid.handler([object]), types.derived);
    assert.equal(table.__RTCastToVoid.handler([object]), complete);
    /** @param {number} to */
    const cast = to=>table.__RTDynamicCast.handler([object, 0, 0, to, 0]);
    assert.deepEqual([cast(types.base), cast(types.second), cast(types.virtual),
        cast(types.stranger)], [complete, complete + 8, complete + 40, 0]);
});
