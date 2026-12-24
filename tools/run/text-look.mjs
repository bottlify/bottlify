/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * How a dialog's text looks as the engine draws it, in a real browser with its fonts: `32`
 * smoothed on 32 bits and `8` unsmoothed on 8 bits, each glyph laid on whole pixels where that
 * leaves fewer partly covered. Beside them `32-browser` and `8-cut`, each glyph where the browser
 * draws it, and `32-both`, the browser's and the engine's in alternate rows.
 *
 *     node tools/run/text-look.mjs [--out DIR]
 *
 * Writes a PNG of each, one screen pixel a pixel and `-x4` four times as large, and prints the
 * faces the browser used and how much of each letter's ink is left unsmoothed: 1 is all of it.
 * Ends with 1 where the engine's own keep less than half of any letter, which makes it a gate.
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
/** The faces the browser drew each font with. @type {string[]} */
const faces = [];
if (result)
{
    const ask = (/** @type {string} */ method, params = {})=>cdp.send(method, params, sessionId);
    await ask('DOM.enable');
    await ask('CSS.enable');
    const { root } = await ask('DOM.getDocument');
    for (const nodeId of (await ask('DOM.querySelectorAll', { nodeId: root.nodeId,
        selector: 'p' })).nodeIds)
    {
        const { attributes } = await ask('DOM.getAttributes', { nodeId });
        const { fonts } = await ask('CSS.getPlatformFontsForNode', { nodeId });
        faces.push(`${attributes[attributes.indexOf('title') + 1]}: ${fonts
            .map((/** @type {any} */ font)=>font.postScriptName || font.familyName).join(' and ')}`);
    }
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
for (const { name, width, height, bgra } of result.pictures)
{
    const pixels = Buffer.from(bgra, 'base64');
    writeFileSync(join(out, `${name}.png`), toPng(width, height, pixels,
        { order: 'bgra', alpha: false }));
    writeFileSync(join(out, `${name}-x4.png`), toPng(width * 4, height * 4,
        enlarged(pixels, width, height), { order: 'bgra', alpha: false }));
}
console.log(`pictures in ${out}: ${result.pictures.map((/** @type {any} */ one)=>one.name)
    .join(', ')}`);
console.log(`drawn by ${result.system}\nwith ${faces.join('; ')}`);
console.log('ink left of each letter, lowest and median, letters with less than half:');
for (const { font, letters } of result.left)
{
    for (const way of ['own', 'cut'])
    {
        const lowest = [...letters].sort((a, b)=>a[way] - b[way]);
        console.log(`${font.padEnd(22)} ${way.padEnd(7)} ${lowest[0][way].toFixed(2)} (${
            lowest[0].letter}) ${lowest[lowest.length >> 1][way].toFixed(2)}  ${lowest
            .filter(one=>one[way] < 0.5).map(one=>one.letter).join('') || '-'}`);
    }
}
/** @param {number[]} values */
const sorted = values=>[...values].sort((a, b)=>a - b);
const ratios = sorted(result.rounds);
console.log(`${result.glyphs} glyphs, ${result.moved} laid elsewhere than the browser has them;`
    + ` drawn the first time they take ${ratios[ratios.length >> 1].toFixed(1)} times what trying`
    + ` no other place does (${ratios[0].toFixed(1)} to ${ratios[ratios.length - 1].toFixed(1)})`);
const lost = result.left.flatMap((/** @type {any} */ one)=>one.letters
    .filter((/** @type {any} */ letter)=>!(letter.own >= 0.5))
    .map((/** @type {any} */ letter)=>`${letter.letter} of ${one.font}`));
if (result.left.length === 0 || lost.length > 0)
{
    console.error(`text-look: less than half its ink is left of ${lost.join(', ')
        || 'nothing measured'}`);
    process.exit(1);
}
