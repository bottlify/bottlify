/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A face of two glyphs, 1000 units to the em: a square from (0, 0) to
 * (1000, 1000), and a composite that is the square moved 2000 units right.
 */
export function glyphTables(){
    const square = new DataView(new ArrayBuffer(10 + 2 + 2 + 4 + 16));
    square.setInt16(0, 1);
    square.setInt16(2, 0);
    square.setInt16(4, 0);
    square.setInt16(6, 1000);
    square.setInt16(8, 1000);
    square.setUint16(10, 3); // the one contour ends at point 3
    square.setUint16(12, 0); // no instructions
    [0, 1, 2, 3].forEach(i=>square.setUint8(14 + i, 0x01)); // on curve, coordinates as words
    // x deltas: 0, +1000, 0, -1000; y deltas: 0, 0, +1000, 0
    [0, 1000, 0, -1000].forEach((dx, i)=>square.setInt16(18 + i * 2, dx));
    [0, 0, 1000, 0].forEach((dy, i)=>square.setInt16(26 + i * 2, dy));
    const composite = new DataView(new ArrayBuffer(10 + 8));
    composite.setInt16(0, -1);
    composite.setUint16(10, 0x0003); // ARGS_ARE_WORDS | ARGS_ARE_XY
    composite.setUint16(12, 0);
    composite.setInt16(14, 2000);
    composite.setInt16(16, 0);
    const glyf = new Uint8Array(square.byteLength + composite.byteLength);
    glyf.set(new Uint8Array(square.buffer), 0);
    glyf.set(new Uint8Array(composite.buffer), square.byteLength);
    const loca = new DataView(new ArrayBuffer(12));
    loca.setUint32(0, 0);
    loca.setUint32(4, square.byteLength);
    loca.setUint32(8, glyf.length);
    const head = new DataView(new ArrayBuffer(54));
    head.setUint16(18, 1000);
    head.setInt16(50, 1); // long offsets
    const maxp = new DataView(new ArrayBuffer(6));
    maxp.setUint16(4, 2);
    return new Map([['glyf', glyf], ['loca', new Uint8Array(loca.buffer)],
        ['head', new Uint8Array(head.buffer)], ['maxp', new Uint8Array(maxp.buffer)]]);
}
