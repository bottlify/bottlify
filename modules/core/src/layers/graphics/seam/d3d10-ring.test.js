/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan } from '../internal/guest-span.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BUFFER10, createDeviceRing, mayBind } from './d3d10-ring.js';
import * as routines from './d3d10-inguest.js';
import { portOver } from '../../memory/pointers.fixture.js';
import { COMMAND, SHADOW } from './block.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';

test('the ring\'s records reach the device where they lie in guest memory, copied by nothing', ()=>{
    const ram = new Uint8Array(1 << 20);
    const words = new DataView(ram.buffer);
    let next = 0x10000;
    /** @type {GuestSpan[]} */
    const handed = [];
    let copies = 0;
    const ring = createDeviceRing({
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        memory: {
            guest: portOver(ram, { readBytes: (address, length)=>{
                copies++;
                return ram.slice(address, address + length);
            } }),
        },
        device: {
            commands: (/** @type {GuestSpan} */ records)=>{
                handed.push(records);
                return 1;
            },
        },
        objectAt: ()=>null,
        refuse: detail=>assert.fail(detail),
    });
    assert.ok(ring);
    const block = ring.address();
    const at = words.getUint32(block + SHADOW.COMMANDS, true);
    // One record, as a routine writes it: ClearDepthStencilView of no view.
    words.setUint32(at + COMMAND.SLOT, D3D10_COMMANDS.commandSlot('ClearDepthStencilView'), true);
    words.setUint32(at + COMMAND.BYTES, 24, true);
    words.setUint32(block + SHADOW.COMMAND_HEAD, 24, true);
    ring.sync();
    assert.equal(handed.length, 1);
    assert.ok(handed[0] instanceof GuestSpan);
    assert.equal(handed[0].address, at);
    assert.equal(handed[0].length, 24);
    assert.equal(copies, 0, 'nothing read through a copy');
});

test('a take walks its run once before the device: the unmaps it notes and the objects', ()=>{
    const ram = new Uint8Array(1 << 20);
    const words = new DataView(ram.buffer);
    let next = 0x10000;
    const [first, second] = [0x80000, 0x81000];
    const buffer = { base: first, length: 64, AddStorages: ()=>second };
    /** @type {any[][]} */
    const handed = [];
    const ring = createDeviceRing({
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        memory: { guest: portOver(ram), sharedMemory: ()=>ram, placedRun: at=>at },
        device: {
            commands: (/** @type {Uint8Array} */ records, /** @type {any[]} */ objects)=>{
                handed.push(objects);
                return 1;
            },
        },
        objectAt: pointer=>(pointer === 0x1234 ? buffer : null),
        refuse: detail=>assert.fail(detail),
    });
    assert.ok(ring);
    const held = ring.attachBuffer(buffer, true);
    ring.hostMap(buffer, 4);
    assert.equal(words.getUint32(held + BUFFER10.COUNT, true), 1, 'not for want of one');
    words.setUint32(held + BUFFER10.WANTED, 1, true);
    ring.hostMap(buffer, 4);
    assert.equal(words.getUint32(held + BUFFER10.COUNT, true), 2);
    assert.equal(words.getUint32(held + BUFFER10.CHUNKS + 4, true), second);
    // The guest took the second storage, and its unmap is in the ring.
    words.setUint32(held + BUFFER10.MOVES, 1, true);
    const block = ring.address();
    const at = words.getUint32(block + SHADOW.COMMANDS, true);
    words.setUint32(at + COMMAND.SLOT, D3D10_COMMANDS.commandSlot('Buffer.Unmap'), true);
    words.setUint32(at + COMMAND.BYTES, 20, true);
    words.setUint32(at + 8, 0x1234, true);
    words.setUint32(at + 12, second, true);
    words.setUint32(at + 16, 4, true);
    words.setUint32(block + SHADOW.COMMAND_HEAD, 20, true);
    const View = globalThis.Uint32Array;
    let walks = 0;
    globalThis.Uint32Array = /** @type {any} */ (class extends View {
        /** @param {any} from @param {number} [offset] @param {number} [length] */
        constructor(from, offset, length){
            super(from, offset, length);
            walks += from === ram.buffer ? 1 : 0;
        }
    });
    try
    {
        ring.sync();
    }
    finally
    {
        globalThis.Uint32Array = View;
    }
    assert.equal(walks, 1);
    assert.deepEqual(handed, [[buffer]]);
    assert.equal(words.getUint32(held + BUFFER10.PLAYED, true), 1, 'the first storage let go');
});

test('the block of a buffer let go of is the next one\'s, after what the ring holds of it', ()=>{
    const ram = new Uint8Array(1 << 20);
    const words = new DataView(ram.buffer);
    let next = 0x10000;
    const gone = { base: 0x80000, length: 64 };
    /** @type {any[][]} */
    const handed = [];
    const ring = createDeviceRing({
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        memory: { guest: portOver(ram), sharedMemory: ()=>ram, placedRun: at=>at },
        device: {
            commands: (/** @type {Uint8Array} */ records, /** @type {any[]} */ objects)=>{
                handed.push([...objects]);
                return 1;
            },
        },
        objectAt: pointer=>(pointer === 0x1234 ? gone : null),
        refuse: detail=>assert.fail(detail),
    });
    assert.ok(ring);
    const held = ring.attachBuffer(gone, true);
    const block = ring.address();
    const at = words.getUint32(block + SHADOW.COMMANDS, true);
    words.setUint32(at + COMMAND.SLOT, D3D10_COMMANDS.commandSlot('Buffer.Unmap'), true);
    words.setUint32(at + COMMAND.BYTES, 20, true);
    words.setUint32(at + 8, 0x1234, true);
    words.setUint32(at + 12, gone.base, true);
    words.setUint32(at + 16, 4, true);
    words.setUint32(block + SHADOW.COMMAND_HEAD, 20, true);
    ring.released(gone);
    assert.equal(handed.length, 1, 'the unmap in the ring is made first');
    assert.ok(handed[0].includes(gone));
    ram.fill(0xff, held, held + BUFFER10.SIZE);
    const after = { base: 0x81000, length: 32 };
    assert.equal(ring.attachBuffer(after, true), held);
    assert.deepEqual([BUFFER10.FLAGS, BUFFER10.CURRENT, BUFFER10.LENGTH, BUFFER10.MAPPED,
        BUFFER10.COUNT, BUFFER10.MOVES].map(word=>words.getUint32(held + word, true)),
    [0, after.base, 32, 0, 1, 0], 'and nothing of the last one is in it');
    ring.released(gone);
    assert.notEqual(ring.attachBuffer({ base: 0x82000, length: 32 }, true), held, 'given once');
});

/** A ring over a RAM of its own, whose objects count what was given back of them. */
function boundRing(){
    const ram = new Uint8Array(1 << 20);
    const words = new DataView(ram.buffer);
    let next = 0x10000;
    /** @type {number[]} */
    const released = [];
    const ring = createDeviceRing({
        allocate: bytes=>{
            const at = next;
            next += bytes;
            return at;
        },
        memory: { guest: portOver(ram) },
        device: { commands: ()=>0 },
        objectAt: pointer=>({ release: ()=>void released.push(pointer) }),
        refuse: detail=>assert.fail(detail),
    });
    assert.ok(ring);
    const SELF = 0x8000;
    words.setUint32(SELF + 4, ring.address(), true);
    /** The value an exchange finds in the place of what is there, by its address. @type {Map<number, number>} */
    const meanwhile = new Map();
    const guest = /** @type {any} */ ({
        pointerBytes: 4,
        u32: (/** @type {number} */ at)=>words.getUint32(at, true),
        /** @param {number} at @param {number} value */
        setU32(at, value){
            words.setUint32(at, value, true);
        },
        /** @param {number} at @param {number} was @param {number} value */
        compareExchange(at, was, value){
            const now = meanwhile.get(at) ?? words.getUint32(at, true);
            words.setUint32(at, now === was ? value : now, true);
            return now;
        },
        host: ()=>0x0badf00d,
    });
    /** An object with so many references, at a pointer. @param {number} at @param {number} count */
    const object = (at, count)=>{
        words.setUint32(at + 8, at + 0x20, true);
        words.setUint32(at + 0x20, count, true);
        return at;
    };
    return { ring, words, guest, meanwhile, object, released, SELF };
}

test('a getter that meets an object whose last reference goes meanwhile is the host\'s, and what it'
    + ' took of those before is given back', ()=>{
    const { ring, words, guest, meanwhile, object, released, SELF } = boundRing();
    const [one, two] = [object(0x8100, 3), object(0x8200, 1)];
    words.setUint32(0x9000, one, true);
    words.setUint32(0x9004, two, true);
    assert.equal(routines.VSSetConstantBuffers(guest, SELF, 0, 2, 0x9000), 0);
    meanwhile.set(0x8220, 0);
    assert.equal(routines.VSGetConstantBuffers(guest, SELF, 0, 2, 0x9100), 0x0badf00d);
    assert.equal(words.getUint32(0x8120, true), 4, 'taken');
    ring.sync();
    assert.deepEqual(released, [one]);
    ring.sync();
    assert.deepEqual(released, [one], 'once');
});

test('what was bound is out of date after a call of the host\'s that may bind, and where its object'
    + ' went; the getter the host made then says it again', ()=>{
    const { ring, words, guest, object, SELF } = boundRing();
    const layout = object(0x8100, 1);
    const asked = ()=>routines.IAGetInputLayout(guest, SELF, 0x9100);
    assert.equal(asked(), 0x0badf00d, 'nothing is known of a device just made');
    assert.equal(routines.IASetInputLayout(guest, SELF, layout), 0);
    assert.equal(asked(), 0);
    assert.equal(words.getUint32(0x9100, true), layout);
    for (const ends of [()=>ring.bound(), ()=>ring.forget([layout]), ()=>ring.slow(false)])
    {
        ends();
        assert.equal(asked(), 0x0badf00d);
        // The host's answer, as it wrote it.
        ring.note('IAGetInputLayout', [0x9100]);
        assert.equal(asked(), 0x0badf00d, 'a record is in the ring: another may be bound since');
        ring.sync();
        ring.note('IAGetInputLayout', [0x9100]);
        assert.equal(asked(), 0);
        assert.equal(routines.IASetInputLayout(guest, SELF, layout), 0);
    }
    assert.deepEqual(['ClearState', 'ExecuteCommandList', 'OMSetRenderTargets', 'Apply',
        'SwapDeviceContextState'].filter(name=>!mayBind(name)), []);
    assert.deepEqual(['Draw', 'Map', 'PSGetShader', 'Present', 'ClearRenderTargetView',
        'CopyResource'].filter(mayBind), []);
});
