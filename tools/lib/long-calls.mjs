/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The calls that held a program's thread, each once: what the engine says it worked on and waited
 * for, with what other executors say they waited for the engine.
 */

import { WAITS } from '../../modules/core/src/layers/bridge/internal/long-calls.js';

/** @typedef {import('../../modules/core/src/layers/bridge/internal/long-calls.js').LongCall} Own */
/**
 * @typedef {{ name: string, at: number, ms: number, engineMs: number, laterMs: number,
 *     busyWith: string }} HeldCall
 *     `engineMs`: the engine at work on it; `laterMs`: waited for its answer with the engine free;
 *     the rest the engine was at something else, in `busyWith` where that was a long call too.
 */

/**
 * @param {{ calls: Own[], asked: { name: string, at: number, ms: number }[] }} told  the bridge's
 *     `longCalls`
 * @returns {HeldCall[]}  in the order they began
 */
export function heldCalls({ calls, asked }){
    const own = calls.map(({ name, at, ms, engineMs })=>({ name, at, ms, engineMs,
        laterMs: ms - engineMs, busyWith: '' }));
    const told = new Set();
    const waits = asked.filter(({ name })=>!WAITS.test(name)).map(({ name, at, ms })=>{
        const meanwhile = own.filter(one=>one.at < at + ms && one.at + one.engineMs > at);
        const its = meanwhile.find(one=>one.name === name && !told.has(one));
        its && told.add(its);
        const [other] = meanwhile.filter(one=>one !== its).sort((one, two)=>two.ms - one.ms);
        return { name, at, ms: its ? Math.max(ms, its.at + its.ms - at) : ms,
            engineMs: its?.engineMs ?? 0, laterMs: its?.laterMs ?? 0, busyWith: other?.name ?? '' };
    });
    return [...own.filter(one=>!told.has(one)), ...waits].sort((one, two)=>one.at - two.at);
}
