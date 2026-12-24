/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { createComRegistry } from '../ole32/objects.js';
import { createTypeLibraryObjects } from '../oleaut32/objects.js';
import { CLSID_DSOUND_RENDER } from './renderers.js';
import { registerQuartzClasses } from './graph.js';
import {
    CLSID_FILTER_GRAPH, IID_IBASIC_AUDIO, IID_IBASIC_VIDEO, IID_IMEDIA_EVENT, IID_IMEDIA_EVENT_EX,
    IID_IVIDEO_WINDOW,
} from './interfaces.js';

/**
 * @param {4 | 8} width
 * @param {string} iid
 */
function automation(width, iid){
    const guest = guestOver(new Uint8Array(4096), width);
    /** @type {any[]} */
    const objects = [null];
    const blocks = new Set();
    const host = /** @type {any} */ ({
        guest, publish: (/** @type {any} */ object)=>objects.push(object) - 1,
        clearVariant: (/** @type {number} */ at)=>guest.set32(at, 0),
        call: async(/** @type {number} */ entry, /** @type {number[]} */ args)=>{
            assert.equal(entry, 55);
            assert.equal(args[0], 1024);
            guest.set32(args[1], 2300);
            return 0;
        },
        heap: {
            allocate: ()=>{
                blocks.add(512);
                return 512;
            },
            free: (/** @type {number} */ at)=>blocks.delete(at),
        },
    });
    const types = createTypeLibraryObjects(host);
    host.automation = ()=>types;
    const registry = createComRegistry();
    registerQuartzClasses(registry, { ...host, filters: host });
    const clsid = iid === IID_IBASIC_AUDIO ? CLSID_DSOUND_RENDER : CLSID_FILTER_GRAPH;
    const object = registry.create(clsid);
    assert.ok(object);
    const face = object.interfaceFor(iid);
    const call = (/** @type {string} */ name, /** @type {number[]} */ args)=>{
        const method = face?.methods.find(m=>m.name === name);
        assert.ok(method?.invoke, name);
        return method.invoke(object, args);
    };
    return { host, guest, call, objects, blocks, types, object };
}

for (const [iid, property] of [
    [IID_IBASIC_AUDIO, 'bALance'], [IID_IBASIC_VIDEO, 'videoWidth'],
    [IID_IVIDEO_WINDOW, 'WindowStyle'],
])
{
    testAtWidths('type information resolves and invokes ' + property, async width=>{
        const { host, guest, call, objects, blocks, types, object } = automation(width, iid);
        assert.equal(await call('GetTypeInfoCount', [32]), 0);
        assert.equal(guest.u32(32), 1);
        assert.equal(await call('GetTypeInfo', [1, 0, 40]) >>> 0, 0x8002000b);
        assert.equal(guest.ptr(40), 0);
        assert.equal(await call('GetTypeInfo', [0, 0, 40]), 0);
        const address = guest.ptr(40);
        if (iid === IID_IVIDEO_WINDOW)
        {
            const members = types.typeInfoAt(address)?.description.functions;
            assert.ok(members);
            assert.equal(members[0].parameters[0].type.vt, 8);
            assert.equal(members[1].parameters[0].type.element?.vt, 8);
            const owner = members.find(member=>member.name === 'Owner');
            assert.equal(owner?.parameters[0].type.vt, width === 8 ? 20 : 3);
            const border = members.filter(member=>member.name === 'BorderColor');
            assert.equal(border.length, 2);
            assert.equal(border[0].memberId, border[1].memberId);
        }
        if (iid === IID_IBASIC_VIDEO)
        {
            const members = types.typeInfoAt(address)?.description.functions;
            assert.ok(members);
            assert.equal(members[0].parameters[0].type.element?.vt, 5);
            assert.equal(members[5].memberId, members[6].memberId);
            assert.notEqual(members[4].memberId, members[5].memberId);
            const size = members.find(member=>member.name === 'GetVideoSize');
            assert.deepEqual(size?.parameters.map(param=>param.flags), [2, 2]);
            assert.equal(size?.invokeKind, 1);
            assert.equal(members.at(-1)?.parameters.length, 0);
        }
        const info = objects[address];
        const methods = info.interfaceFor('{00020401-0000-0000-C000-000000000046}').methods;
        assert.equal(methods[3].invoke(info, [48]), 0);
        assert.equal(guest.guid(guest.ptr(48)), iid);
        methods[19].invoke(info, [guest.ptr(48)]);
        assert.equal(blocks.size, 0);
        guest.writeWide(128, property);
        guest.setPtr(64, 128);
        assert.equal(await call('GetIDsOfNames', [80, 64, 1, 0, 104]), 0);
        const id = guest.u32(104);
        assert.equal(methods[10].invoke(info, [64, 1, 108]), 0);
        assert.equal(guest.u32(108), id);
        host.publish = ()=>1024;
        guest.setPtr(1024, 2048);
        guest.setPtr(2048 + width * 10, 55);
        assert.equal(await call('Invoke', [id, 80, 0, 2, 256, 320, 0, 0]), 0);
        assert.equal(guest.u16(320), 3);
        assert.equal(guest.i32(328), 2300);
        assert.equal(blocks.size, 0);
        assert.equal(info.release(), 0);
        assert.equal(types.typeInfoAt(address), null);
        assert.ok(objects.slice(1).every(entry=>entry.destroyed));
        object.release();
    });
}

testAtWidths('both graph event interfaces publish the same IMediaEvent type', async width=>{
    const { guest, call, objects, object, types } = automation(width, IID_IMEDIA_EVENT_EX);
    const events = object.interfaceFor(IID_IMEDIA_EVENT);
    assert.equal(events?.sharedWith, IID_IMEDIA_EVENT_EX);
    assert.equal(await call('GetTypeInfoCount', [32]), 0);
    assert.equal(guest.u32(32), 1);
    assert.equal(await call('GetTypeInfo', [0, 0, 40]), 0);
    const address = guest.ptr(40);
    const type = types.typeInfoAt(address)?.description;
    assert.ok(type);
    assert.equal(type.guid, IID_IMEDIA_EVENT);
    assert.equal(type.kind, 4);
    const event = type.functions.find(entry=>entry.name === 'GetEvent');
    assert.ok(event);
    const wide = width === 8 ? 20 : 3;
    assert.deepEqual(event.parameters.map(p=>p.type.element?.vt ?? p.type.vt),
        [3, wide, wide, 3]);
    guest.writeWide(128, 'GetEvent');
    guest.setPtr(64, 128);
    assert.equal(await call('GetIDsOfNames', [80, 64, 1, 0, 104]), 0);
    assert.equal(guest.u32(104), event.memberId);
    assert.equal(objects[address].release(), 0);
    assert.equal(types.typeInfoAt(address), null);
    assert.equal(object.release(), 0);
});
