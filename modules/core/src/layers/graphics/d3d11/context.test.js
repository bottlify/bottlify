/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { testHold } from '../../cache/testing.fixture.js';
import { NoRoom } from '../../cache/scratch.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { GuestSpan } from '../internal/guest-span.js';
import { attachCom } from '../d3d10/com.js';
import { deviceRooms } from '../device-rooms.fixture.js';
import { D3D11CreateDevice } from '../d3d10/device.js';
import { E_OUTOFMEMORY, E_UNEXPECTED, S_OK } from '../d3d10/constants.js';

function fixture(){
    /** @type {Set<import('../../cache/scratch.js').Held>} */
    const live = new Set();
    let refuse = false;
    /** @param {string} name @param {number} length */
    const holds = (name, length)=>{
        if (name !== 'd3d11/lists')
        {
            return testHold(name, length);
        }
        if (refuse)
        {
            throw new NoRoom(name, length);
        }
        const held = testHold(name, length);
        live.add(held);
        return { ...held, release(){
            assert.ok(live.delete(held), 'released once');
            held.release();
        } };
    };
    /** @type {import('../d3d10/device.js').DeviceRequest11} */
    const out = { wantDevice: true, wantContext: true };
    assert.equal(D3D11CreateDevice(null, 1, null, 0, null, out, { ...deviceRooms(), holds }), S_OK);
    const { device, context } = out;
    /** @type {{ context?: any }} */
    const made = {};
    assert.equal(device.CreateDeferredContext(0, made), S_OK);
    const resource = attachCom({}, { interfaces: [] });
    return {
        device, context, deferred: made.context, resource, live,
        reject: (/** @type {boolean} */ value)=>{ refuse = value; },
        done(){
            assert.equal(resource.refCount, 1);
            assert.equal(resource.bound, 0);
            assert.equal(live.size, 0);
            assert.equal(context.release(), 0);
            assert.equal(device.release(), 0);
        },
    };
}

test('a nested list owns split, wire and numeric arguments through both plays', ()=>{
    const f = fixture();
    const { device, context, deferred, resource, live } = f;
    const memory = new Uint8Array(0x2000);
    const windows = /** @type {number[]} */ ([]);
    const guest = portOver(memory, {
        window: (address, length)=>{
            windows.push(length);
            return memory.subarray(address, address + length);
        },
    });
    const source = new GuestSpan(guest, 0xffd, 128);
    guest.view = ()=>assert.fail('staged guest data');
    guest.contiguous = ()=>null;
    const read = guest.snapshot;
    guest.snapshot = (address, length, into)=>{
        assert.ok(into);
        const [held] = live;
        assert.equal(into.buffer, held.bytes.buffer);
        return read(address, length, into);
    };
    memory.fill(23);
    const mapped = Uint8Array.of(7, 8, 9);
    const colour = Float32Array.of(1, 0.5, 0.25, 0);
    deferred.UpdateSubresource(resource, 0, null, source, source.length, source.length);
    assert.deepEqual(windows, [3, 125]);
    deferred.WriteMapped(resource, mapped);
    deferred.ClearRenderTargetView(resource, colour);
    assert.equal(live.size, 1, 'one cache grain shared across the arguments');
    memory.fill(0);
    structuredClone(mapped.buffer, { transfer: [mapped.buffer] });
    colour.fill(0);
    /** @type {{ list?: any }} */
    const out = {};
    assert.equal(deferred.FinishCommandList(true, out), S_OK);
    const inner = out.list;
    deferred.ExecuteCommandList(inner, false);
    assert.equal(inner.release(), 1);
    assert.equal(deferred.FinishCommandList(false, out), S_OK);
    assert.equal(deferred.release(), 0);
    const [held] = live;
    let played = 0;
    device.UpdateSubresource = (/** @type {any[]} */ ...args)=>{
        const bytes = args[3];
        assert.equal(bytes.buffer, held.bytes.buffer);
        assert.equal(bytes.length, 128);
        assert.ok(bytes.every((/** @type {number} */ b)=>b === 23));
        played++;
    };
    device.WriteMapped = (/** @type {any[]} */ ...args)=>{
        assert.equal(args[1].buffer, held.bytes.buffer);
        assert.deepEqual([...args[1]], [7, 8, 9]);
        played++;
    };
    device.ClearRenderTargetView = (/** @type {any[]} */ ...args)=>{
        assert.ok(args[1] instanceof Float32Array);
        assert.equal(args[1].buffer, held.bytes.buffer);
        assert.deepEqual([...args[1]], [1, 0.5, 0.25, 0]);
        played++;
    };
    context.ExecuteCommandList(out.list, true);
    context.ExecuteCommandList(out.list, false);
    assert.equal(played, 6);
    assert.equal(live.size, 1);
    assert.equal(out.list.release(), 0);
    f.done();
});

test('refused list storage drops every partial record and the next list can succeed', ()=>{
    const f = fixture();
    const { deferred, resource, live } = f;
    deferred.WriteMapped(resource, Uint8Array.of(1));
    assert.equal(resource.refCount, 2);
    f.reject(true);
    deferred.WriteMapped(resource, new Uint8Array(1024));
    deferred.WriteMapped(resource, Uint8Array.of(2));
    assert.equal(live.size, 0);
    assert.equal(resource.refCount, 1);
    /** @type {{ list?: any }} */
    const out = {};
    assert.equal(deferred.FinishCommandList(false, out), E_OUTOFMEMORY);
    assert.equal(out.list, null);
    f.reject(false);
    deferred.WriteMapped(resource, Uint8Array.of(3));
    /** @type {{ list?: any }} */
    const next = {};
    assert.equal(deferred.FinishCommandList(false, next), S_OK);
    assert.equal(next.list.calls.length, 1);
    assert.equal(next.list.calls[0][1][1][0], 3);
    next.list.release();
    deferred.release();
    f.done();
});

test('an interrupted copy, missing output and final context release return their own holds', ()=>{
    const f = fixture();
    const { deferred, resource, live } = f;
    const guest = portOver(new Uint8Array(0x1000));
    guest.snapshot = ()=>{ throw new Error('interrupted copy'); };
    deferred.WriteMapped(resource, Uint8Array.of(4));
    assert.throws(()=>deferred.WriteMapped(resource, new GuestSpan(guest, 1, 1024)),
        /interrupted copy/);
    assert.equal(live.size, 1);
    assert.equal(resource.refCount, 2);
    assert.equal(deferred.FinishCommandList(false, null), E_UNEXPECTED);
    assert.equal(live.size, 0);
    assert.equal(resource.refCount, 1);
    deferred.WriteMapped(resource, new Uint8Array(0));
    assert.equal(live.size, 0);
    deferred.WriteMapped(resource, Uint8Array.of(7));
    deferred.IASetInputLayout(resource);
    assert.equal(resource.bound, 1);
    deferred.release();
    f.done();
});

test('a failed handoff returns command storage, device and argument references', ()=>{
    const f = fixture();
    const { deferred, resource } = f;
    deferred.WriteMapped(resource, Uint8Array.of(1, 2));
    assert.throws(()=>deferred.FinishCommandList(false, {
        set list(/** @type {any} */ value){
            assert.ok(value);
            throw new Error('transfer interrupted');
        },
    }), /transfer interrupted/);
    assert.equal(f.live.size, 0);
    deferred.release();
    f.done();
});
