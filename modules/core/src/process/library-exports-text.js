/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A library's exports as the build lists them, a line of text each library: the name, the
 * dwords its return takes off a 32-bit stack, and its number where it has one of its own -
 * `InitCommonControls,0,17 DrawInsert,3,15` - apart by spaces.
 */

/** @typedef {{ name: string, popBytes: number, ordinal: number | undefined }} ListedExport */

/** @param {string} text @returns {ListedExport[]} */
export const exportsIn = text=>(text === '' ? [] : text.split(' ')).map(one=>{
    const [name, dwords, ordinal] = one.split(',');
    return { name, popBytes: Number(dwords) * 4,
        ordinal: ordinal === undefined ? undefined : Number(ordinal) };
});

/** @param {ListedExport[]} exports */
export const textOf = exports=>exports.map(({ name, popBytes, ordinal })=>
    `${name},${popBytes / 4}${ordinal === undefined ? '' : `,${ordinal}`}`).join(' ');

/**
 * The text for one Windows and width, null where the library is not listed there.
 *
 * @param {Readonly<Record<string, readonly (readonly [number, string])[]>>} lists
 *     each library's texts, by the machines that have each: a bit a machine (`machineBit`)
 * @param {string} region @param {number} machine
 */
export const listedText = (lists, region, machine)=>
    lists[region]?.find(([machines])=>machines & machine)?.[1] ?? null;

/** A machine's bit. @param {number} windows  its place in `WINDOWS_VERSIONS` @param {32 | 64} bits */
export const machineBit = (windows, bits)=>1 << windows * 2 + (bits === 64 ? 1 : 0);
