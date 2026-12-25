/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { appendFileSync, writeFileSync } from 'node:fs';
import { constants, gzipSync } from 'node:zlib';

/**
 * A gzip file written a piece at a time, each a gzip member of its own: read as one stream,
 * and whole up to its last piece however the run that wrote it ended. It begins empty.
 *
 * @param {string} file
 * @returns {(piece: Uint8Array) => void}
 */
export function pieceFile(file){
    writeFileSync(file, '');
    // The program waits meanwhile, so the fastest level: a capture is mostly texels.
    return piece=>appendFileSync(file, gzipSync(piece, { level: constants.Z_BEST_SPEED }));
}
