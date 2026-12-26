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
 * made, and every address in it is its offset from where the range lies, which the
 * instance is given as its first global (`Placed`): the bases above, and the process's
 * tables, whose addresses translated code takes from here alone.
 */

import { RANGE_IMPORT } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import * as at from '../runtime/layout.js';

/** i32.add. */
const I32_ADD = 0x6a;

/**
 * @typedef {{ stateBase?: number, tablesBase?: number, moved?: boolean }} Bases
 *     the globals' indices, absent under a layout of one executor's own; moved: that
 *     layout's state and tables lie in the process's range, wherever it lies
 * @typedef {import('../wasm/encoder.js').Body} Body
 * @typedef {import('../wasm/encoder.js').Placed} Placed
 * @typedef {import('../../../core/src/layers/cpu/engine.js').StateLayout} StateLayout
 */

/** The start of a placed layout's range, wherever it lies. @type {Placed} */
const RANGE = Object.freeze({ place: 0 });

/**
 * An address of a process's range as translated code writes it: from where the range
 * lies under a placed layout.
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

/**
 * The memarg offset of an access at `address` past the i32 on the stack: under a placed
 * layout the range's place is added to that i32 first, as a store or an atomic, whose value
 * lies over the address, cannot have it added by its own `offset`.
 *
 * @param {Body} b @param {number | Placed} address
 */
export const intoRange = (b, address)=>{
    if (typeof address === 'number')
    {
        return address;
    }
    b.addRange();
    return address.place;
};

/**
 * The memarg offset of an access at a fixed `address`, its base pushed: under a placed
 * layout the range's place, the address the offset, so no add is made.
 *
 * @param {Body} b @param {number | Placed} address
 */
export const baseOf = (b, address)=>{
    if (typeof address === 'number')
    {
        b.i32const(address);
        return 0;
    }
    b.rangeAt();
    return address.place;
};

/** The page flags (`pageFlagsAt`). @param {StateLayout} layout */
export const pageFlagsAt = layout=>inRange(layout, at.pageFlagsAt(layout));

/** The frame table (`mmuAt`). @param {StateLayout} layout */
export const mmuAt = layout=>inRange(layout, at.mmuAt(layout));

/** The code granules (`codeRangesAt`). @param {StateLayout} layout */
export const codeRangesAt = layout=>inRange(layout, at.codeRangesAt(layout));

/** A space's span of stores into code (`spaceLayout`), none elsewhere. @param {StateLayout} layout */
export const staleSpanAt = layout=>(layout.staleSpan === undefined ? undefined
    : inRange(layout, layout.staleSpan));

/**
 * The memarg offset of an access at a fixed `address`, its base pushed: 0, or under a
 * placed layout the range's place.
 *
 * @param {Body} b @param {number | Placed} address
 */
export const fixedAt = (b, address)=>{
    if (typeof address === 'number')
    {
        b.i32const(0);
        return address;
    }
    b.rangeAt();
    return address.place;
};

/** The entered bytes (`usedAt`). @param {StateLayout} layout */
export const usedAt = layout=>inRange(layout, at.usedAt(layout));

/** The process's lock word, where it has several executors. @param {StateLayout} layout */
export const lockWordAt = layout=>(layout.lockWord === undefined ? undefined
    : inRange(layout, layout.lockWord));

/**
 * The two globals, imported under the shared layout; none otherwise. Under a placed
 * layout where its range lies comes first (`RANGE_GLOBAL`). Called before the module
 * imports or defines any other global.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {{ shared?: boolean, placed?: boolean, address?: 'i32' | 'i64' }} layout
 * @returns {Bases}
 */
export function importBases(m, layout){
    if (layout.placed === true)
    {
        // A memory64's range may lie past 4 GiB (`Body.memory64`).
        m.importGlobal(RANGE_IMPORT.module, RANGE_IMPORT.field,
            layout.address === 'i64' ? ValType.i64 : ValType.i32, false);
    }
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
    ? b.i32const(bases.moved === true ? RANGE : 0) : b.base(bases.stateBase));

/**
 * The address a table's offset is taken from: 0, or the instance's tables.
 *
 * @param {Bases} bases @param {Body} b
 */
export const atTables = (bases, b)=>(bases.tablesBase === undefined
    ? b.i32const(bases.moved === true ? RANGE : 0) : b.base(bases.tablesBase));

/**
 * An address computed from a table's offset, on the stack, moved to the
 * instance's tables: nothing under one executor's layout.
 *
 * @param {Bases} bases @param {Body} b
 */
export const intoTables = (bases, b)=>(bases.tablesBase !== undefined
    ? b.base(bases.tablesBase).op(I32_ADD)
    : bases.moved === true ? b.addRange() : b);

/**
 * The same for an address computed from a state field's offset.
 *
 * @param {Bases} bases @param {Body} b
 */
export const intoState = (bases, b)=>(bases.stateBase !== undefined
    ? b.base(bases.stateBase).op(I32_ADD)
    : bases.moved === true ? b.addRange() : b);

/**
 * A body's memory64 mode under `layout` (`Body.memory64`): null in a memory32, whose code
 * is what it was. `place` for a helper whose every address is handed it as a place.
 *
 * @param {StateLayout} layout @param {(type: number, second?: number) => number} scratch
 * @param {boolean} [place]
 */
export const memory64Of = (layout, scratch, place = false)=>(layout.address === 'i64'
    ? { ranged: layout.placed === true, scratch, place } : null);

/**
 * Helpers append only scratch after their declared locals. A compare-exchange
 * asks for its first operand before the second, so the suffix is the index.
 * @param {StateLayout} layout @param {number[]} locals @param {number} first
 */
export function helperMemory(layout, locals, first){
    if (layout.address !== 'i64')
    {
        return null;
    }
    const start = locals.length;
    return memory64Of(layout, (type, second = 0)=>{
        for (let i = start; i < locals.length; i++)
        {
            if (locals[i] === type && second-- === 0)
            {
                return first + i;
            }
        }
        locals.push(type);
        return first + locals.length - 1;
    });
}

/** The type of a frame's delta a module holds: a memory64's i64. @param {StateLayout} layout */
export const deltaType = layout=>(layout.entryBytes === 8 ? ValType.i64 : ValType.i32);

/**
 * The page indices of a layout's space, less one: a space's page index is kept
 * inside its flags by it (`pageIndex`).
 *
 * @param {{ space?: number }} layout
 */
export const spacePagesMask = layout=>(layout.space ?? 2 ** 32) / 4096 - 1;
