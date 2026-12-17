/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { guestBytesEqual } from '../../../system/port.js';

/**
 * Tells whoever shows the frame what a Direct3D device holds as its cursor:
 * the bitmap read out of the surface's own bytes, in the order they lie, and
 * the hot spot -- but only when any of it changed. A program sets its cursor
 * every frame or every time it shows it, and each telling is a read of the
 * surface and a crossing of the port; the same picture told a
 * few thousand times a second is a load the taker cannot see through.
 *
 * @param {(cursor: { width: number, height: number, hotSpot: { x: number, y: number },
 *     bgra: Uint8Array, shown: boolean }) => void} cursor
 * @param {import('../../../system/port.js').Port} guest
 * @returns {(device: { GetCursor: () => { surface: any, hotSpot: { x: number, y: number },
 *     shown: boolean } }) => void}
 */
export function createCursorTeller(cursor, guest){
    /** @type {{ base: number, x: number, y: number, shown: boolean, width: number, bytes: Uint8Array } | null} */
    let told = null;
    return device=>{
        const held = device.GetCursor();
        if (!held.surface)
        {
            return;
        }
        /** @type {{ desc?: any }} */
        const out = {};
        held.surface.GetDesc(out);
        // Both devices accept only A8R8G8B8. The notification and the
        // comparison share one immutable bitmap, independent of the surface.
        const { Width: width, Height: height } = out.desc;
        const length = width * height * 4;
        const base = held.surface.base;
        const same = told && told.base === base && told.bytes.length === length
            && guestBytesEqual(guest.foldBytes, base, told.bytes) ? told : null;
        if (same && same.width === width && same.x === held.hotSpot.x && same.y === held.hotSpot.y
            && same.shown === held.shown)
        {
            return;
        }
        const bytes = same?.bytes ?? guest.snapshot(base, length, new Uint8Array(length));
        told = { base, x: held.hotSpot.x, y: held.hotSpot.y, shown: held.shown, width, bytes };
        cursor({
            width, height,
            hotSpot: { ...held.hotSpot },
            bgra: bytes,
            shown: held.shown,
        });
    };
}
