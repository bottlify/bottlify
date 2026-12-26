/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guestCode } from './guest-code.mjs';

/** `out dx, eax`, by which a stub reaches the host. */
const OUT = 0xef;

for (const bits of /** @type {const} */ ([32, 64]))
{
    test(`core's guest code of ${bits} bits: its functions and the stubs, each once`, async()=>{
        const names = new Set();
        let count = 0, ports = 0;
        for await (const { name, code } of guestCode(bits))
        {
            assert.ok(code instanceof Uint8Array && code.length > 0, name);
            names.add(name);
            count++;
            ports += name.startsWith('stub') && code.includes(OUT) ? 1 : 0;
        }
        assert.equal(names.size, count);
        assert.ok(count > 400, `${count} functions`);
        assert.ok(ports >= 6, `${ports} stubs`);
    });
}
