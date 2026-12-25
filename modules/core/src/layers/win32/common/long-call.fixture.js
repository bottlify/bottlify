/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A call as the bridge makes it from a 64-bit caller, for a test of a table's
 * own specs: each argument the value its declared kind says (`typedArguments`),
 * its high half beside it in `args.high`, and the answer as RAX takes it
 * (`longAnswer`). A handler that is not declared to take an address whole, or
 * not declared to answer one, gives past 4 GiB what the bridge would give the
 * program: a cut.
 */

import { argumentPlan, longAnswer, typedArguments, zeroExtendsOf }
    from '../../bridge/internal/arguments.js';
import { shapeOf } from '../../../system/signature.js';

/**
 * The table's functions, which declare themselves by their signatures.
 *
 * @template {Record<string, any>} T @param {T} table @returns {T}
 */
export const declaredTable = table=>table;

/**
 * A call's arguments as a handler is handed them, from a caller of the width.
 *
 * @param {any} spec @param {(number | bigint)[]} values  one per dword of the 32-bit signature
 * @param {number} [pointerSize]
 * @returns {any[] & { high?: number[] }}
 */
export function callArguments(spec, values, pointerSize = 8){
    const whole = values.map(BigInt);
    /** @type {any[]} */
    const args = whole.map(value=>Number(BigInt.asIntN(32, value)));
    const high = whole.map(value=>Number(BigInt.asUintN(32, value >> 32n)));
    const plan = argumentPlan(args.length,
        shapeOf(spec, { thiscall: spec.convention === 'thiscall' }));
    typedArguments(plan, args, pointerSize === 8 ? high : undefined);
    return pointerSize === 8 ? Object.assign(args, { high }) : args;
}

/**
 * @param {any} spec @param {(number | bigint)[]} values  one per dword of the 32-bit signature
 * @returns {Promise<bigint>} RAX
 */
export async function longCall(spec, values){
    const declared = shapeOf(spec, { thiscall: spec.convention === 'thiscall' });
    const result = await spec.handler(callArguments(spec, values));
    return longAnswer(result ?? 0, null, zeroExtendsOf(declared));
}
