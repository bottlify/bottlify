/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { DRAWITEMSTRUCT, MEASUREITEMSTRUCT, measureAtLeast, readDrawItem, sendDrawItem,
    sendMeasureItem } from './owner-draw.js';

const RECORD = { hwnd: 0x10010, id: 7 };
const RECT = { left: -1, top: 2, right: 30, bottom: 14 };

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`an item to draw or to measure reaches the parent as a ${width * 8}-bit structure`, ()=>{
        const at = (/** @type {number} */ narrow, /** @type {number} */ wide)=>
            (width === 8 ? wide : narrow);
        // winuser.h: 48 and 64 bytes, 24 and 32.
        assert.deepEqual([DRAWITEMSTRUCT.sizeOf(width), MEASUREITEMSTRUCT.sizeOf(width)],
            [at(48, 64), at(24, 32)]);
        const guest = guestOver(new Uint8Array(0x1000), width);
        /** @type {any[]} */
        const heard = [];
        const host = /** @type {any} */ ({
            guest, allocate: ()=>0x100, release: ()=>{},
            send: (/** @type {number[]} */ ...[to, message, id, address])=>{
                heard.push([to, message, id]);
                if (message === 0x2b)
                {
                    heard.push(readDrawItem(guest, address), [guest.u32(address + at(20, 24)),
                        guest.u32(address + at(24, 32)), guest.iptr(address + at(44, 56))]);
                }
                else
                {
                    heard.push([guest.u32(address), guest.i32(address + 8),
                        guest.u32(address + 16)]);
                    measureAtLeast(guest, address, 20);
                }
                return 1;
            } });
        const data = at(-2, 0x1_4000_0010);
        sendDrawItem(host, 0x20, RECORD, 0x64, RECT, { type: 101, item: 3, action: 1, state: 1,
            data }, null);
        assert.deepEqual(heard.splice(0), [[0x20, 0x2b, 7],
            { item: 3, state: 1, hdc: 0x64, rect: RECT }, [RECORD.hwnd, 0x64, data]]);
        assert.equal(sendMeasureItem(host, 0x20, RECORD, 3, -1, 13, null), 20);
        assert.deepEqual(heard, [[0x20, 0x2c, 7], [3, -1, 13]]);
        assert.equal(sendMeasureItem(host, 0, RECORD, 3, -1, 13, null), 13, 'nobody to ask');
    });
}
