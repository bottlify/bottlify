/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An engine that dies on a wasm tail call into another instance (iOS 27, WebKit bug 325447) is
 * given modules with none: a tail call through the table may land anywhere, so with
 * `crossTailCalls` false no module has one, whatever else it is made with.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BATCHES, batchOf } from '../testing/image-batches.js';
import { decodeFunctions } from '../testing/wasm-liveness.js';

const RETURN_CALL_INDIRECT = 0x13;

/** @param {Uint8Array} wasm */
const throughTable = wasm=>decodeFunctions(wasm)
    .reduce((sum, { ops })=>sum + ops.filter(({ op })=>op === RETURN_CALL_INDIRECT).length, 0);

for (const [name, options] of /** @type {[string, Record<string, boolean>][]} */ ([
    ['as it runs', { callReturn: true, resume: true }],
    ['its calls sampled', { callReturn: true, profileCalls: true }],
    ['its transfers checked', { callReturn: true, checkTransfers: true }],
    ['counted', { callReturn: true, countTransfers: true, blockProfile: true }],
    ['no guest call a wasm call', {}]]))
{
    test(`without tail calls into another instance no module has one through the table: ${name}`,
        ()=>{
            for (const { bits, name: image, place, where } of BATCHES)
            {
                assert.ok(throughTable(batchOf(bits, image, place, options)) > 0,
                    `${where}: found where they are`);
                assert.equal(throughTable(batchOf(bits, image, place,
                    { ...options, crossTailCalls: false })), 0, where);
            }
        });
}
