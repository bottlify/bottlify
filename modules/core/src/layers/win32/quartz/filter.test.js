/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { IID_IPIN } from './interfaces.js';
import { createFilterBase, FORMAT_NONE, GUID_NULL, MEDIATYPE_STREAM } from './filter.js';

const NEW_SEGMENT = 17;

testAtWidths('a segment is told in NewSegment\'s arguments, on either thread', async width=>{
    const guest = guestOver(new Uint8Array(0x1000), width);
    const [peer, vtable, routine] = [0x100, 0x200, 0x900];
    guest.setPtr(peer, vtable);
    guest.setPtr(vtable + NEW_SEGMENT * width, routine);
    /** @type {any[][]} */
    const calls = [];
    const base = createFilterBase(/** @type {any} */ ({
        guest,
        currentThread: ()=>null,
        callGuest: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
            calls.push([entry, ...args]);
            return 0;
        },
        notices: {
            /**
             * @param {number} entry @param {any[]} args
             * @param {(answer: number) => void} done
             */
            deliver: (entry, args, done)=>{
                calls.push([entry, ...args]);
                done(0);
            },
        },
    }));
    const pin = /** @type {any} */ ({ peer, filter: {} });
    for (const direct of [false, true])
    {
        assert.equal(await base.deliverNewSegment(pin, 2 ** 32 + 5, -1, 1.5, direct), 0);
    }
    // Two REFERENCE_TIMEs and a double: two words each on an i386 stack.
    const told = width === 8
        ? [routine, peer, 0x1_0000_0005n, 0xffff_ffff_ffff_ffffn, 0x3ff8_0000_0000_0000n]
        : [routine, peer, 5, 1, 0xffffffff, 0xffffffff, 0, 0x3ff80000];
    assert.deepEqual(calls, [told, told]);
});

testAtWidths('a sample whose SetActualDataLength fails is delivered all the same', async width=>{
    // Wine's quartz avidec.c (sample_SetActualDataLength): the sink's own sample answers
    // E_FAIL there, and its Receive is called with the frame in it.
    const guest = guestOver(new Uint8Array(0x4000), width);
    const [peer, allocator, media] = [0x100, 0x200, 0x300];
    for (const object of [peer, allocator, media])
    {
        guest.setPtr(object, object + 0x10);
        for (let slot = 0; slot < 19; slot++)
        {
            guest.setPtr(object + 0x10 + slot * width, 0x10000 + object * 0x100 + slot);
        }
    }
    /** @type {string[]} */
    const calls = [];
    const base = createFilterBase(/** @type {any} */ ({ guest, currentThread: ()=>null,
        allocate: ()=>0x3000, free: ()=>{},
        callGuest: async(/** @type {number} */ entry, /** @type {any[]} */ args)=>{
            const name = `${((entry - 0x10000) >> 8).toString(16)}.${entry & 0xff}`;
            calls.push(name);
            if (name === '200.7')
            {
                guest.setPtr(args[1], media);
            }
            if (name === '300.3')
            {
                guest.setPtr(args[1], 0x2000);
            }
            return name === '300.4' ? 8 : name === '300.12' ? 0x80004005 : 0;
        } }));
    const pin = /** @type {any} */ ({ peer, memInput: peer, allocator, filter: {} });
    assert.equal(await base.deliver(pin, { data: Uint8Array.of(1, 2, 3, 4) }, true), 0);
    assert.equal(calls.filter(name=>name === '100.6').length, 1, 'Receive');
    assert.equal(guest.u32(0x2000), 0x04030201);
});

testAtWidths('a failed allocator commit rolls back the outputs before the filter starts',
    async width=>{
        const guest = guestOver(new Uint8Array(0x1000), width);
        const first = 0x100;
        const second = 0x200;
        for (const self of [first, second])
        {
            guest.setPtr(self, self + 16);
            guest.setPtr(self + 16 + width * 5, 5);
            guest.setPtr(self + 16 + width * 6, 6);
        }
        let refuse = true;
        /** @type {number[][]} */
        const calls = [];
        const base = createFilterBase(/** @type {any} */ ({ guest, currentThread: ()=>null,
            callGuest: async(/** @type {number} */ slot, /** @type {number[]} */ [self])=>{
                calls.push([self, slot]);
                return refuse && self === second && slot === 5 ? 0x80040212 : 0;
            } }));
        const filter = /** @type {any} */ ({
            state: base.STATE_STOPPED,
            pins: [first, second].map(allocator=>({ allocator, spec: { direction: 'output' } })),
        });
        assert.equal(await base.changeState(filter, base.STATE_PAUSED) >>> 0, 0x80040212);
        assert.equal(filter.state, base.STATE_STOPPED);
        assert.deepEqual(calls, [[first, 5], [second, 5], [first, 6]]);
        refuse = false;
        calls.length = 0;
        assert.equal(await base.changeState(filter, base.STATE_RUNNING), 0);
        assert.equal(await base.changeState(filter, base.STATE_PAUSED), 0);
        assert.equal(await base.changeState(filter, base.STATE_STOPPED), 0);
        assert.deepEqual(calls, [[first, 5], [second, 5], [first, 6], [second, 6]]);
    });

testAtWidths('ReceiveConnection sees the proposed peer and type until it refuses', async width=>{
    const guest = guestOver(new Uint8Array(0x4000), width);
    const [peer, table, given, back, info] = [0x100, 0x200, 0x300, 0x400, 0x500];
    guest.setPtr(peer, table);
    for (const slot of [1, 2, 4])
    {
        guest.setPtr(table + slot * width, slot);
    }
    let references = 0;
    let accept = false;
    /** @param {string} name @param {number[]} args @returns {Promise<number>} */
    const invoke = async(name, ...args)=>{
        const object = /** @type {any} */ (pin.object);
        const methods = object.interfaceFor(IID_IPIN).methods;
        return await methods.find((/** @type {any} */ entry)=>entry.name === name)
            .invoke(object, args) >>> 0;
    };
    /** @type {import('./filter.js').FilterHost} */
    const host = {
        guest, currentThread: ()=>null, publish: ()=>1, createInstance: ()=>0,
        allocate: ()=>0x800, free: ()=>{},
        callGuest: async(slot, args)=>{
            if (slot === 4)
            {
                assert.equal(await invoke('ConnectedTo', back), 0);
                assert.equal(args[2], given);
                assert.equal(guest.ptr(back), peer);
                await base.release(peer);
                assert.equal(await invoke('ConnectionMediaType', info), 0);
                assert.equal(guest.guid(info), MEDIATYPE_STREAM);
                return accept ? 1 : 0x8004022a;
            }
            references += slot === 1 ? 1 : -1;
            return references;
        },
    };
    const base = createFilterBase(host);
    const pin = base.makePin(/** @type {any} */ ({ state: 0 }), {
        direction: 'output', name: 'Output', accepts: ()=>true,
    });
    base.writeMediaType(given, base.mediaType({ major: MEDIATYPE_STREAM,
        sub: '{E436EB88-524F-11CE-9F53-0020AF0BA770}', formatType: FORMAT_NONE }));
    assert.equal(await invoke('Connect', peer, given), 0x8004022a);
    assert.equal(await invoke('ConnectedTo', back), 0x80040209);
    assert.equal(await invoke('ConnectionMediaType', info), 0x80040209);
    assert.equal(references, 0);
    accept = true;
    assert.equal(await invoke('Connect', peer, given), 0);
    assert.equal(references, 1);
    assert.equal(await invoke('Disconnect'), 0);
    assert.equal(references, 0);
});

testAtWidths('Stop decommits on its caller after the streaming thread finishes', async width=>{
    const guest = guestOver(new Uint8Array(0x1000), width);
    const allocator = 0x100;
    guest.setPtr(allocator, 0x200);
    guest.setPtr(0x200 + width * 6, 6);
    const caller = {};
    let current = caller;
    let calls = 0;
    const base = createFilterBase({
        guest, currentThread: ()=>current, publish: ()=>0, createInstance: ()=>0,
        allocate: ()=>0, free: ()=>{},
        callGuest: async(slot, args, thread)=>{
            assert.equal(slot, 6);
            assert.equal(thread, caller);
            calls++;
            return 0;
        },
    });
    const create = base.defineFilter({
        clsid: '{1B544C20-FD0B-11CE-8C63-00AA0044B51E}',
        pins: ()=>[{ direction: 'output', name: 'Video' }],
        changed: async()=>{
            current = {};
            return 0;
        },
    });
    const filter = /** @type {import('./filter.js').Filter} */ (create().state);
    filter.state = base.STATE_RUNNING;
    filter.pins[0].allocator = allocator;
    assert.equal(await base.changeState(filter, base.STATE_STOPPED), 0);
    assert.equal(calls, 1);
});

testAtWidths('a null subtype with a major type and format is a specific request', async width=>{
    const guest = guestOver(new Uint8Array(0x1000), width);
    const base = createFilterBase({
        guest, currentThread: ()=>null, publish: ()=>0, createInstance: ()=>0,
        allocate: ()=>0x800, free: ()=>{},
        callGuest: async()=>assert.fail('an unsupported complete type never reaches the peer'),
    });
    const pin = base.makePin(/** @type {any} */ ({ state: 0 }), {
        direction: 'output', name: 'Video', accepts: ()=>false,
    });
    const object = /** @type {any} */ (pin.object);
    const connect = object.interfaceFor(IID_IPIN).methods
        .find((/** @type {any} */ entry)=>entry.name === 'Connect');
    const given = 0x300;
    base.writeMediaType(given, base.mediaType({ major: MEDIATYPE_STREAM,
        sub: GUID_NULL, formatType: FORMAT_NONE }));
    assert.equal(await connect.invoke(object, [0x100, given]) >>> 0, 0x8004022a);
});

testAtWidths('only local allocation failure stops a search through pin types', async width=>{
    const guest = guestOver(new Uint8Array(0x2000), width);
    const peer = 0x100;
    const table = 0x200;
    guest.setPtr(peer, table);
    for (const slot of [1, 2, 4, 12])
    {
        guest.setPtr(table + slot * width, slot);
    }
    let refs = 0;
    let attempts = 0;
    let remaining = 1;
    const live = new Set();
    const base = createFilterBase({
        guest, currentThread: ()=>null, publish: ()=>1, createInstance: ()=>0,
        allocate: ()=>{
            if (!remaining)
            {
                return 0;
            }
            remaining--;
            live.add(0x800);
            return 0x800;
        },
        free: at=>assert.ok(live.delete(at)),
        callGuest: async slot=>{
            if (slot === 12)
            {
                return 0x80004001;
            }
            if (slot === 4)
            {
                return ++attempts === 1 ? 0x8007000e : 0;
            }
            refs += slot === 1 ? 1 : -1;
            return refs;
        },
    });
    const types = [128, 64].map(sampleSize=>base.mediaType({ major: MEDIATYPE_STREAM,
        sub: GUID_NULL, sampleSize, formatType: FORMAT_NONE }));
    const pin = base.makePin(/** @type {any} */ ({ state: 0 }), {
        direction: 'output', name: 'Stream', accepts: ()=>true, types: ()=>types,
    });
    const object = /** @type {any} */ (pin.object);
    const invoke = async(/** @type {string} */ name)=>await object.interfaceFor(IID_IPIN)
        .methods.find((/** @type {any} */ method)=>method.name === name)
        .invoke(object, [peer, 0]) >>> 0;
    assert.equal(await invoke('Connect'), 0x8007000e);
    assert.deepEqual([attempts, refs, live.size], [0, 0, 0]);
    remaining = 3;
    assert.equal(await invoke('Connect'), 0, 'the peer can accept a smaller buffer');
    assert.equal(pin.type?.sampleSize, 64);
    assert.deepEqual([attempts, refs, live.size], [2, 1, 0]);
    assert.equal(await invoke('Disconnect'), 0);
    assert.equal(refs, 0);
    remaining = 0;
    assert.equal(await invoke('Connect'), 0x8007000e, 'no room for enumeration');
});
