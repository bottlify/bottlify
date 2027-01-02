/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10's ring routines in the guest answer and write as their
 * JavaScript, input by input, on cork's test machine: a device with no
 * block, no ring, the host's flag, its lock held, a ring nearly full; arrays
 * of every length up to past what a record holds, and null ones. What the
 * records make the device do against the host's own methods is the ring's
 * gate (`d3d10-ring.itest.js`).
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { COMPILED as compiled } from './d3d10-inguest.calls.js';

/** @type {Record<string, any>} */
const COMPILED = compiled;
import * as sources from './d3d10-inguest.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { FLAG_SLOW_PATH, HELD_GUEST, HELD_HOST, HELD_TRIES, SHADOW } from './block.js';
import { ID3D10BUFFER_SLOTS, ID3D10DEVICE_SLOTS, ID3D10QUERY_SLOTS } from './d3d10.js';
import { ID3D11DEVICECONTEXT_SLOTS } from './d3d11.js';
import { parametersOf, partsOf } from '../../../system/signature.js';
import { BOUND10 } from './d3d10-bound.js';
import { BUFFER10 } from './d3d10-ring.js';
import { D3D10_COMMANDS } from '../d3d10/commands.js';

const { same } = equivalence(COMPILED, sources, undefined, {});
const { sameAt64 } = equivalence(COMPILED, sources);
/**
 * Each width a process has, with how one input is judged there: the i386 in a
 * 32-bit process; the x86-64 in a 64-bit one, where an interface's block is
 * the word eight bytes past it and an array of interfaces steps by eight.
 *
 * @type {[4 | 8, (name: string, input: any, double: any) => any][]}
 */
const WIDTHS = [[4, same], [8, (name, input, double)=>sameAt64(name, input, double)]];

const SELF = DATA;
const BLOCK = DATA + 0x100;
const RING = BLOCK + 0x2e00;
const RING_BYTES = 0x400;
const ARRAYS = RING + RING_BYTES;
/** Objects a place may hold: a pointer's words, and the word its references are counted in. */
const OBJECTS = ARRAYS + 0x400;
const OBJECT_COUNT = 6;
/** What the host is left with: the call as it was made, and why it got there counted. */
const HANDED = { host: ()=>0x0badf00d, counters: [ARRAYS + 0x200 + BUFFER10.WANTED,
    BLOCK + SHADOW.LEFT_HELD, BLOCK + SHADOW.LEFT_HOST, BLOCK + SHADOW.HELD_WAITED] };

test('a routine takes each address of its method\'s signature whole, past 4 GiB too', ()=>{
    // An interface lies where the engine published it, below 4 GiB, and the instances are
    // the host's: neither is read through its high half.
    const below = /^(?:const )?ID3D1[01]\w+ \*\w+$|ClassInstance/;
    /** The routines no method's slot holds: what the others call. @type {string[]} */
    const shared = [];
    for (const [name, { params }] of Object.entries(COMPILED))
    {
        const [slots, method] = name.startsWith('Context')
            ? [ID3D11DEVICECONTEXT_SLOTS, name.slice(7)]
            : name.startsWith('Buffer') ? [ID3D10BUFFER_SLOTS, name.slice(6)]
                : name.startsWith('Query') ? [ID3D10QUERY_SLOTS, name.slice(5)]
                    : [ID3D10DEVICE_SLOTS, name];
        const sig = slots.find(([entry])=>entry === method)?.[2];
        if (sig === undefined)
        {
            shared.push(name);
            continue;
        }
        const wrong = parametersOf(partsOf(sig).params).filter(({ kind, written }, index)=>
            kind === 'ptr' && !below.test(written) && params[index + 1] !== 'ptr');
        assert.deepEqual(wrong, [], name);
        assert.equal(params[0], 'ptr', `${name}: the interface`);
    }
    assert.deepEqual(shared.sort(), [
        'asked', 'counted', 'hand', 'handCounted', 'handOut', 'handRun', 'handWords',
        'handable', 'keep', 'letGo', 'mapStorage', 'one', 'publish', 'refer', 'reserve',
        'slots', 'take', 'tally', 'told', 'touch', 'unmapStorage', 'updateBuffer',
    ]);
});

test('the offsets and slots the guest code reads are the block\'s and the device\'s', async()=>{
    const text = await readFile(new URL('./d3d10-inguest.js', import.meta.url), 'utf8');
    /** @param {string} name */
    const literal = name=>Number(new RegExp(`^const ${name} = (\\d+);`, 'm').exec(text)?.[1]);
    assert.equal(literal('COMMANDS'), SHADOW.COMMANDS);
    assert.equal(literal('COMMAND_BYTES'), SHADOW.COMMAND_BYTES);
    assert.equal(literal('COMMAND_HEAD'), SHADOW.COMMAND_HEAD);
    assert.equal(literal('HELD'), SHADOW.HELD);
    assert.equal(literal('LEFT_HELD'), SHADOW.LEFT_HELD);
    assert.equal(literal('LEFT_HOST'), SHADOW.LEFT_HOST);
    assert.equal(literal('HELD_WAITED'), SHADOW.HELD_WAITED);
    assert.equal(literal('HELD_GUEST'), HELD_GUEST);
    assert.equal(literal('HELD_HOST'), HELD_HOST);
    assert.equal(literal('HELD_TRIES'), HELD_TRIES);
    assert.equal(literal('FLAG_SLOW_PATH'), FLAG_SLOW_PATH);
    assert.ok(SHADOW.SIZE <= BOUND10.TURN && BLOCK + BOUND10.END <= RING);
    const { STAGES, END, COUNT, ...bound } = BOUND10;
    for (const [name, value] of Object.entries({ ...bound, ...STAGES }))
    {
        assert.equal(literal(name), value, name);
    }
    assert.equal(BOUND10.ENTRIES + COUNT * 8, BOUND10.STREAM_WORDS);
    assert.ok(END > BOUND10.OWED_LIST);
    // Each method's slot, by its name in capitals.
    let checked = 0;
    for (const [name] of ID3D10DEVICE_SLOTS)
    {
        const constant = name.replace(/([A-Z]+)([A-Z][a-z])/g, '$1_$2')
            .replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase();
        const value = literal(constant);
        if (!Number.isNaN(value))
        {
            checked++;
            assert.equal(value, 3 + ID3D10DEVICE_SLOTS.findIndex(([entry])=>entry === name),
                name);
        }
    }
    assert.equal(checked, 31, 'every routine has its slot');
    assert.equal(literal('BUFFER_UNMAP'), D3D10_COMMANDS.commandSlot('Buffer.Unmap'));
    assert.equal(literal('QUERY_BEGIN'), D3D10_COMMANDS.commandSlot('Query.Begin'));
    assert.equal(literal('QUERY_END'), D3D10_COMMANDS.commandSlot('Query.End'));
    for (const [name, offset] of Object.entries({ B_FLAGS: BUFFER10.FLAGS,
        B_DEVICE: BUFFER10.DEVICE, B_CURRENT: BUFFER10.CURRENT, B_LENGTH: BUFFER10.LENGTH,
        B_MAPPED: BUFFER10.MAPPED,
        B_COUNT: BUFFER10.COUNT, B_STRIDE: BUFFER10.STRIDE, B_AT: BUFFER10.AT,
        B_MOVES: BUFFER10.MOVES, B_PLAYED: BUFFER10.PLAYED, B_WANTED: BUFFER10.WANTED,
        B_CHUNKS: BUFFER10.CHUNKS }))
    {
        assert.equal(literal(name), offset, name);
    }
});

/** Each routine's arguments after `this`, drawn: counts, pointers and words. */
const SHAPES = /** @type {Record<string, (next: () => number) => number[]>} */ ({
    VSSetShader: next=>[next()],
    PSSetShader: next=>[next()],
    GSSetShader: next=>[next()],
    IASetInputLayout: next=>[next()],
    IASetPrimitiveTopology: next=>[next() % 12],
    RSSetState: next=>[next()],
    VSSetConstantBuffers: next=>[next() % 14, count(next), array(next)],
    PSSetConstantBuffers: next=>[next() % 14, count(next), array(next)],
    GSSetConstantBuffers: next=>[next() % 14, count(next), array(next)],
    VSSetShaderResources: next=>[next() % 128, count(next), array(next)],
    PSSetShaderResources: next=>[next() % 128, count(next), array(next)],
    GSSetShaderResources: next=>[next() % 128, count(next), array(next)],
    VSSetSamplers: next=>[next() % 16, count(next), array(next)],
    PSSetSamplers: next=>[next() % 16, count(next), array(next)],
    GSSetSamplers: next=>[next() % 16, count(next), array(next)],
    IASetVertexBuffers: next=>[next() % 16, count(next), array(next), array(next) + 0x80,
        array(next) + 0x100],
    IASetIndexBuffer: next=>[next(), [57, 42, 0][next() % 3], next() % 4096],
    OMSetRenderTargets: next=>[next() % 10, array(next), next()],
    OMSetBlendState: next=>[next(), array(next), next()],
    OMSetDepthStencilState: next=>[next(), next() % 256],
    RSSetViewports: next=>[count(next), array(next)],
    RSSetScissorRects: next=>[count(next), array(next)],
    Draw: next=>[next() % 4096, next() % 4096],
    DrawIndexed: next=>[next() % 4096, next() % 4096, next()],
    DrawInstanced: next=>[next() % 4096, next() % 64, next() % 4096, next() % 64],
    DrawIndexedInstanced: next=>[next() % 4096, next() % 64, next() % 4096, next(), next() % 64],
    ClearRenderTargetView: next=>[next(), next() % 8 === 0 ? 0 : ARRAYS],
    ClearDepthStencilView: next=>[next(), next() % 4, next(), next()],
    CopyResource: next=>[next(), next()],
    QueryBegin: ()=>[],
    QueryEnd: ()=>[],
    ContextBegin: next=>[query(next)],
    ContextEnd: next=>[query(next)],
    ...Object.fromEntries(['VS', 'PS', 'GS'].flatMap(stage=>
        /** @type {[string, (next: () => number) => number[]][]} */ ([
            [`${stage}GetShader`, next=>[array(next)]],
            [`Context${stage}GetShader`, next=>[array(next), 0, beside(next, 0x200)]],
            [`${stage}GetConstantBuffers`, next=>[next() % 16, count(next), array(next)]],
            [`${stage}GetShaderResources`, next=>[next() % 130, count(next), array(next)]],
            [`${stage}GetSamplers`, next=>[next() % 18, count(next), array(next)]],
        ]))),
    IAGetInputLayout: next=>[array(next)],
    RSGetState: next=>[array(next)],
    IAGetPrimitiveTopology: next=>[array(next)],
    IAGetVertexBuffers: next=>[next() % 18, count(next), array(next), beside(next, 0x200),
        beside(next, 0x280)],
    IAGetIndexBuffer: next=>[array(next), beside(next, 0x200), beside(next, 0x280)],
    OMGetRenderTargets: next=>[next() % 10, array(next), beside(next, 0x200)],
    OMGetBlendState: next=>[array(next), beside(next, 0x200), beside(next, 0x280)],
    OMGetDepthStencilState: next=>[array(next), beside(next, 0x200)],
    RSGetViewports: next=>[beside(next, 0x3c0), array(next)],
    ContextRSGetViewports: next=>[beside(next, 0x3c0), array(next)],
    RSGetScissorRects: next=>[beside(next, 0x3c0), array(next)],
    CopySubresourceRegion: next=>[next(), next() % 16, next(), next(), next(), next(),
        next() % 16, array(next)],
});

/** Who holds the device's lock: nobody most often, the host, now and then a routine for good.
 * @param {() => number} next */
function holder(next){
    return [HELD_HOST, HELD_GUEST][next() % 20] ?? 0;
}

/** @param {() => number} next */
function count(next){
    return [0, 1, 2, 3, 8, 16, 17, 40][next() % 8];
}

/** @param {() => number} next */
function array(next){
    return next() % 10 === 0 ? 0 : ARRAYS;
}

/** A query of this device's, one that names none (`SELF`'s own word, a object's), or none.
 * @param {() => number} next */
function query(next){
    return [0, SELF, SELF, OBJECTS][next() % 4];
}

/** An out-parameter apart from `array`'s, now and then none.
 * @param {() => number} next @param {number} at */
function beside(next, at){
    return next() % 4 === 0 ? 0 : ARRAYS + at;
}

/**
 * What the device has bound: objects with references and without, views and others, most of this
 * turn, some of one before.
 *
 * @param {() => number} next @param {DataView} view  from `DATA` on @param {number} pointer
 */
function fillBound(next, view, pointer){
    for (let index = 0; index < OBJECT_COUNT; index++)
    {
        const at = OBJECTS + index * 0x40;
        view.setUint32(at - DATA + pointer, index === 4 ? 0 : BOUND10.PLAIN_VIEW, true);
        view.setUint32(at - DATA + 2 * pointer, index === 3 ? 0 : at + 0x30, true);
        view.setUint32(at - DATA + 0x30, index === 5 ? 0 : 1 + index, true);
    }
    // One call in a few meets an object it may not hand out, and most none.
    const among = next() % 4 === 0 ? OBJECT_COUNT : 3;
    const stale = next() % 4 === 0 ? 20 : Infinity;
    const block = BLOCK - DATA;
    view.setUint32(block + BOUND10.TURN, 7, true);
    view.setUint32(block + BOUND10.OWED, next() % 12 === 0 ? 1 : 0, true);
    for (let entry = 0; entry < BOUND10.COUNT; entry++)
    {
        const at = block + BOUND10.ENTRIES + entry * 8;
        view.setUint32(at, next() % 3 === 0 ? 0 : OBJECTS + (next() % among) * 0x40, true);
        view.setUint32(at + 4, next() % stale === 1 ? 6 : 7, true);
    }
    for (let at = BOUND10.STREAM_WORDS; at < BOUND10.OWED_LIST; at += 4)
    {
        view.setUint32(block + at, next(), true);
    }
    view.setUint32(block + BOUND10.ENTRIES + BOUND10.VIEWPORTS * 8,
        [0x100, 0x200, 0][next() % 3] + next() % 17, true);
    view.setUint32(block + BOUND10.ENTRIES + BOUND10.SCISSORS * 8, next() % 17, true);
}

for (const [pointer, judged] of WIDTHS)
{
    test(`every ring routine in the guest answers and writes as its JavaScript (${
        pointer * 8} bits)`, ()=>{
        const next = random(10);
        for (const [name, argsOf] of Object.entries(SHAPES))
        {
            assert.ok(COMPILED[name]?.at(pointer === 8 ? 64 : 32),
                `${name} is compiled`);
            for (let round = 0; round < 150; round++)
            {
                const bytes = new Uint8Array(OBJECTS + OBJECT_COUNT * 0x40 - DATA);
                const view = new DataView(bytes.buffer);
                view.setUint32(SELF - DATA + pointer, next() % 12 === 0 ? 0 : BLOCK, true);
                const at = BLOCK - DATA;
                view.setUint32(at, next() % 10 === 0 ? FLAG_SLOW_PATH : 0, true);
                view.setUint32(at + SHADOW.COMMANDS, next() % 12 === 0 ? 0 : RING, true);
                view.setUint32(at + SHADOW.COMMAND_BYTES, RING_BYTES, true);
                view.setUint32(at + SHADOW.COMMAND_HEAD,
                    [0, 4, 64, RING_BYTES - 64, RING_BYTES - 12, RING_BYTES][next() % 6], true);
                view.setUint32(at + SHADOW.HELD, holder(next), true);
                for (let word = 0; word < 0x400 / 4; word++)
                {
                    view.setUint32(ARRAYS - DATA + word * 4, next(), true);
                }
                view.setUint32(ARRAYS + 0x3c0 - DATA, next() % 19, true);
                fillBound(next, view, pointer);
                judged(name, { stack: [SELF, ...argsOf(next)], memory: [[DATA, bytes]] }, HANDED);
            }
        }
    });
}

for (const [pointer, judged, seed] of WIDTHS.flatMap(([bytes, judge])=>
    /** @type {const} */ ([[bytes, judge, 12], [bytes, judge, 13]])))
{
    test(`a buffer's map, unmap and update in the guest answer and write as their JavaScript (${
        pointer * 8} bits, seed ${seed})`, ()=>{
        const next = random(seed);
        // A buffer's block past the arrays, its device's block the one above.
        const BUFFER = ARRAYS + 0x200;
        for (let round = 0; round < 1000; round++)
        {
            const bytes = new Uint8Array(BUFFER + BUFFER10.SIZE + 0x40 - DATA);
            const view = new DataView(bytes.buffer);
            view.setUint32(SELF - DATA + pointer, next() % 12 === 0 ? 0 : BUFFER, true);
            const device = BLOCK - DATA;
            view.setUint32(device, next() % 10 === 0 ? FLAG_SLOW_PATH : 0, true);
            view.setUint32(device + SHADOW.COMMANDS, next() % 12 === 0 ? 0 : RING, true);
            view.setUint32(device + SHADOW.COMMAND_BYTES, RING_BYTES, true);
            view.setUint32(device + SHADOW.COMMAND_HEAD, [0, 64, RING_BYTES - 12][next() % 3],
                true);
            view.setUint32(device + SHADOW.HELD, holder(next), true);
            const at = BUFFER - DATA;
            view.setUint32(at + BUFFER10.FLAGS, next() % 10 === 0 ? FLAG_SLOW_PATH : 0, true);
            view.setUint32(at + BUFFER10.DEVICE, next() % 12 === 0 ? 0 : BLOCK, true);
            // A buffer the guest does not map has a block with no storage.
            const stored = next() % 6 !== 0;
            view.setUint32(at + BUFFER10.CURRENT, stored ? 0x20000 + (next() % 4) * 0x1000 : 0,
                true);
            view.setUint32(at + BUFFER10.LENGTH, [0x800, 16, 64, 18, 0x2000][next() % 5], true);
            view.setUint32(at + BUFFER10.MAPPED, [0, 0, 0, 4, 5][next() % 5], true);
            const storages = stored ? [1, 2, 3, 4, 8, 11, 64, 0x10000][next() % 8] : 0;
            view.setUint32(at + BUFFER10.COUNT, storages, true);
            view.setUint32(at + BUFFER10.STRIDE, 0x200, true);
            // At either end of a chunk, or within one.
            view.setUint32(at + BUFFER10.AT, [0, storages - 1, 1, 2, 6, 7][next() % 6]
                % Math.max(storages, 1), true);
            // As many left and not played as there can be, or fewer; the counts go round.
            const moves = [0, 5, 0xffffffff, 0x80000000][next() % 4];
            view.setUint32(at + BUFFER10.MOVES, moves, true);
            view.setUint32(at + BUFFER10.PLAYED, moves - [0, 1, storages - 2, storages - 1][
                next() % 4], true);
            for (let chunk = 0; chunk < BUFFER10.MOST_CHUNKS; chunk++)
            {
                view.setUint32(at + BUFFER10.CHUNKS + chunk * 4, 0x20000 + chunk * 0x1000, true);
            }
            const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]);
            const type = [4, 4, 5, 5, 1, 2, 3, next()][next() % 8];
            const out = next() % 10 === 0 ? 0 : ARRAYS;
            judged('BufferMap', { stack: [SELF, type, next() % 3 === 0 ? 0x100000 : 0, out],
                memory },
            HANDED);
            judged('BufferUnmap', { stack: [SELF], memory }, HANDED);
            // Direct3D 11's context: an immediate one's word is its device's block,
            // a deferred one's zero, which leaves its maps to the host.
            const CONTEXT = ARRAYS + 0x100;
            view.setUint32(CONTEXT - DATA + pointer, next() % 3 === 0 ? 0 : BLOCK, true);
            judged('ContextMap', { stack: [CONTEXT, SELF, next() % 8 === 0 ? 1 : 0, type,
                next() % 3 === 0 ? 0x100000 : 0, out], memory }, HANDED);
            judged('ContextUnmap', { stack: [CONTEXT, SELF, next() % 8 === 0 ? 1 : 0], memory },
                HANDED);
            // An update of the buffer through a device whose word is the device's block, or
            // another's; the bytes are the arrays' words.
            const DEVICE = ARRAYS + 0x180;
            view.setUint32(DEVICE - DATA + pointer, next() % 8 === 0 ? BUFFER : BLOCK, true);
            judged('UpdateSubresource', { stack: [DEVICE, next() % 12 === 0 ? 0 : SELF,
                next() % 8 === 0 ? 1 : 0, next() % 8 === 0 ? ARRAYS : 0,
                next() % 10 === 0 ? 0 : ARRAYS, next() % 64, next() % 64], memory }, HANDED);
        }
    });
}

test('a deferred context\'s map and unmap are the host\'s (test_deferred_context_map)', ()=>{
    const memory = new Uint8Array(0x100);
    const words = new DataView(memory.buffer);
    let handed = 0;
    const guest = /** @type {any} */ ({
        u32: (/** @type {number} */ at)=>words.getUint32(at, true),
        setU32: (/** @type {number} */ at, /** @type {number} */ value)=>{
            words.setUint32(at, value, true);
        },
        compareExchange: ()=>0,
        host: ()=>{
            handed++;
            return 0;
        },
    });
    // The context at 0x10, its word past the pointer zero; a resource at 0x40.
    sources.ContextMap(guest, 0x10, 0x40, 0, 4, 0, 0x80);
    sources.ContextUnmap(guest, 0x10, 0x40, 0);
    assert.equal(handed, 2);
});
