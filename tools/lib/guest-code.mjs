/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * guest-code - core's own guest code as programs for a translator's gates: every function its
 * layers compile for the guest (`*.x86.js`, `*.x64.js`) and the stubs a program calls the host by.
 * A compiler's images have neither the port the host is reached by nor half of these forms.
 */

import { globSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildStub } from '../../modules/core/src/layers/cpu/internal/thunks.js';

const LAYERS = fileURLToPath(new URL('../../modules/core/src/layers/', import.meta.url));
const AT = 0x401000;
/** The port `two-emitters` says is the host's, and one that is not. */
const PORTS = [0xb077, 0x80];

/** What a stub may be asked for at a width. @param {boolean} long */
const stubsOf = long=>[{ popBytes: 0 }, { popBytes: 0, preserveResult: true },
    { popBytes: 0, holdEip: true }, ...long ? [] : [{ popBytes: 12 },
        { popBytes: 0, pushEdx: true }, { popBytes: 0, forwardTo: AT + 64, address: AT }]];

/**
 * @param {32 | 64} bits
 * @returns {AsyncGenerator<{ name: string, code: Uint8Array, at: number, entry: number }>}
 */
export async function* guestCode(bits){
    const program = (/** @type {string} */ name, /** @type {Uint8Array} */ code)=>({ name, code,
        at: AT, entry: AT });
    for (const port of PORTS)
    {
        for (const [k, how] of stubsOf(bits === 64).entries())
        {
            yield program(`stub ${k} to ${port.toString(16)}`,
                buildStub({ trapId: 31, port, long: bits === 64, ...how }));
        }
    }
    for (const file of globSync(`**/*.${bits === 64 ? 'x64' : 'x86'}.js`, { cwd: LAYERS }).sort())
    {
        const { COMPILED = {} } = await import(pathToFileURL(LAYERS + file).href);
        for (const [name, { code }] of Object.entries(COMPILED))
        {
            yield program(`${file}: ${name}`, code);
        }
    }
}
