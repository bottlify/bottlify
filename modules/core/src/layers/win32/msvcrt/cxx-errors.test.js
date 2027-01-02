/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import assert from 'node:assert/strict';
import { guestOver, testAtWidths } from '../common/guest.fixture.js';
import { createCxxErrors } from './cxx-errors.js';
import { createTypeFunctions } from './type-errors.js';
import { typeOf } from './throw-data.js';

const IMAGE = 0x10000;
const SIZE = 0x8000;

testAtWidths('an exception caught names its own type, and casts to its bases', pointerSize=>{
    const bytes = new Uint8Array(SIZE);
    const guest = guestOver(bytes, pointerSize, [], 0, IMAGE);
    const nothing = { handler: ()=>0 };
    const { table } = createCxxErrors(new Proxy({}, { get: ()=>nothing }),
        { guest, addressOf: name=>addresses.get(name) ?? 0 }, { numbered: true });
    // The library's image: its data laid end to end, each pointer filled in.
    /** @type {Map<string, number>} */
    const addresses = new Map();
    const placed = Object.entries(table).filter(([, one])=>one.data);
    let next = IMAGE;
    for (const [name, { data, entry = 0 }] of placed)
    {
        guest.setBytes(next, data());
        addresses.set(name, next + entry);
        next += data().length + 15 & ~15;
    }
    for (const [name, { entry = 0, pointers = [] }] of placed)
    {
        for (const { at, to, image } of pointers)
        {
            const where = Number(addresses.get(name)) - entry + at;
            const target = addresses.get(to) ?? 0;
            if (image)
            {
                guest.set32(where, target - IMAGE);
            }
            else
            {
                guest.setPtr(where, target);
            }
        }
    }
    const types = createTypeFunctions(()=>({}), { guest,
        isMapped: at=>at >= IMAGE && at < IMAGE + SIZE });
    const object = next;
    /** @param {string} thrown @param {string} to */
    const casts = (thrown, to)=>{
        guest.setPtr(object, Number(addresses.get(`??_7${thrown}@std@@6B@`)));
        return types.__RTDynamicCast.handler([object, 0, 0,
            Number(addresses.get(typeOf(`${to}@std`))), 0]) === object;
    };
    for (const [name, base] of [['bad_alloc', 'exception'], ['out_of_range', 'logic_error'],
        ['system_error', 'runtime_error'], ['logic_error', 'exception']])
    {
        assert.ok(casts(name, name) && casts(name, base) && casts(name, 'exception'), name);
        assert.equal(casts(name, 'overflow_error'), false);
        const type = types.__RTtypeid.handler([object]);
        assert.equal(guest.optionalText(type + 2 * pointerSize, false, 64), `.?AV${name}@std@@`);
    }
});
