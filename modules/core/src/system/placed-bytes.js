/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { encodeInto } from '@bottlify/cellar/advanced';

/**
 * Bytes of any length sent on a link of the run, laid in a place of the run's memory: a
 * view over that memory crosses the link as its range (Cellar's link), never copied
 * through its ring nor bounded by the record the other side gathers, past which it was
 * refused. The sender places them (`placeValue`); the reader gives the place back once it
 * has read them (`readPlaced`), from whichever thread it runs on.
 */

/** @typedef {{ memory: WebAssembly.Memory, place: (bytes: number) => number,
 *     give: (at: number) => void }} PlacingRun */

/** The first place a value is encoded in: most reports fit, a game's take a few doublings. */
const FIRST_VALUE_BYTES = 64 << 10;

/**
 * `value` encoded by the link's codec straight into a place of the run's memory, its
 * length unknown before: encoded again into a place twice as long where it ran past one.
 * The receiver's to decode (`decodeValue`) and give back. Throws where the codec does not
 * carry the value, or the run's memory has no room for it.
 *
 * @param {PlacingRun} run @param {unknown} value
 * @returns {Uint8Array}
 */
export function placeValue(run, value){
    for (let bytes = FIRST_VALUE_BYTES; ; bytes *= 2)
    {
        const at = run.place(bytes);
        let written = -1;
        try
        {
            written = encodeInto(value, new Uint8Array(run.memory.buffer, at, bytes), 0, bytes);
        }
        finally
        {
            if (written < 0)
            {
                run.give(at);
            }
        }
        if (written >= 0)
        {
            return new Uint8Array(run.memory.buffer, at, written);
        }
    }
}

/**
 * Bytes another side placed, read by `read` where they lie, and their place given
 * back after, whatever `read` did.
 *
 * @template T @param {PlacingRun} run @param {Uint8Array} placed
 * @param {(bytes: Uint8Array) => T} read
 * @returns {T}
 */
export function readPlaced(run, placed, read){
    try
    {
        return read(placed);
    }
    finally
    {
        run.give(placed.byteOffset);
    }
}
