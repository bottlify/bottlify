/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a bundle's code asks of a list it reads by number, where the source takes it apart or goes
 * through it (`scripts/lists-by-number.mjs`, which alone writes the calls). Each stands whole in
 * its text: a script served one by one has it copied to its end.
 */

/** Short, as thousands of loops ask it for what is no list. */
export const $iterator = Symbol.iterator;

/** Whether a thing is read by number. @param {any} v */
export function $isList(v){
    return Array.isArray(v) || ArrayBuffer.isView(v);
}

/** A list by its numbers: what is none is read out. @param {any} v */
export function $list(v){
    return Array.isArray(v) || ArrayBuffer.isView(v) ? v : [...v];
}
