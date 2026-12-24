/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a dialog's text looks as the engine draws it and in the ways it might: on 32 bits with
 * Windows' ramp, on 8 bits cut at half a coverage, and cut from glyphs laid on whole pixels
 * first, across or both ways. The engine's own font engine and ExtTextOut draw them in a real
 * browser, with its fonts; the variants live in `text-look/`, not in the engine.
 *
 *     node tools/run/text-look.mjs [--out DIR]
 *
 * Writes a PNG of each, one screen pixel a pixel and `-x4` four times as large, and prints how
 * much of each letter's ink a cut leaves: 1 is all of it.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { launch, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { toPng } from '../lib/png.mjs';
import { serveStatic } from '../lib/server.mjs';

const args = process.argv.slice(2);
const out = args.includes('--out') ? args[args.indexOf('--out') + 1] : 'text-look-out';
/** @param {string} path */
const here = path=>fileURLToPath(new URL(path, import.meta.url));
const server = await serveStatic({ sandboxDir: here('./text-look/'),
    srcDir: here('../../modules/core/src/') });
const browser = await launch();
const cdp = new CdpEndpoint(browser.browserWs);
await cdp.open();
const { sessionId } = await openPage(cdp, `http://127.0.0.1:${server.port}/sandbox/index.html`);
/** @type {any} */
let result = null;
for (let look = 0; look < 240 && !result; look++)
{
    await new Promise(done=>setTimeout(done, 500));
    const answer = await cdp.send('Runtime.evaluate',
        { expression: 'JSON.stringify(globalThis.__result ?? null)', returnByValue: true },
        sessionId);
    result = JSON.parse(answer.result.value ?? 'null');
}
await shutdown(browser);
await server.close();
if (!result)
{
    console.error('text-look: the page gave no answer');
    process.exit(1);
}

/** Each pixel four by four. @param {Buffer} pixels @param {number} width @param {number} height */
const enlarged = (pixels, width, height)=>{
    const large = Buffer.alloc(pixels.length * 16);
    for (let y = 0; y < height * 4; y++)
    {
        for (let x = 0; x < width * 4; x++)
        {
            pixels.copy(large, (y * width * 4 + x) * 4, ((y >> 2) * width + (x >> 2)) * 4,
                ((y >> 2) * width + (x >> 2)) * 4 + 4);
        }
    }
    return large;
};
mkdirSync(out, { recursive: true });
const { width, height } = result;
for (const { name, bgra } of result.pictures)
{
    const pixels = Buffer.from(bgra, 'base64');
    writeFileSync(join(out, `${name}.png`), toPng(width, height, pixels,
        { order: 'bgra', alpha: false }));
    writeFileSync(join(out, `${name}-x4.png`), toPng(width * 4, height * 4,
        enlarged(pixels, width, height), { order: 'bgra', alpha: false }));
}
console.log(`pictures in ${out}: ${result.pictures.map((/** @type {any} */ one)=>one.name)
    .join(', ')}`);
console.log('ink left of each letter, lowest and median, letters with less than half:');
for (const { font, letters } of result.left)
{
    for (const way of ['cut', 'across', 'both'])
    {
        const sorted = [...letters].sort((a, b)=>a[way] - b[way]);
        console.log(`${font.padEnd(22)} ${way.padEnd(7)} ${sorted[0][way].toFixed(2)} (${
            sorted[0].letter}) ${sorted[sorted.length >> 1][way].toFixed(2)}  ${sorted
            .filter(one=>one[way] < 0.5).map(one=>one.letter).join('') || '-'}`);
    }
}
