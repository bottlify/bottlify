/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * identity - a number for an object, to ask later whether another is the same one without keeping
 * it alive: a `WeakRef` asked puts what it answers on a list of the turn's, made for each.
 */

/** @type {WeakMap<object, number>} */
const numbers = new WeakMap();
let given = 0;

/** The object's own number, from 1. @param {object} one */
export function identityOf(one){
    const number = numbers.get(one);
    if (number !== undefined)
    {
        return number;
    }
    numbers.set(one, ++given);
    return given;
}
