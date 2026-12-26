/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** undo-helper - the function of a module that keeps an undo log. */

import { Body } from '../wasm/encoder.js';
import { ValType } from '../wasm/types.js';
import { Tables } from '../runtime/layout.js';
import { I32 } from './flags.js';
import { mmuAt } from './bases.js';
import { FRAME_ENTRY_BITS } from '@bottlify/cellar';

/**
 * The undo helper a differential module carries: `(address, size)` appends
 * an entry of the address, the size and the sixteen bytes at the address to
 * the ring at `layout.tables + Tables.UNDO_RING`, counting in `UNDO_HEAD`.
 * Sixteen bytes are read whatever the size: the ring's reader uses `size`,
 * and the bytes past a store at the very end of RAM are the tables.
 *
 * @param {import('../wasm/encoder.js').ModuleBuilder} m
 * @param {import('../../../core/src/layers/cpu/engine.js').StateLayout} layout
 * @returns {number} the function index
 */
export function addUndoHelper(m, layout){
    if (layout.shared === true)
    {
        // A differential build's, on one executor: its ring is that one's tables.
        throw new Error('emit: the undo log is under one executor\'s layout, not the shared one');
    }
    if (layout.address === 'i64')
    {
        // A differential build's diagnostic: its ring keeps 32-bit places.
        throw new Error('emit: the undo log is a memory32\'s');
    }
    const type = m.type({ params: [ValType.i32, ValType.i32], results: [] });
    const head = layout.tables + Tables.UNDO_HEAD;
    const ring = layout.tables + Tables.UNDO_RING;
    // locals: 0 address, 1 size, 2 slot
    const body = new Body();
    body.i32const(0).loadAt('i32', head)
        .i32const(Tables.UNDO_ENTRIES - 1).op(I32.and)
        .i32const(Tables.UNDO_ENTRY).op(0x6c).localSet(2);
    body.localGet(2).localGet(0).storeAt('i32', ring);
    body.localGet(2).localGet(1).storeAt('i32', ring + 4);
    // Each half of the old bytes where its frame lies (`roadmap/mmu.md`).
    /** @param {number} at */
    const placed = at=>{
        body.localGet(0);
        if (at !== 0)
        {
            body.i32const(at).op(I32.add);
        }
        body.localTee(1).localGet(1).i32const(16).op(I32.shrU).i32const(2).op(I32.shl)
            .loadAt('i32', mmuAt(layout)).i32const(~FRAME_ENTRY_BITS).op(I32.and)
            .op(I32.add);
    };
    body.localGet(2);
    placed(0);
    body.load('i64', { offset: layout.ramBase, align: 0 }).storeAt('i64', ring + 8);
    body.localGet(2);
    placed(8);
    body.load('i64', { offset: layout.ramBase, align: 0 }).storeAt('i64', ring + 16);
    body.i32const(0).i32const(0).loadAt('i32', head).i32const(1).op(I32.add)
        .storeAt('i32', head);
    return m.function(type, [ValType.i32], body);
}
