/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The streams the guest reads by itself (`inguest-streams.js`): a row for each of the first
 * descriptors, lent once the host is done with a stream and taken back, its place and what was
 * ungot with it, before the host does anything else with it. A stream keeps what it read ahead
 * though another writes the file, as Windows' does, until it seeks; the file's change word says
 * whether a seek may keep it.
 */

import {
    BASE_HIGH, BASE_LOW, BYTES_AT, CHANGE_AT, CHANGE_WAS, GENERATION, HOST, LENGTH, OWNER, PLACE,
    READERS, ROWS, ROW_BYTES, SIZE_HIGH, SIZE_LOW, TEXT, UNGOT,
} from './inguest-streams.js';
import { CHANGE_KINDS } from '../../../system/change-kinds.js';

/** A stream and a descriptor as far as a row goes by them (`stdio.js`, `io.js`).
 * @typedef {{ record: number, pushback: number[] }} Stream
 * @typedef {{ node: any, text: boolean, position: number, window: { at: number } | null,
 *     ahead: { offset: number, count: number } | null, kind: number, named: number,
 *     was: number, row: number }} Descriptor */

/**
 * @typedef {Object} StreamRowsHost
 * @property {import('../common/guest.js').Guest} guest
 * @property {(bytes: number) => number} allocate
 * @property {(address: number, expected: number, value: number) => number} compareExchange
 * @property {() => import('../kernel32/file-rows.js').Changes | null} changes  the volume's change
 *     words in the process's memory; null where it has none, and no row is lent
 * @property {{ sizeOf?: (node: any) => number | undefined, changeKind?: (node: any) => number,
 *     hasWritableView?: (node: any) => boolean }} files
 */

/** @param {StreamRowsHost} host */
export function createStreamRows({ guest, allocate, compareExchange, changes, files }){
    /** Where the rows are, 0 where there is no room, or null before they are asked for.
     * @type {number | null} */
    let rows = null;
    /** The stream and the descriptor each row is lent for.
     * @type {({ stream: Stream, descriptor: Descriptor } | null)[]} */
    const lent = [];
    /** Whether rows are lent at all: for the gate's other arm. */
    let on = true;

    const table = ()=>{
        if (rows === null)
        {
            const at = changes() === null ? 0 : allocate(ROWS * ROW_BYTES + 8);
            // The pair is exchanged at an address of whole eights; the code holds it as a dword.
            rows = at === 0 || at + ROWS * ROW_BYTES + 8 > 2 ** 32 ? 0 : Math.ceil(at / 8) * 8;
            for (let fd = rows === 0 ? ROWS : 0; fd < ROWS; fd++)
            {
                guest.fill(rows + fd * ROW_BYTES, 0, ROW_BYTES);
                guest.set32(rows + fd * ROW_BYTES + GENERATION, HOST);
                lent[fd] = null;
            }
        }
        return rows;
    };
    /** What the file's change word is now and where. @param {number} row @param {Descriptor} of */
    const lookAt = (row, of)=>{
        const { words, at } = /** @type {import('../kernel32/file-rows.js').Changes} */ (changes());
        guest.set32(row + CHANGE_AT, at + of.kind * 4);
        guest.set32(row + CHANGE_WAS, of.was);
        return Atomics.load(words, of.kind) === of.was;
    };
    return {
        /** Where the rows are, 0 for nowhere. */
        table,
        /** @param {boolean} wanted */
        turn(wanted){
            on = wanted;
        },
        /** The change word of a descriptor's file, before its bytes are read. @param {Descriptor} of */
        looked(of){
            const held = changes();
            if (held !== null)
            {
                const names = Atomics.load(held.words, CHANGE_KINDS);
                if (of.kind < 0 || of.named !== names)
                {
                    // By another name it may be kept elsewhere; a pipe has no word, below zero.
                    of.named = names;
                    of.kind = files.changeKind?.(of.node) ?? -1;
                }
                of.was = of.kind < 0 ? 0 : Atomics.load(held.words, of.kind);
            }
        },
        /** Whether the file may be another than it was as its bytes were read, or nothing tells.
         * @param {Descriptor} of */
        changed(of){
            const held = changes();
            return held === null || of.kind < 0
                || Atomics.load(held.words, CHANGE_KINDS) !== of.named
                || Atomics.load(held.words, of.kind) !== of.was;
        },
        /** Whether a call in the guest is copying out of a descriptor's window yet, in which
         * nothing is written meanwhile. @param {Descriptor} of */
        isRead: of=>of.row !== 0 && guest.u32(of.row + READERS) !== 0,
        /** The stream is the host's again: its place, and what was ungot. @param {number} fd */
        take(fd){
            const held = lent[fd];
            if (!held)
            {
                return;
            }
            lent[fd] = null;
            const row = /** @type {number} */ (rows) + fd * ROW_BYTES;
            const generation = guest.u32(row + GENERATION);
            // No guest changes it: an exchange under way there finds it another and fails.
            compareExchange(row + GENERATION, generation, (generation | HOST) >>> 0);
            const place = guest.i32(row + PLACE);
            const ungot = guest.u32(row + UNGOT);
            const base = guest.u32(row + BASE_LOW) + guest.u32(row + BASE_HIGH) * 2 ** 32;
            const isUngot = ungot !== 0 && ungot > place;
            held.descriptor.position = base + (isUngot ? ungot : place);
            const window = guest.ptr(row + BYTES_AT);
            for (let at = isUngot ? ungot - 1 : -Infinity; at >= place; at--)
            {
                held.stream.pushback.push(guest.u8(window + at));
            }
        },
        /**
         * The stream is the guest's until it is taken. What was ungot goes with it where it is
         * what the window has there. Answers why not, or an empty text.
         *
         * @param {number} fd @param {Stream} stream @param {Descriptor} descriptor
         */
        lend(fd, stream, descriptor){
            const at = on && fd < ROWS ? table() : 0;
            if (at === 0)
            {
                return 'no row';
            }
            if (files.hasWritableView?.(descriptor.node))
            {
                return 'a view writes the file';
            }
            const row = at + fd * ROW_BYTES;
            if (descriptor.row === 0)
            {
                descriptor.row = row;
                guest.set32(row + READERS, 0);
            }
            const size = files.sizeOf?.(descriptor.node);
            const { ahead, window, position } = descriptor;
            const base = ahead && window ? ahead.offset : position;
            const length = ahead && window ? ahead.count : 0;
            const ungot = stream.pushback.length;
            const place = position - base - ungot;
            if (size === undefined || Math.abs(position - base) >= 2 ** 31)
            {
                return 'past the window';
            }
            if (ungot > 0 && (place < 0 || place + ungot > length))
            {
                return 'bytes given back';
            }
            for (let k = 0; k < ungot; k++)
            {
                if (guest.u8(/** @type {{ at: number }} */ (window).at + place + k)
                    !== stream.pushback[ungot - 1 - k])
                {
                    return 'bytes given back';
                }
            }
            length === 0 && this.looked(descriptor);
            if (descriptor.kind < 0)
            {
                return 'nothing tells of its changes';
            }
            if (!lookAt(row, descriptor))
            {
                // A seek is the host's then, and what is read on is as it was.
                guest.set32(row + CHANGE_WAS, ~0);
            }
            stream.pushback.length = 0;
            guest.set32(row + PLACE, place);
            guest.set32(row + BASE_LOW, base >>> 0);
            guest.set32(row + BASE_HIGH, Math.floor(base / 2 ** 32));
            guest.set32(row + LENGTH, length);
            guest.set32(row + UNGOT, ungot === 0 ? 0 : place + ungot);
            guest.set32(row + SIZE_LOW, size >>> 0);
            guest.set32(row + SIZE_HIGH, Math.floor(size / 2 ** 32));
            guest.setPtr(row + OWNER, stream.record);
            guest.setPtr(row + BYTES_AT, window?.at ?? 0);
            guest.set32(row + TEXT, descriptor.text ? 1 : 0);
            lent[fd] = { stream, descriptor };
            const generation = guest.u32(row + GENERATION);
            // Last, by a locked exchange: whoever reads it even reads the rest as it is now.
            compareExchange(row + GENERATION, generation, (generation + 1) >>> 0);
            return '';
        },
    };
}

/** @typedef {ReturnType<typeof createStreamRows>} StreamRows */
