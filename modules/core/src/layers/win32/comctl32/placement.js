/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Where a common control puts itself along an edge of its parent, by the CCS_* styles every
 * one of them takes.
 */

export const CCS_TOP = 0x0001;
export const CCS_NOMOVEY = 0x0002;
const CCS_BOTTOM = 0x0003;
export const CCS_NORESIZE = 0x0004;
export const CCS_NOPARENTALIGN = 0x0008;
export const CCS_NODIVIDER = 0x0040;
export const CCS_VERT = 0x0080;
const WS_BORDER = 0x00800000;

/** The two pixels of a bar's divider, with none asked away. @param {{ style: number }} record */
export const dividerOf = record=>((record.style & (CCS_NODIVIDER | WS_BORDER)) === 0 ? 2 : 0);

/**
 * A bar's place for a client area `thickness` across: as long as its parent along the edge,
 * `inset` from a top or left one. CCS_NOPARENTALIGN keeps its corner and length, CCS_NOMOVEY its
 * place across. Null where it stays as it is: CCS_NORESIZE, or no parent.
 *
 * @param {Pick<import('../user32/controls.js').ControlHost, 'live' | 'clientSize'>} host
 * @param {any} record @param {number} thickness @param {number} inset
 * @returns {{ x: number, y: number, width: number, height: number } | null}
 */
export function placeAlong(host, record, thickness, inset){
    const vertical = (record.style & CCS_VERT) !== 0;
    const parent = record.parent ? host.live(record.parent) : null;
    if ((record.style & CCS_NORESIZE) !== 0 || !parent)
    {
        return null;
    }
    const client = host.clientSize(record);
    const frame = { width: record.width - client.width, height: record.height - client.height };
    if ((record.style & CCS_NOPARENTALIGN) !== 0)
    {
        return { x: record.x, y: record.y,
            width: vertical ? thickness + frame.width : record.width,
            height: vertical ? record.height : thickness + frame.height };
    }
    const room = host.clientSize(parent);
    const align = record.style & 0x3;
    if (vertical)
    {
        const width = thickness + frame.width;
        const x = align === CCS_NOMOVEY ? record.x
            : align === CCS_BOTTOM ? room.width - width : inset;
        return { x, y: -frame.height / 2, width, height: room.height + frame.height };
    }
    const height = thickness + frame.height;
    const y = align === CCS_NOMOVEY ? record.y
        : align === CCS_BOTTOM ? room.height - height : inset;
    return { x: -frame.width / 2, y, width: room.width + frame.width, height };
}
