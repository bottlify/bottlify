/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A recorded stretch of a run (`tools/run/game.mjs --stretch`) without the memory its program
 * never looks at, compressed: most of a game's memory is textures and sounds of elsewhere.
 *
 *     node tools/translator/stretch-trim.mjs FILE OUT.zst
 *
 * It plays the record held to its own sums, then with every page closed until the program meets
 * it, keeps those met, plays what is left to sum the memory anew, and plays the result held to
 * its record. The tools that play a stretch read either file.
 */

import { writeFileSync } from 'node:fs';
import { constants, zstdCompressSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { packStretch, trimStretch } from '../../modules/core/src/layers/cpu/internal/stretch.js';
import { readStretch, stretchHost } from '../lib/stretch-host.mjs';

const [file, out] = process.argv.slice(2);
if (out === undefined)
{
    console.error('usage: node tools/translator/stretch-trim.mjs FILE OUT.zst');
    process.exit(2);
}
const root = fileURLToPath(new URL('../../', import.meta.url));
const whole = readStretch(file);
// The new sums are of the memory as played: a play that went wrong would agree with itself.
const { sums } = (await stretchHost(root, whole)).play({});
if (sums === 0)
{
    console.error(`not trimmed: ${file} has no sums of the memory (game.mjs --stretch-proof N),`
        + ' and a play of it proves nothing of what the kept file would hold');
    process.exit(1);
}
/** @type {Set<number>} */
const touched = new Set();
(await stretchHost(root, whole)).play({ proof: false, touched });
const left = trimStretch(whole, touched);
(await stretchHost(root, left)).play({ proof: 'anew' });
const { crossings } = (await stretchHost(root, left)).play({});
const pieces = packStretch(left);
const packed = zstdCompressSync(Buffer.concat(pieces), { params: {
    [constants.ZSTD_c_compressionLevel]: 19, [constants.ZSTD_c_windowLog]: 27 } });
writeFileSync(out, packed);
const mb = (/** @type {number} */ bytes)=>(bytes / 1e6).toFixed(1);
console.log(`${touched.size} pages of the image met (${mb(touched.size * 4096)} MB), ${crossings
} crossings met as recorded; ${out}: ${mb(packed.length)} MB`);
