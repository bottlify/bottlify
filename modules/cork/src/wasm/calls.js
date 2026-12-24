/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The relocation gate walks finished wasm independently of the encoder.
 * A byte that looks like a call can be part of an immediate.
 */

/** @param {Uint8Array} body @param {number} at  where a LEB128 starts @returns {number} where it ends */
function skipLeb(body, at){
    while (at < body.length && (body[at] & 0x80) !== 0)
    {
        at++;
    }
    return at + 1;
}

/** @param {Uint8Array} body @param {number} at @returns {number} the unsigned LEB128 at `at` */
function readLeb(body, at){
    let value = 0;
    let scale = 1;
    for (;; at++)
    {
        value += (body[at] & 0x7f) * scale;
        if ((body[at] & 0x80) === 0)
        {
            return value;
        }
        scale *= 128;
    }
}

/** A memarg: its alignment (bit 6 naming a memory, whose index follows) and offset. */
function skipMemarg(/** @type {Uint8Array} */ body, /** @type {number} */ at){
    const named = (body[at] & 0x40) !== 0;
    at = skipLeb(body, at);
    return skipLeb(body, named ? skipLeb(body, at) : at);
}

/**
 * Every function index a body names, as three numbers in `found`: where its LEB128 starts, how
 * many bytes it takes and the index.
 *
 * @param {Uint8Array} body  instructions, the final `end` included (`ModuleBuilder.bodyOf`)
 * @param {number[]} found  filled from its start; past the count it is stale
 * @param {number} [at] @param {number} [end]  where in `body` they lie
 * @returns {number}  how many; -1 for an instruction whose immediates are not known
 */
export function functionReferences(body, found, at = 0, end = body.length){
    let count = 0;
    while (at < end)
    {
        const op = body[at++];
        if (op === 0x10 || op === 0x12 || op === 0xd2)
        {
            const past = skipLeb(body, at);
            found[3 * count] = at;
            found[3 * count + 1] = past - at;
            found[3 * count++ + 2] = readLeb(body, at);
            at = past;
        }
        else if (op <= 0x01 || op === 0x05 || op === 0x0b || op === 0x0f || op === 0x1a
            || op === 0x1b || op === 0xd1 || op >= 0x45 && op <= 0xc4)
        {
            // No immediate.
        }
        else if (op >= 0x02 && op <= 0x04 || op === 0x0c || op === 0x0d
            || op >= 0x20 && op <= 0x26 || op === 0x3f || op === 0x40 || op === 0x41
            || op === 0x42 || op === 0xd0)
        {
            // A block type, a depth, a local, a global, a table, a memory, a constant.
            at = skipLeb(body, at);
        }
        else if (op === 0x11 || op === 0x13)
        {
            at = skipLeb(body, skipLeb(body, at));
        }
        else if (op === 0x0e || op === 0x1c)
        {
            // br_table's depths and default; a typed select's types.
            const items = readLeb(body, at) + (op === 0x0e ? 1 : 0);
            at = skipLeb(body, at);
            for (let k = 0; k < items; k++)
            {
                at = skipLeb(body, at);
            }
        }
        else if (op >= 0x28 && op <= 0x3e)
        {
            at = skipMemarg(body, at);
        }
        else if (op === 0x43 || op === 0x44)
        {
            at += op === 0x43 ? 4 : 8;
        }
        else if (op === 0xfc || op === 0xfd || op === 0xfe)
        {
            const sub = readLeb(body, at);
            at = skipLeb(body, at);
            const next = prefixed(op, sub, body, at);
            if (next < 0)
            {
                return -1;
            }
            at = next;
        }
        else
        {
            return -1;
        }
    }
    return at === end ? count : -1;
}

/**
 * Past the immediates of a prefixed instruction: the misc (0xfc), SIMD (0xfd)
 * and atomic (0xfe) spaces; -1 for one this does not know.
 *
 * @param {number} prefix @param {number} sub @param {Uint8Array} body @param {number} at
 */
function prefixed(prefix, sub, body, at){
    if (prefix === 0xfc)
    {
        if (sub <= 0x07)
        {
            return at;
        }
        // memory.init, memory.copy, table.init and table.copy name two; the rest one.
        const two = sub === 0x08 || sub === 0x0a || sub === 0x0c || sub === 0x0e;
        return sub <= 0x11 ? skipLeb(body, two ? skipLeb(body, at) : at) : -1;
    }
    if (prefix === 0xfe)
    {
        if (sub === 0x03)
        {
            return at + 1;
        }
        return sub <= 0x02 || sub >= 0x10 && sub <= 0x4e ? skipMemarg(body, at) : -1;
    }
    if (sub <= 0x0b || sub === 0x5c || sub === 0x5d)
    {
        return skipMemarg(body, at);
    }
    if (sub === 0x0c || sub === 0x0d)
    {
        return at + 16;
    }
    if (sub >= 0x15 && sub <= 0x22)
    {
        return at + 1;
    }
    if (sub >= 0x54 && sub <= 0x5b)
    {
        return skipMemarg(body, at) + 1;
    }
    // The rest of SIMD, relaxed SIMD's included, has no immediate.
    return sub <= 0x113 ? at : -1;
}
