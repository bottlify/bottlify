/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * An export called by the host: ole32 locking a block of kernel32's, a dialog sending user32 a
 * message. The handler is given each argument as the bridge hands a program's (`valueOf`, by
 * the kind its signature declares) and its answer is read by the kind of its result, so a
 * caller passes a value on as it has it - whole, or a dword of either sign. An export that
 * declares nothing of its arguments is given them as they are.
 */

import { partsOf, resultKindOf, shapeOf, signatureIn } from '../../../system/signature.js';
import {
    argumentPlan, signedAnswer, unsignedAddress, wholeArguments,
} from './arguments.js';

/**
 * @typedef {{ sig?: string, argBytes?: number, convention?: string,
 *     handler: (args: any[]) => any }} Callable
 */

/** The results no sign belongs to. A HANDLE's is INVALID_HANDLE_VALUE's. */
const UNSIGNED = new Set(['ptr', 'u32', 'u16', 'u8']);

/** What a call of each export needs of its signature. */
const declared = /** @type {WeakMap<object, { plan: import('./arguments.js').ArgumentPlan | null,
    answered: (value: any) => any }>} */ (new WeakMap());

/** @param {Callable} spec @returns {{ plan: import('./arguments.js').ArgumentPlan | null,
 *     answered: (value: any) => any }} */
function declarationOf(spec){
    let known = declared.get(spec);
    if (known === undefined)
    {
        const form = { thiscall: spec.convention === 'thiscall' };
        const shape = shapeOf(spec, form);
        const sig = signatureIn(spec, form);
        const kind = sig === undefined ? null : resultKindOf(partsOf(sig).result);
        const read = kind !== null && UNSIGNED.has(kind) ? unsignedAddress : signedAnswer;
        known = { plan: sig === undefined ? null : argumentPlan((shape.argBytes ?? 0) >>> 2, shape),
            answered: value=>(typeof value === 'number' ? read(value) : value) };
        declared.set(spec, known);
    }
    return known;
}

/**
 * How an export is called in a process of a width: by its spec, as its library publishes it,
 * and the dwords of its 32-bit signature, each pointer-sized one whole. It gives back the
 * answer, or a promise of it.
 *
 * @param {4 | 8} width  a pointer's bytes
 * @returns {(spec: Callable, values: (number | bigint)[]) => any}
 */
export const callExportAt = width=>(spec, values)=>{
    const { plan, answered } = declarationOf(spec);
    const answer = spec.handler(plan ? wholeArguments(plan, values, width) : [...values]);
    return typeof answer?.then === 'function' ? answer.then(answered) : answered(answer);
};
