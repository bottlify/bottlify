/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A wasm function's body read an instruction at a time, no engine asked: what the emitted code is
 * made of by kind of instruction, and which runs of it stand in more than one place. An opcode it
 * does not know is an error, not a guess at its length.
 */

import { Bytes } from '../../modules/cork/src/runtime/module-bytes.js';

/** The kinds of an instruction, in the order they are told. */
export const KINDS = Object.freeze(['locals', 'constants', 'loads', 'stores', 'integer', 'float',
    'vector', 'control', 'calls', 'atomic']);

const [BLOCK, LOOP, IF, ELSE, TRY_TABLE, END] = [0x02, 0x03, 0x04, 0x05, 0x1f, 0x0b];
const [BR, BR_IF, BR_TABLE, RETURN] = [0x0c, 0x0d, 0x0e, 0x0f];

/** An opcode of one byte's kind. @param {number} op */
function kindOf(op){
    return op >= 0x20 && op <= 0x24 ? 'locals' : op >= 0x41 && op <= 0x44 ? 'constants'
        : op >= 0x28 && op <= 0x35 ? 'loads' : op >= 0x36 && op <= 0x3e ? 'stores'
            : op >= 0x10 && op <= 0x15 ? 'calls' : op < 0x20 || op >= 0xd0 && op < 0xfc ? 'control'
                : op >= 0x5b && op <= 0x66 || op >= 0x8b && op <= 0xa6 || op >= 0xaa && op <= 0xab
                    || op >= 0xb0 && op <= 0xbf ? 'float' : 'integer';
}

/** @typedef {{ at: number, end: number, op: number, kind: string, depth: number,
 *     shape: number }} Instruction  `op`: a prefixed one's as prefix * 65536 + its number; `depth`:
 *     the furthest block out a branch goes, -1 for no branch; `shape`: the instruction with its
 *     local's index or its constant left out */

/**
 * @param {Uint8Array} body  the locals, then the code
 * @returns {Generator<Instruction>}
 */
export function* instructionsOf(body){
    const bytes = new Bytes(body);
    for (let groups = bytes.number(); groups > 0; groups--)
    {
        bytes.number();
        bytes.at++;
    }
    const memarg = ()=>{
        if ((bytes.number() & 0x40) !== 0)
        {
            bytes.number();
        }
        bytes.number();
    };
    while (bytes.at < body.length)
    {
        const at = bytes.at;
        let op = body[bytes.at++];
        let kind = kindOf(op);
        let depth = -1;
        let masked = false;
        if (op === BLOCK || op === LOOP || op === IF)
        {
            bytes.number();
        }
        else if (op === TRY_TABLE)
        {
            bytes.number();
            for (let left = bytes.number(); left > 0; left--)
            {
                const clause = body[bytes.at++];
                clause < 2 && bytes.number();
                depth = Math.max(depth, bytes.number());
            }
        }
        else if (op === BR || op === BR_IF)
        {
            depth = bytes.number();
        }
        else if (op === BR_TABLE)
        {
            for (let left = bytes.number(); left >= 0; left--)
            {
                depth = Math.max(depth, bytes.number());
            }
        }
        else if (op === 0x08 || op === 0x10 || op === 0x12 || op === 0x3f || op === 0x40
            || op === 0xd0 || op === 0xd2)
        {
            bytes.number();
        }
        else if (op === 0x11 || op === 0x13)
        {
            bytes.number();
            bytes.number();
        }
        else if (op >= 0x20 && op <= 0x26 || op === 0x41 || op === 0x42)
        {
            masked = op <= 0x22 || op >= 0x41;
            bytes.number();
        }
        else if (op === 0x43 || op === 0x44)
        {
            bytes.at += op === 0x43 ? 4 : 8;
        }
        else if (op === 0x1c)
        {
            bytes.at += bytes.number();
        }
        else if (op >= 0x28 && op <= 0x3e)
        {
            memarg();
        }
        else if (op === 0xfc)
        {
            const which = bytes.number();
            op = op * 65536 + which;
            kind = which < 8 ? 'float' : 'control';
            const operands = [8, 10, 12, 14].includes(which) ? 2 : which < 8 ? 0 : 1;
            for (let left = operands; left > 0; left--)
            {
                bytes.number();
            }
        }
        else if (op === 0xfd)
        {
            const which = bytes.number();
            op = op * 65536 + which;
            const lane = which >= 21 && which <= 34 || which >= 84 && which <= 91;
            kind = which <= 10 || which >= 84 && which <= 87 || which === 92 || which === 93
                ? 'loads' : which === 11 || which >= 88 && which <= 91 ? 'stores'
                    : which === 12 ? 'constants' : 'vector';
            if (which <= 11 || which >= 84 && which <= 93)
            {
                memarg();
            }
            bytes.at += lane ? 1 : which === 12 || which === 13 ? 16 : 0;
        }
        else if (op === 0xfe)
        {
            const which = bytes.number();
            op = op * 65536 + which;
            kind = 'atomic';
            if (which === 3)
            {
                bytes.at++;
            }
            else
            {
                memarg();
            }
        }
        else if (!(op <= 0x01 || op === ELSE || op === END || op === RETURN || op === 0x1a
            || op === 0x1b || op >= 0x45 && op <= 0xc4 || op === 0xd1))
        {
            throw new Error(`wasm-code: opcode 0x${op.toString(16)} at ${at} is not known`);
        }
        let shape = 0x811c9dc5;
        for (let i = at; i < (masked ? at + 1 : bytes.at); i++)
        {
            shape = Math.imul(shape ^ body[i], 0x01000193);
        }
        yield { at, end: bytes.at, op, kind, depth, shape };
    }
}

/** The bytes of a body by kind of instruction. @param {Uint8Array} body
 * @returns {Record<string, number>} */
export function bytesByKind(body){
    const sums = Object.fromEntries(KINDS.map(kind=>[kind, 0]));
    for (const { at, end, kind } of instructionsOf(body))
    {
        sums[kind] += end - at;
    }
    return sums;
}

/**
 * The runs of `length` instructions of a body that could be a function's: every block opened in
 * one closes there, and no branch or return leaves it. By their first instruction.
 *
 * @param {Uint8Array} body @param {number} length
 * @returns {{ runs: { key: number, first: number, bytes: number }[], count: number }}
 */
export function runsOf(body, length){
    const all = [...instructionsOf(body)];
    const runs = [];
    for (let first = 0; first + length <= all.length; first++)
    {
        let open = 0;
        let key = length;
        let other = 0;
        let whole = true;
        for (let i = first; whole && i < first + length; i++)
        {
            const { op, depth, shape } = all[i];
            whole = depth < open && op !== RETURN && op !== 0x12 && op !== 0x13
                && !(op === END && open === 0) && !(op === ELSE && open === 0);
            open += op === BLOCK || op === LOOP || op === IF || op === TRY_TABLE ? 1
                : op === END ? -1 : 0;
            key = Math.imul(key ^ shape, 0x01000193) + 0x9e37 | 0;
            other = Math.imul(other + shape, 0x85ebca6b) ^ other >>> 13;
        }
        if (whole && open === 0)
        {
            runs.push({ key: (key >>> 0) * 0x200000 + (other >>> 11), first,
                bytes: all[first + length - 1].end - all[first].at });
        }
    }
    return { runs, count: all.length };
}
