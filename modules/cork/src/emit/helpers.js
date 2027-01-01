/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The helper functions, in one module every region imports.
 *
 * `materialise` (fold a lazy flag record into the flags word), `f80ToF64`
 * and `f64ToF80` (the 80-bit memory forms), `round` (the control word's
 * rounding control), `codeHit` (a store into a page holding translated
 * code), `f64ToBcd` (`fbstp`'s packed BCD), `x87Invalid` (an x87 NaN
 * result's IE) and `remainder` (`fprem`'s and `fprem1`'s) are identical in
 * every region module, where a copy in each would be a sixth of a module's
 * bytes. They are defined once here, instantiated once by the host with the
 * same memory, and every region module imports them by name -- the same shape
 * as the funcref table a region already imports, so nothing in the emitter's
 * call sites changes but the function index.
 */

import { Body, ModuleBuilder } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { helperMemory } from './bases.js';
import { SLOTTED } from './math-imports.js';
import { MATH_SLOT_AT } from '../runtime/state-places.js';
import { addMaterialiseHelper } from './flags.js';
import {
    addBcdHelper, addF80Helpers, addInvalidHelper, addRemainderHelper, addRoundHelper,
} from './x87-helpers.js';
import {
    addCodeHitHelper, addFrameEntryHelper, addSpanHitHelper, addWindowHitHelper,
} from './page-helpers.js';

/** The imported helper names, in the order a region module imports them. */
export const HELPER_NAMES = Object.freeze([
    'materialise', 'f80ToF64', 'f64ToF80', 'round', 'codeHit', 'f64ToBcd', 'x87Invalid',
    'remainder', 'spanHit', 'windowHit', 'frameEntry',
]);

/**
 * Defines the helpers in a module. Used to build the shared module; the
 * signatures here and in `importHelpers` must agree.
 *
 * @param {ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {boolean} [shared]  whether the memory is shared
 */
function defineHelpers(m, layout, shared = false){
    const materialise = addMaterialiseHelper(m, layout.bits === 64);
    const { f80ToF64, f64ToF80 } = addF80Helpers(m, layout);
    const round = addRoundHelper(m);
    const codeHit = addCodeHitHelper(m, layout, shared);
    const f64ToBcd = addBcdHelper(m, layout);
    const x87Invalid = addInvalidHelper(m, layout);
    const remainder = addRemainderHelper(m);
    const spanHit = addSpanHitHelper(m, codeHit, layout.space !== undefined);
    const windowHit = addWindowHitHelper(m, layout, spanHit);
    const frameEntry = addFrameEntryHelper(m, layout);
    return {
        materialise, f80ToF64, f64ToF80, round, codeHit, f64ToBcd, x87Invalid, remainder,
        spanHit, windowHit, frameEntry,
    };
}

/**
 * How a region is handed what its parameters carry past the label and the budget: the width its
 * code is of, and where the process's range lies, for one that carries it (`Width.range`).
 * @typedef {{ width: import('./width.js').Width, range?: number | bigint }} Entry
 */

/**
 * `enter(label, budget, index)`: the region function at `index` of the table, handed the
 * registers a transfer carries as the state block has them. From JavaScript each number past
 * 30 bits is an object in Chrome, and each quadword a bigint, at every entry (`enterRegion`).
 *
 * @param {ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {Entry} entry
 */
function addDoorstep(m, layout, { width: { carried, regType, slot }, range }){
    const i32 = ValType.i32;
    const load = regType === ValType.i64 ? 'i64' : 'i32';
    const region = m.type({ params: [i32, i32, ...carried.map(()=>regType),
        ...range === undefined ? [] : [typeof range === 'bigint' ? ValType.i64 : i32]],
    results: [i32] });
    const b = new Body();
    /** @type {number[]} */
    const locals = [];
    b.memory64 = helperMemory(layout, locals, 3);
    b.localGet(0).localGet(1);
    for (const register of carried)
    {
        b.i32const(0).loadAt(load, layout.regs + register * slot);
    }
    if (typeof range === 'bigint')
    {
        b.i64const(range);
    }
    else if (range !== undefined)
    {
        b.i32const(range | 0);
    }
    b.localGet(2).callIndirect(region);
    return m.function(m.type({ params: [i32, i32, i32], results: [i32] }), locals, b);
}

/**
 * Each of `SLOTTED` as a wasm function of a number, over the host's `math.<name>()` that takes it
 * from the state page and leaves the answer there (`slottedMath`).
 *
 * @param {ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {number[]} hosts  its imports, in their order
 */
function addSlotted(m, layout, hosts){
    const { f64 } = ValType;
    for (let at = 0; at < SLOTTED.length; at++)
    {
        const name = SLOTTED[at];
        const b = new Body();
        /** @type {number[]} */
        const locals = [];
        b.memory64 = helperMemory(layout, locals, 1);
        b.i32const(0).localGet(0).storeAt('f64', layout.regs + MATH_SLOT_AT).call(hosts[at])
            .i32const(0).loadAt('f64', layout.regs + MATH_SLOT_AT);
        m.exportFunction(name, m.function(m.type({ params: [f64], results: [f64] }), locals, b));
    }
}

/**
 * The shared helpers module: an imported memory and the exports.
 *
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @param {{ shared?: boolean, maxPages?: number }} [memory]  how the memory is imported
 * @param {Entry | null} [entry]  `enter` too (`addDoorstep`), over the regions' function table
 * @param {boolean} [slotted]  `Math`'s functions too (`addSlotted`)
 * @returns {Uint8Array}
 */
export function buildHelpersModule(layout, memory = {}, entry = null, slotted = false){
    const m = new ModuleBuilder();
    m.importMemory('env', 'memory', { min: 1, max: memory.maxPages, shared: memory.shared,
        index64: layout.address === 'i64' });
    // cold: once a run
    const hosts = slotted ? SLOTTED.map(name=>m.importFunction('math', name,
        m.type({ params: [], results: [] }))) : [];
    slotted && addSlotted(m, layout, hosts);
    if (entry !== null)
    {
        m.importTable('env', 'table', 0);
        const enter = addDoorstep(m, layout, entry);
        m.exportFunction('enter', enter);
        m.nameFunction(enter, 'enter');
    }
    const helpers = defineHelpers(m, layout, memory.shared === true);
    for (const name of HELPER_NAMES)
    {
        const at = helpers[/** @type {keyof typeof helpers} */ (name)];
        m.exportFunction(name, at);
        // A profile of the browser's has a function by this name.
        m.nameFunction(at, name);
    }
    return m.toBytes();
}

