/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A number as the small integer it is, where it is one. A double read from a table is an
 * object to the code V8 has not optimised, and stays one through every sum it goes into; and a
 * field that held one once is a double's for good, each read of it an object more. So what comes
 * from a table of doubles goes through here before it is kept or counted with.
 * @param {number} value
 */
export function whole(value){
    const small = value | 0;
    return small === value ? small : value;
}
