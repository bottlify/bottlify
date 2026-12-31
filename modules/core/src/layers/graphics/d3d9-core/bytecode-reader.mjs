/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Diagnostic bridge to the existing WGSL translator. No JS bytecode parser.
 *
 * @param {any} wasm @param {any} versionOf @param {any} info @param {any} [observe]
 */
export function makeReader(wasm, versionOf, info, observe){
    const input = new Uint32Array(wasm.memory.buffer, wasm.input(), wasm.limit());
    const stride = wasm.width();
    const rows = new Uint32Array(wasm.memory.buffer, wasm.output(), wasm.limit()*stride);
    if (stride !== 20)
    {
        throw new Error('D3D9 bytecode ABI mismatch');
    }
    /** @param {number} value */
    function unpack(value){
        const kind = value >>> 27;
        return ((kind & 7) << 28) | ((kind & 24) << 8) | ((value >>> 16) & 2047)
            | ((value & 4095) << 16);
    }
    /** @param {any} room @param {number} at */
    function operand(room, at){
        const value = rows[at];
        const relative = value & 4096 ? room.operand(unpack(rows[at+1]), null) : null;
        return room.operand(unpack(value), relative);
    }
    return function read(/** @type {any} */ tokens, /** @type {any} */ room){
        room.clear();
        const { instructions } = room;
        const version = versionOf(tokens[0]) ?? { kind: 'vertex', major: 0, minor: 0 };
        let count = -6;
        if (tokens.length <= input.length)
        {
            input.set(tokens);
            count = wasm.decode(tokens.length);
        }
        observe?.(count);
        if (count < 0)
        {
            return { version, instructions, error: 'D3D9 decode error ' + (-count%8)
                + ' at token ' + Math.floor(-count/8) };
        }
        for (let i = 0; i < count; i++)
        {
            const at = i*stride;
            const token = rows[at];
            const opcode = token & 65535;
            const inst = room.instruction(token, opcode === 0xfffd ? 'phase' : info[opcode].name);
            const flags = rows[at+1];
            if (flags & 65536)
            {
                inst.dest = operand(room, at+2);
            }
            if (inst.predicated)
            {
                inst.predicate = operand(room, at+4);
            }
            if (opcode === 31)
            {
                const d = rows[at+18];
                inst.declaration = d >>> 31 ? { samplerType: d & 15 }
                    : { usage: d & 31, usageIndex: d >>> 8 };
            }
            const n = (flags >>> 8) & 255;
            if (n)
            {
                inst.literals = Array.from(rows.subarray(at+14, at+14+n));
            }
            else if (opcode !== 31 && opcode !== 0xfffd)
            {
                const sources = flags & 255;
                for (let j = 0; j < sources; j++)
                {
                    room.sources[j] = operand(room, at+6+2*j);
                }
                inst.take(room.sources, sources);
            }
            instructions.push(inst);
        }
        return { version, instructions, error: null };
    };
}
