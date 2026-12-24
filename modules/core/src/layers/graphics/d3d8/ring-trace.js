/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls command rings carried, kept while asked for: a debugging switch
 * on a running program, since the guest makes these calls without crossing
 * to the host one by one, and no call log shows them otherwise. Apart from the commands,
 * whose code a process has only once its program draws with Direct3D.
 */

/** @type {{ limit: number, lines: string[] }} */
export const traced = { limit: 0, lines: [] };

/**
 * Starts keeping the last `count` ring calls (a fresh list), or with 0 stops;
 * answers what was kept either way, oldest first.
 *
 * @param {number} [count]  absent, only answers
 * @returns {string[]}
 */
export function ringTrace(count){
    const kept = traced.lines;
    if (count !== undefined)
    {
        traced.limit = Math.max(0, count | 0);
        traced.lines = [];
    }
    return kept;
}
