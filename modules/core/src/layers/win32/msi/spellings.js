/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** An entry point in both widths, its body told which. */

import { partsOf } from '../../../system/signature.js';

/** @typedef {(wide: boolean) => (args: number[]) => any} Body */

/**
 * NameA and NameW, of the one signature that names the family.
 *
 * @param {string} sig  `RET Name(params)` @param {Body} make
 */
export const both = (sig, make)=>{
    const { name } = partsOf(sig);
    return { [`${name}A`]: { sig, handler: make(false) },
        [`${name}W`]: { sig, handler: make(true) } };
};

/**
 * The same for a family no public document gives a prototype: its name and the bytes it takes.
 *
 * @param {string} name @param {number} argBytes @param {Body} make
 */
export const undocumented = (name, argBytes, make)=>({
    [`${name}A`]: { argBytes, handler: make(false) },
    [`${name}W`]: { argBytes, handler: make(true) },
});
