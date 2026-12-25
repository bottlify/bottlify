/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { struct, write } from '../../../system/layout.js';
import { goOn } from '../after-wait.js';

/**
 * The window a common control tells what happened: the hWndParent it was
 * made with. For a child that is its parent; for a control made as an owned
 * window -- comctl32's tests make their controls so -- the window manager
 * keeps it as the owner, and the parent is none.
 *
 * @param {{ parent?: number, owner?: number }} record
 * @returns {number}  Zero for a control that has nobody to tell.
 */
export const notifyWindow = record=>(record.parent || record.owner || 0) >>> 0;

/** commctrl.h's NMHDR: whom a notification is from, its id, and its code. */
export const NMHDR = struct([['hwndFrom', 'handle'], ['idFrom', 'ptr'], ['code', 'i32']]);

const WM_NOTIFY = 0x004e;
export const WM_NOTIFYFORMAT = 0x0055;
const NF_QUERY = 3;
export const NF_REQUERY = 4;
export const NFR_ANSI = 1;
export const NFR_UNICODE = 2;
/** The common controls' own: which spelling a control's notifications are in. */
export const CCM_SETUNICODEFORMAT = 0x2005;
export const CCM_GETUNICODEFORMAT = 0x2006;

/** @typedef {Parameters<typeof goOn>[0]} Naming */

/**
 * Whether the parent takes its notifications in Unicode: its answer to WM_NOTIFYFORMAT. A
 * control with nobody to tell is a Unicode one.
 *
 * @param {Naming & { send: import('../user32/controls.js').ControlHost['send'] }} host
 * @param {{ hwnd: number, parent?: number, owner?: number }} record @param {unknown} thread
 * @returns {boolean | Promise<boolean>}
 */
export function notifiesWide(host, record, thread){
    const to = notifyWindow(record);
    return to === 0 ? true
        : goOn(host, host.send(to, WM_NOTIFYFORMAT, record.hwnd, NF_QUERY, thread),
            answer=>answer === NFR_UNICODE);
}

/**
 * Tells `to` with WM_NOTIFY: `size` bytes in guest memory, zeroed, that
 * start with the control's NMHDR at the process's width and that `fill`
 * fills, there while it is answered and handed to `read` before they go.
 * Nothing is sent, and 0 answered, with nobody to tell or no memory.
 *
 * @param {Naming & { guest: import('../common/guest.js').Guest,
 *     allocate?: (size: number) => number, release?: (address: number) => void,
 *     send: import('../user32/controls.js').ControlHost['send'] }} host
 * @param {{ hwnd: number, id: number }} record @param {number} to
 * @param {number} code @param {number} size @param {unknown} thread
 * @param {(block: number) => void} [fill]
 * @param {(block: number, answer: number) => any} [read]  What it returns is the answer, if
 *     it returns anything.
 * @returns {number | Promise<number>}
 */
export function sendNotify(host, record, to, code, size, thread, fill, read){
    const { guest } = host;
    const block = to !== 0 ? host.allocate?.(size) ?? 0 : 0;
    if (block === 0)
    {
        return 0;
    }
    const header = NMHDR.at(guest.pointerSize);
    guest.fill(block, 0, size);
    write(guest, block, header, 'hwndFrom', record.hwnd);
    write(guest, block, header, 'idFrom', record.id);
    write(guest, block, header, 'code', code);
    fill?.(block);
    return goOn(host, host.send(to, WM_NOTIFY, record.id, block, thread), answer=>{
        const told = read?.(block, answer);
        host.release?.(block);
        return told ?? answer;
    });
}
