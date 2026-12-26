/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What of a new module's functions is left to their first call, which V8 compiles them at, on the
 * calling thread: how many, their bodies' bytes, and the largest's, the longest such pause.
 * @typedef {{ functions: number, bytes: number, largest: number }} FirstCalls
 */

/** @returns {FirstCalls} */
export const noFirstCalls = ()=>({ functions: 0, bytes: 0, largest: 0 });

/** @param {FirstCalls} into @param {FirstCalls} more */
export function addFirstCalls(into, { functions, bytes, largest }){
    into.functions += functions;
    into.bytes += bytes;
    into.largest = Math.max(into.largest, largest);
}

/** One function more. @param {FirstCalls} into @param {number} bytes */
export function addFirstCall(into, bytes){
    into.functions++;
    into.bytes += bytes;
    into.largest = Math.max(into.largest, bytes);
}
