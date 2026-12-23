/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * authz over advapi32's own reading of a descriptor: what AuthzAccessCheck
 * grants the account and a stranger, by Microsoft's description of it, at
 * both widths.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestOver } from '../common/guest.fixture.js';
import {
    ADMINISTRATORS_SID, DESCRIPTOR_RIGHTS, createTokenFunctions,
} from '../advapi32/tokens.js';
import { argBytesOf } from '../../../system/signature.js';
import { createAuthzFunctions } from './functions.js';

const [OUT, REQUEST, REPLY, MASKS, ERRORS, SD, SID, TOKEN] = [0x100, 0x120, 0x150, 0x180, 0x190,
    0x200, 0x300, 0x44];
const EVERYONE = [1, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0];
const STRANGER = [1, 1, 0, 0, 0, 0, 0, 5, 7, 0, 0, 0];

for (const width of /** @type {(4 | 8)[]} */ ([4, 8]))
{
    test(`authz checks a client by the descriptor's DACL, ${width * 8} bits`, ()=>{
        const bytes = new Uint8Array(0x1000);
        const view = new DataView(bytes.buffer);
        const guest = guestOver(bytes, width);
        /** @type {number[]} */
        const errors = [];
        const setLastError = (/** @type {number} */ code)=>errors.push(code);
        const tokens = /** @type {any} */ (createTokenFunctions({ guest, setLastError,
            allocate: ()=>0, handles: { open: ()=>0, resolve: handle=>{
                if (handle !== TOKEN)
                {
                    throw new Error('bad handle');
                }
                return {};
            } } }));
        /** @type {string[]} */
        const said = [];
        const fns = createAuthzFunctions({ guest, setLastError, divergence: api=>said.push(api),
            rights: ()=>tokens[DESCRIPTOR_RIGHTS] });
        /** A self-relative descriptor with these ACEs: type, mask, SID. */
        const descriptor = (/** @type {[number, number, ArrayLike<number>][]} */ aces)=>{
            const body = aces.flatMap(([type, mask, sid])=>[type, 0, 8 + sid.length, 0,
                ...new Uint8Array(new Uint32Array([mask]).buffer), ...Array.from(sid)]);
            bytes.fill(0, SD, SD + 0x100);
            view.setUint32(SD, 1 | 0x8004 << 16, true);
            view.setUint32(SD + 16, 20, true);
            bytes.set([2, 0, 8 + body.length, 0, aces.length, 0, 0, 0, ...body], SD + 20);
        };
        const check = (/** @type {number} */ client, /** @type {number} */ asked, length = 1)=>{
            view.setUint32(REQUEST, asked, true);
            view.setUint32(REPLY, length, true);
            [MASKS, 0, ERRORS].forEach((at, index)=>
                guest.setPtr(REPLY + width * (index + 1), at));
            assert.equal(fns.AuthzAccessCheck.handler(
                [0, client, REQUEST, 0, SD, 0, 0, REPLY, 0]), 1);
            return [view.getUint32(MASKS, true), view.getUint32(ERRORS, true)];
        };
        const from = (/** @type {number[]} */ sid, flags = 0)=>{
            bytes.set(sid, SID);
            assert.equal(fns.AuthzInitializeContextFromSid.handler(
                [flags, SID, manager, 0, 0, 0, 0, OUT]), 1);
            return Number(guest.ptr(OUT));
        };
        assert.equal(fns.AuthzInitializeResourceManager.handler([1, 0, 0, 0, 0, OUT]), 1);
        const manager = Number(guest.ptr(OUT));
        assert.equal(fns.AuthzInitializeContextFromToken.handler(
            [0, TOKEN, manager, 0, 0, 0, 0, OUT]), 1);
        const own = Number(guest.ptr(OUT));
        const other = from(STRANGER);

        descriptor([[1, 0x2, STRANGER], [0, 0x7, EVERYONE], [0, 0x100, ADMINISTRATORS_SID]]);
        assert.deepEqual(check(own, 0x103), [0x103, 0]);
        assert.deepEqual(check(other, 0x5), [0x5, 0]);
        assert.deepEqual(check(other, 0x3), [0, 5], 'denied before it is allowed');
        // What it does not look at it says: the principal's own SID, the object types.
        assert.deepEqual(said, []);
        for (const field of [width, width * 2])
        {
            guest.setPtr(REQUEST + field, SID);
            check(other, 0x5);
            guest.setPtr(REQUEST + field, 0);
        }
        assert.deepEqual(said, ['AuthzAccessCheck', 'AuthzAccessCheck']);
        assert.deepEqual(check(own, 0x02000000), [0x107, 0], 'MAXIMUM_ALLOWED');
        assert.deepEqual(check(from(STRANGER, 2), 0x1), [0, 5], 'without its groups');
        check(own, 0x1, 2);
        assert.equal(view.getUint32(MASKS + 4, true), 0x1, 'a result for each type');

        view.setUint32(SD + 16, 0, true);
        assert.deepEqual(check(other, 0x1f01ff), [0x1f01ff, 0], 'a null DACL grants everything');
        bytes[SD] = 9;
        assert.equal(fns.AuthzAccessCheck.handler([0, own, REQUEST, 0, SD, 0, 0, REPLY, 0]), 0);
        assert.equal(errors.at(-1), 1338, 'ERROR_INVALID_SECURITY_DESCR');

        assert.equal(fns.AuthzFreeContext.handler([own]), 1);
        assert.equal(fns.AuthzFreeContext.handler([own]), 0);
        assert.equal(fns.AuthzFreeResourceManager.handler([manager]), 1);
        assert.equal(fns.AuthzInitializeContextFromToken.handler([0, 0x48, manager, 0, 0, 0, 0,
            OUT]), 0);
        assert.equal(errors.at(-1), 6, 'no token');
        assert.deepEqual(Object.values(fns).map(fn=>argBytesOf(fn)), [24, 4, 32, 32, 4, 36]);
    });
}
