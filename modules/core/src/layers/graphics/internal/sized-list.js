/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A list of `count` out of `lists`, one kept for each doubling of it: a list cut to less
 * than half its room gives the room back, and one kept for every run made it anew a frame.
 *
 * @param {any[][]} lists @param {number} count @returns {any[]}
 */
export function sizedList(lists, count){
    const list = lists[32 - Math.clz32(count)] ??= [];
    if (list.length !== count)
    {
        list.length = count;
    }
    return list;
}
