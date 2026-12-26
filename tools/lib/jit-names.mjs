/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The machine code a JavaScript engine made, by name: perf's JITDump, which JavaScriptCore writes
 * with JSC_useJITDump=1 into JSC_jitDumpDirectory. An address is given to other code once it is
 * free, so a name is asked with the time (CLOCK_MONOTONIC, the dump's own).
 */

const PAGE = 4096;
/** A record: its kind and length in bytes and its time; a code's place, length and name. */
const [KIND, LENGTH, TIME, PLACE, SIZE, NAME] = [0, 4, 8, 32, 40, 56];

/**
 * @param {Buffer} dump
 * @returns {(address: number, ns: number) => string | null}  the code that lay there then: its
 *     compiler and its name, as `DFG: cross#C0yvTU`, a region of ours `.wasm-function[r401000]`
 */
export function jitNames(dump){
    /** @type {{ from: number, to: number, ns: number, name: string }[]} */
    const pieces = [];
    /** By page, the pieces that touch it, the oldest first. @type {Map<number, number[]>} */
    const pages = new Map();
    for (let at = dump.readUInt32LE(8); at + 16 <= dump.length;)
    {
        const length = dump.readUInt32LE(at + LENGTH);
        if (length < 16 || at + length > dump.length)
        {
            break;
        }
        if (dump.readUInt32LE(at + KIND) === 0)
        {
            const from = Number(dump.readBigUInt64LE(at + PLACE));
            const to = from + Number(dump.readBigUInt64LE(at + SIZE));
            const end = dump.indexOf(0, at + NAME);
            pieces.push({ from, to, ns: Number(dump.readBigUInt64LE(at + TIME)),
                name: dump.toString('utf8', at + NAME, end).replace(/^JSC-/, '') });
            for (let page = Math.floor(from / PAGE); page * PAGE < to; page++)
            {
                const list = pages.get(page) ?? [];
                list.push(pieces.length - 1);
                pages.set(page, list);
            }
        }
        at += length;
    }
    return (address, ns)=>{
        const found = pages.get(Math.floor(address / PAGE))?.findLast(index=>
            pieces[index].from <= address && address < pieces[index].to && pieces[index].ns <= ns);
        return found === undefined ? null : pieces[found].name;
    };
}
