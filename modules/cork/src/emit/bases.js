/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a module finds its executor's state block and tables.
 *
 * Under a layout of one executor's own (`ownLayout`, `executorLayout`) both are
 * constants of the layout: an access is `i32.const 0` and the field's address
 * as its offset, and the module runs on that executor alone. Under the
 * process's shared layout (`sharedLayout`) the fields are offsets from two
 * bases each instance is given as immutable globals, `stateBase` and
 * `tablesBase`: the bytes of a translation are then the same for every
 * executor of the process, so a region is translated, stored and compiled once
 * and every executor instantiates it over its own state.
 *
 * An access that adds a computed index to a field's offset -- a slot of the
 * entry hash, a frame of the call stack -- moves the computed address to the
 * executor's (`intoTables`, `intoState`); under one executor's layout that is
 * nothing at all, and its bytes are what they were.
 *
 * Under a placed layout (`placedLayout`) the process's range is at 0 as the code is
 * made, and every address in it is written as one the loader moves to where the range
 * lies (`Placed`): the bases above, and the process's tables, whose addresses translated
 * code takes from here alone.
 */

import { ValType } from '../wasm/encoder.js';
import * as at from '../runtime/layout.js';

/** i32.add. */
const I32_ADD = 0x6a;

/**
 * @typedef {{ stateBase?: number, tablesBase?: number, moved?: boolean }} Bases
 *     the globals' indices, absent under a layout of one executor's own; placed: that
 *     layout's range is moved as its module is loaded
 * @typedef {import('../wasm/encoder.js').Body} Body
 * @typedef {import('../wasm/encoder.js').Placed} Placed
 * @typedef {import('../../../core/src/layers/cpu/engine.js').StateLayout} StateLayout
 */

/** The start of a placed layout's range, wherever it lies. @type {Placed} */
const RANGE = Object.freeze({ place: 0 });

/**
 * An address of a process's range as translated code writes it: one the loader moves
 * under a placed layout.
 *
 * @param {{ placed?: boolean }} layout @param {number} address
 * @returns {number | Placed}
 */
const inRange = (layout, address)=>(layout.placed === true ? { place: address } : address);

/**
 * An address `by` bytes past another, moved as it is.
 *
 * @param {number | Placed} address @param {number} by
 * @returns {number | Placed}
 */
export const offsetPast = (address, by)=>(typeof address === 'number' ? address + by
    : { place: address.place + by });

/** The page flags (`pageFlagsAt`). @param {StateLayout} layout */
export const pageFlagsAt = layout=>inRange(layout, at.pageFlagsAt(layout));

/** The frame table (`mmuAt`). @param {StateLayout} layout */
export const mmuAt = layout=>inRange(layout, at.mmuAt(layout));

/** The code granules (`codeRangesAt`). @param {StateLayout} layout */
export const codeRangesAt = layout=>inRange(layout, at.codeRangesAt(layout));

/** The entered bytes (`usedAt`). @param {StateLayout} layout */
export const usedAt = layout=>inRange(layout, at.usedAt(layout));

/** The process's lock word, where it has several executors. @param {StateLayout} layout */
export const lockWordAt = layout=>(layout.lockWord === undefined ? undefined
    : inRange(layout, layout.lockWord));

/**
 * The two globals, imported under the shared layout; none otherwise. Called
 * before the module defines a global of its own.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {{ shared?: boolean, placed?: boolean }} layout
 * @returns {Bases}
 */
export function importBases(m, layout){
    if (layout.shared !== true)
    {
        return layout.placed === true ? { moved: true } : {};
    }
    return {
        stateBase: m.importGlobal('env', 'stateBase', ValType.i32, false),
        tablesBase: m.importGlobal('env', 'tablesBase', ValType.i32, false),
    };
}

/**
 * The address a state field's offset is taken from: 0, or the instance's state base.
 *
 * @param {Bases} bases @param {Body} b
 */
export const atState = (bases, b)=>(bases.stateBase === undefined
    ? b.i32const(bases.moved === true ? RANGE : 0) : b.globalGet(bases.stateBase));

/**
 * The address a table's offset is taken from: 0, or the instance's tables.
 *
 * @param {Bases} bases @param {Body} b
 */
export const atTables = (bases, b)=>(bases.tablesBase === undefined
    ? b.i32const(bases.moved === true ? RANGE : 0) : b.globalGet(bases.tablesBase));

/**
 * An address computed from a table's offset, on the stack, moved to the
 * instance's tables: nothing under one executor's layout.
 *
 * @param {Bases} bases @param {Body} b
 */
export const intoTables = (bases, b)=>(bases.tablesBase !== undefined
    ? b.globalGet(bases.tablesBase).op(I32_ADD)
    : bases.moved === true ? b.i32const(RANGE).op(I32_ADD) : b);

/**
 * The same for an address computed from a state field's offset.
 *
 * @param {Bases} bases @param {Body} b
 */
export const intoState = (bases, b)=>(bases.stateBase !== undefined
    ? b.globalGet(bases.stateBase).op(I32_ADD)
    : bases.moved === true ? b.i32const(RANGE).op(I32_ADD) : b);
