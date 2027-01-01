/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The device's and the queries' methods in the guest answer as their
 * JavaScript, input by input, on cork's test machine: blocks of every query
 * type and flag, none at all, the device's cooperative word either way, null
 * and short buffers, every issue and get flag. What the JavaScript answers
 * against the host's methods is `d3d9.test.js`'s gate.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { COMPILED } from './inguest.calls.js';
import * as sources from './inguest.js';
import { DATA, equivalence, random } from '../../../../scripts/guest-code/equivalence.mjs';
import { BUFFER, FLAG_SLOW_PATH, QUERY, SHADOW, TEXTURE } from './block.js';
import { D3DRTYPE } from '../d3d8/constants.js';

const { same } = equivalence(COMPILED, sources);
const HANDED = { host: ()=>0x8876086c };

const SELF = DATA;
const BLOCK = DATA + 0x10;
const OUT = DATA + 0x40;

test('the offsets the guest code reads are the blocks\'', async()=>{
    // Literals in the source, which the compiler takes, held to the blocks' names.
    const text = await readFile(new URL('./inguest.js', import.meta.url), 'utf8');
    /** @param {string} name */
    const literal = name=>Number(new RegExp(`^const ${name} = (\\d+);`, 'm').exec(text)?.[1]);
    assert.equal(literal('COOPERATIVE'), SHADOW.COOPERATIVE);
    assert.equal(literal('CREATION'), SHADOW.CREATION);
    assert.equal(literal('SOFTWARE'), SHADOW.SOFTWARE);
    assert.equal(literal('QUERY_TYPE'), QUERY.TYPE);
    assert.equal(literal('QUERY_STATE'), QUERY.STATE);
    assert.equal(literal('QUERY_COUNT'), QUERY.COUNT);
    assert.equal(literal('QUERY_BUDGET'), QUERY.BUDGET);
    assert.equal(literal('FLAG_SLOW_PATH'), FLAG_SLOW_PATH);
    assert.equal(literal('LEVEL_COUNT'), TEXTURE.LEVEL_COUNT);
    assert.equal(literal('BUFFER_DESC'), BUFFER.DESC);
    assert.equal(literal('VERTEX_BUFFER'), D3DRTYPE.VERTEXBUFFER);
});

test('TestCooperativeLevel in the guest answers as its JavaScript', ()=>{
    const next = random(3);
    for (let round = 0; round < 200; round++)
    {
        const bytes = new Uint8Array(SHADOW.SIZE + 0x20);
        const view = new DataView(bytes.buffer);
        view.setUint32(4, next() % 8 === 0 ? 0 : BLOCK, true);
        view.setUint32(0x10, next() % 5 === 0 ? 1 + next() % 4 : 0, true);
        view.setUint32(0x10 + SHADOW.COOPERATIVE, next() % 3 === 0 ? next() : 0, true);
        same('TestCooperativeLevel', { stack: [SELF], memory: [[DATA, bytes]] }, HANDED);
    }
});

test('GetSoftwareVertexProcessing in the guest answers as its JavaScript', ()=>{
    const next = random(11);
    for (let round = 0; round < 200; round++)
    {
        const bytes = new Uint8Array(SHADOW.SIZE + 0x20);
        const view = new DataView(bytes.buffer);
        view.setUint32(4, next() % 8 === 0 ? 0 : BLOCK, true);
        view.setUint32(0x10, next() % 5 === 0 ? 1 + next() % 4 : 0, true);
        view.setUint32(0x10 + SHADOW.CREATION + 4, next() % 5 === 0 ? 0 : 1, true);
        view.setUint32(0x10 + SHADOW.SOFTWARE, next() % 2, true);
        same('GetSoftwareVertexProcessing', { stack: [SELF], memory: [[DATA, bytes]] }, HANDED);
    }
});

test('GetCreationParameters in the guest answers and writes as its JavaScript', ()=>{
    const next = random(7);
    for (let round = 0; round < 200; round++)
    {
        const bytes = new Uint8Array(SHADOW.SIZE + 0x20);
        const view = new DataView(bytes.buffer);
        view.setUint32(4, next() % 8 === 0 ? 0 : BLOCK, true);
        for (let word = 0; word < 4; word++)
        {
            view.setUint32(0x10 + SHADOW.CREATION + word * 4, next() % 6 === 0 ? 0 : next(), true);
        }
        const out = next() % 6 === 0 ? 0 : DATA + SHADOW.SIZE;
        same('GetCreationParameters', { stack: [SELF, out], memory: [[DATA, bytes]] }, HANDED);
    }
});

test('GetDisplayMode in the guest answers and writes as its JavaScript', ()=>{
    const next = random(9);
    for (let round = 0; round < 200; round++)
    {
        const bytes = new Uint8Array(SHADOW.SIZE + 0x20);
        const view = new DataView(bytes.buffer);
        view.setUint32(4, next() % 8 === 0 ? 0 : BLOCK, true);
        for (let word = 0; word < 4; word++)
        {
            view.setUint32(0x10 + SHADOW.MODE + word * 4, next() % 4 === 0 ? 0 : next(), true);
        }
        const out = next() % 6 === 0 ? 0 : DATA + SHADOW.SIZE;
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]);
        same('GetDisplayMode', { stack: [SELF, next() % 6 === 0 ? 1 : 0, out], memory }, HANDED);
        same('GetDisplayMode8', { stack: [SELF, out], memory }, HANDED);
    }
});

test('a level count and a buffer\'s description in the guest are their JavaScript\'s', ()=>{
    const next = random(13);
    for (let round = 0; round < 300; round++)
    {
        const bytes = new Uint8Array(0x10 + BUFFER.SIZE + 0x20);
        const view = new DataView(bytes.buffer);
        for (let at = 0x10; at < bytes.length - 3; at += 4)
        {
            view.setUint32(at, next(), true);
        }
        view.setUint32(4, next() % 8 === 0 ? 0 : BLOCK, true);
        view.setUint32(0x10 + BUFFER.DESC + 4, [0, 6, 6, 7, 7][next() % 5], true);
        const out = next() % 6 === 0 ? 0 : DATA + 0x10 + BUFFER.SIZE;
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]);
        same('GetLevelCount', { stack: [SELF], memory }, HANDED);
        same('BufferGetDesc', { stack: [SELF, out], memory }, HANDED);
    }
});

test('a query\'s methods in the guest answer and write as their JavaScript', ()=>{
    const next = random(5);
    for (let round = 0; round < 600; round++)
    {
        const bytes = new Uint8Array(0x80);
        const view = new DataView(bytes.buffer);
        view.setUint32(4, next() % 8 === 0 ? 0 : BLOCK, true);
        view.setUint32(0x10 + QUERY.TYPE, [8, 8, 8, 9, 9, 2, 0][next() % 7], true);
        // An occlusion count the host's, asked for, back, or a state there is not.
        view.setUint32(0x10 + QUERY.STATE, [0, 1, 2, 2, 3][next() % 5], true);
        view.setUint32(0x10 + QUERY.COUNT, next(), true);
        view.setUint32(0x10 + QUERY.BUDGET, [0, 1, 2, 128][next() % 4], true);
        view.setUint32(0x40, next(), true);
        const data = next() % 6 === 0 ? 0 : OUT;
        const size = [0, 1, 3, 4, 4, 8, 0xffffffff][next() % 7];
        const flags = [0, 0, 1, 2, 3, next()][next() % 6];
        const memory = /** @type {[number, Uint8Array][]} */ ([[DATA, bytes]]);
        same('QueryGetType', { stack: [SELF], memory }, HANDED);
        same('QueryGetDataSize', { stack: [SELF], memory }, HANDED);
        same('QueryIssue', { stack: [SELF, flags], memory }, HANDED);
        same('QueryGetData', { stack: [SELF, data, size, flags], memory }, HANDED);
    }
});
