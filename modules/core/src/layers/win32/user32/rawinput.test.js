/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import { createRawInput } from './rawinput.js';

const HWND = 0x10010;
const RID_INPUT = 0x10000003;
const RID_HEADER = 0x10000005;
const [DEVICE, SIZE, DATA] = [0x100, 0x200, 0x300];

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`a report of the mouse and of a key is read as a ${width * 8}-bit program lays it out`,
        ()=>{
            // winuser.h: RAWINPUTDEVICE 12 and 16 bytes; RAWINPUTHEADER 16 and 24, its wParam
            // at 12 and 16; the RAWMOUSE or RAWKEYBOARD after it.
            const [device, header] = width === 8 ? [16, 24] : [12, 16];
            const guest = guestOver(new Uint8Array(0x1000), width);
            /** @type {any[]} */
            const posted = [];
            const { table, deliver } = createRawInput({
                host: { guest, queue: { post: message=>posted.push(message) } },
                isWindow: ()=>true, focus: ()=>HWND, foreground: ()=>true,
            });
            const calls = /** @type {Record<string, { handler: (args: number[]) => number }>} */ (
                /** @type {unknown} */ (table));
            [2, 6].forEach((usage, index)=>{
                guest.set32(DEVICE + index * device, usage << 16 | 1);
                guest.setPtr(DEVICE + index * device + 8, HWND);
            });
            assert.equal(calls.RegisterRawInputDevices.handler([DEVICE, 2, device]), 1);
            deliver({ device: 'mouse', dx: 5, dy: -3 });
            deliver({ device: 'key', down: true, scan: 0x1e, vk: 0x41 });
            assert.deepEqual(posted.map(({ hwnd, message })=>[hwnd, message]),
                [[HWND, 0xff], [HWND, 0xff]]);
            /** @param {number} handle @param {number} what @param {number} size */
            const read = (handle, what, size)=>{
                assert.equal(calls.GetRawInputData.handler([handle, what, 0, SIZE, header]), 0);
                assert.equal(guest.u32(SIZE), size);
                assert.equal(calls.GetRawInputData.handler([handle, what, DATA, SIZE, header]),
                    size);
            };
            read(posted[0].lParam, RID_HEADER, header);
            read(posted[0].lParam, RID_INPUT, header + 24);
            assert.deepEqual([guest.u32(DATA), guest.u32(DATA + 4),
                guest.i32(DATA + header + 12), guest.i32(DATA + header + 16)],
            [0, header + 24, 5, -3]);
            assert.notEqual(guest.ptr(DATA + 8), 0, 'the device');
            read(posted[1].lParam, RID_INPUT, header + 16);
            assert.deepEqual([guest.u32(DATA), guest.u16(DATA + header),
                guest.u16(DATA + header + 6), guest.u32(DATA + header + 8)],
            [1, 0x1e, 0x41, 0x100]);
        });
}
