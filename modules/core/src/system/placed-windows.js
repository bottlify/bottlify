/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where the run's windows are on the screen, in the run's memory: what a screen composed of several
 * processes' pictures is laid out by, on whichever thread it is made. The window manager's thread
 * writes it as a window changes; a reader takes it whole and never waits.
 */

import { createSeqlockMemory, openSeqlock, seqlockBytes } from '@bottlify/cellar';
import { copyOf } from './seqlock-copy.js';

/** The windows a table holds. Of more showing at once the topmost are in it. */
export const PLACED_WINDOWS = 128;
/** The foreground window's process, 0 for none; how many windows; then the windows. */
const FOREGROUND = 0;
const COUNT = 1;
const FIRST = 2;
/** A window's words: its process, then its rectangle on the screen. */
const WINDOW_WORDS = 5;
const WORDS = FIRST + PLACED_WINDOWS * WINDOW_WORDS;

/**
 * @typedef {ReturnType<typeof createSeqlockMemory>} PlacedWindows
 * @typedef {{ left: number, top: number, right: number, bottom: number }} Rect
 * @typedef {{ processId: number, rect: Rect, visible: boolean }} PlacedWindow
 * @typedef {{ readonly length: number, at: (index: number) => PlacedWindow | undefined }} Order
 */

/**
 * @param {{ memory: WebAssembly.Memory | SharedArrayBuffer,
 *     place: (bytes: number, options?: { name?: string }) => number }} run
 * @returns {PlacedWindows}
 */
export const placeWindows = run=>createSeqlockMemory({ words: WORDS, memory: run.memory,
    at: run.place(seqlockBytes({ words: WORDS }), { name: 'window' }) });

/**
 * The table's one writer. What it answers writes the windows as they are now, and answers how many
 * of those showing had no room; a table that would say the same is not written.
 *
 * @param {PlacedWindows} placed
 * @returns {(order: Order, foreground: number | null) => number}
 */
export function windowsWriter(placed){
    const table = openSeqlock(placed);
    const said = new Int32Array(WORDS);
    const next = new Int32Array(WORDS);
    return (order, foreground)=>{
        let count = 0;
        let left = 0;
        for (let i = 0; i < order.length; i++)
        {
            const { processId, rect, visible } = /** @type {PlacedWindow} */ (order.at(i));
            if (!visible)
            {
                continue;
            }
            if (count === PLACED_WINDOWS)
            {
                left++;
                continue;
            }
            const at = FIRST + count++ * WINDOW_WORDS;
            next[at] = processId;
            next[at + 1] = rect.left;
            next[at + 2] = rect.top;
            next[at + 3] = rect.right;
            next[at + 4] = rect.bottom;
        }
        next[FOREGROUND] = foreground ?? 0;
        next[COUNT] = count;
        const end = FIRST + count * WINDOW_WORDS;
        let writing = false;
        for (let at = 0; at < end; at++)
        {
            if (next[at] !== said[at])
            {
                if (!writing)
                {
                    table.begin();
                    writing = true;
                }
                said[at] = next[at];
                table.store(at, next[at]);
            }
        }
        if (writing)
        {
            table.end();
        }
        return left;
    };
}

/**
 * The table as a screen reads it: `windows` those showing, the topmost first, as they are at the
 * call, and the foreground window's process. What `at` answers is the reader's own, good until
 * the next call of `windows`.
 *
 * @param {PlacedWindows} placed
 */
export function windowsReader(placed){
    const table = copyOf(openSeqlock(placed));
    let words = table.look();
    /** @type {PlacedWindow[]} */
    const held = [];
    const order = {
        get length(){
            return words[COUNT];
        },
        /** @param {number} index */
        at: index=>(index >= 0 && index < words[COUNT] ? held[index] : undefined),
    };
    return {
        /** @returns {Order} */
        windows(){
            words = table.look();
            for (let i = 0; i < words[COUNT]; i++)
            {
                const window = held[i] ??= { processId: 0, visible: true,
                    rect: { left: 0, top: 0, right: 0, bottom: 0 } };
                const at = FIRST + i * WINDOW_WORDS;
                window.processId = words[at] >>> 0;
                window.rect.left = words[at + 1];
                window.rect.top = words[at + 2];
                window.rect.right = words[at + 3];
                window.rect.bottom = words[at + 4];
            }
            return order;
        },
        /** @returns {number | null} as of the last `windows` */
        foreground: ()=>words[FOREGROUND] >>> 0 || null,
    };
}
