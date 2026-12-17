/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { png } from '../../media/internal/png.fixture.js';

/** Two entries backed by identical, compact PNG payloads. */
export function compactIcon(){
    const image = png({ width: 32, height: 32, depth: 8, colour: 2 },
        Array(32 * (1 + 32 * 3)).fill(0));
    const file = new Uint8Array(38 + image.length * 2);
    const view = new DataView(file.buffer);
    view.setUint16(2, 1, true);
    view.setUint16(4, 2, true);
    for (let i = 0; i < 2; i++)
    {
        file.set([32, 32], 6 + 16 * i);
        view.setUint32(14 + 16 * i, image.length, true);
        view.setUint32(18 + 16 * i, 38 + image.length * i, true);
        file.set(image, 38 + image.length * i);
    }
    return { file, image };
}
