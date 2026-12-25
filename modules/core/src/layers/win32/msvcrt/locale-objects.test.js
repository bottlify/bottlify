/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLocaleObjects } from './locale-objects.js';
import { EINVAL } from './globals.js';
import { guestWindow } from './guest-window.fixture.js';

const BASE = 0x140000000;

for (const { width, universal, at } of /** @type {const} */ ([
    // Where the headers' inline functions read: the table of classes and the longest character.
    { width: 4, universal: false, at: { classes: 200, longest: 172 } },
    { width: 8, universal: false, at: { classes: 320, longest: 268 } },
    { width: 4, universal: true, at: { classes: 0, longest: 4 } },
    { width: 8, universal: true, at: { classes: 0, longest: 8 } }]))
{
    test(`a _locale_t, ${width * 8} bits, ${universal ? 'universal' : '2005'}`, ()=>{
        const base = width === 8 ? BASE : 0;
        const guest = guestWindow(new Uint8Array(0x4000), { base, pointerSize: width });
        let next = 0x100;
        /** @type {number[]} */
        const freed = [];
        /** @type {number[]} */
        const errno = [];
        /** @type {string[]} */
        const refused = [];
        let page = 0;
        const table = createLocaleObjects({ guest, errno: code=>void errno.push(code),
            allocate: bytes=>{
                const block = base + next;
                next += (bytes + 15) & ~15;
                return block;
            },
            free: address=>void freed.push(address),
            carried: (_api, name)=>name === 'C' || name === '' || refused.push(name) === 0,
            classes: ()=>base + 0x40, conventions: ()=>base + 0x80,
            page: { page: ()=>page, table: ()=>new Uint8Array(257) } }, universal);
        const name = base + 0x3000;
        guest.writeWide(name, 'C');

        const [first, second] = [table._get_current_locale.handler([]),
            table._wcreate_locale.handler([0, name])];
        const info = guest.ptr(first);
        assert.equal(guest.ptr(second), info, 'one description, the C locale\'s');
        assert.equal(guest.ptr(info + at.classes), base + 0x40);
        assert.equal(guest.u32(info + at.longest), 1);
        assert.equal(table._free_locale.handler([first]), 0);
        assert.deepEqual(freed, [first]);

        page = 932;
        const japanese = guest.ptr(table._get_current_locale.handler([]) + width);
        assert.notEqual(japanese, guest.ptr(second + width), 'an older object keeps its page');
        assert.equal(guest.u32(japanese + 4), 932);

        guest.writeAnsi(name, 'German');
        assert.equal(table._create_locale.handler([0, name]), 0);
        assert.deepEqual(refused, ['German']);
        assert.equal(table._create_locale.handler([6, name]), 0);
        assert.equal(table._create_locale.handler([0, 0]), 0);
        assert.deepEqual(errno, [EINVAL, EINVAL]);
    });
}
