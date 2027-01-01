/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** A wasm module's functions: their bodies in the order they lie in, and what its name section
 * calls each by its index, imports first. */

const CUSTOM = 0, IMPORT = 2, CODE = 10;

/** @param {Uint8Array} bytes
 * @returns {{ bodies: Uint8Array[], names: Map<number, string>, imported: number }} */
export function functionsIn(bytes){
    let at = 8;
    const number = ()=>{
        let value = 0;
        for (let scale = 1; ; scale *= 128)
        {
            const byte = bytes[at++];
            value += (byte & 127) * scale;
            if (byte < 128)
            {
                return value;
            }
            if (at >= bytes.length)
            {
                throw new Error('wasm-functions: the module ends in the middle of a number');
            }
        }
    };
    const text = ()=>{
        const length = number();
        at += length;
        return Buffer.from(bytes.subarray(at - length, at)).toString();
    };
    const limits = ()=>{
        const flags = bytes[at++];
        number();
        flags & 1 && number();
    };
    const bodies = [];
    const names = new Map();
    let imported = 0;
    while (at < bytes.length)
    {
        const id = bytes[at++];
        const size = number();
        const end = at + size;
        for (let left = id === IMPORT ? number() : 0; left > 0; left--)
        {
            text();
            text();
            const kind = bytes[at++];
            kind === 0 && ++imported && number();
            kind === 1 && at++ >= 0 && limits();
            kind === 2 && limits();
            at += kind === 3 ? 2 : 0;
        }
        for (let left = id === CODE ? number() : 0; left > 0; left--)
        {
            const length = number();
            bodies.push(bytes.subarray(at, at + length));
            at += length;
        }
        if (id === CUSTOM && text() === 'name')
        {
            while (at < end)
            {
                const part = bytes[at++];
                const past = number() + at;
                for (let left = part === 1 ? number() : 0; left > 0; left--)
                {
                    names.set(number(), text());
                }
                at = past;
            }
        }
        at = end;
    }
    return { bodies, names, imported };
}
