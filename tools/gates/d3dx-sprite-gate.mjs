#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Whether ID3DXSprite and ID3DXFont draw what they drew before a change, pixel for pixel, and leave
 * the device as they found it: the programs of `fixtures/d3dx-sprite-program.mjs` played by the
 * player page in Chrome, from this tree's build and from another's, and the browser's screenshots
 * compared.
 *
 *     node tools/gates/d3dx-sprite-gate.mjs --against DIR [--only NAME] [--out DIR] [--headed]
 *
 * DIR is a checkout with a build. On the software adapter. Exits 1 on a difference or a state not
 * brought back; the pictures are left in `--out` (`reports/`).
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { BAR, PICTURES, WIDTH, spriteProgram } from '../fixtures/d3dx-sprite-program.mjs';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { REPO_ROOT, isMain, option } from '../lib/common.mjs';
import { packBottle, refuseStaleBuild } from './player-gate.mjs';

/** SwiftShader shows a WebGPU canvas in a screenshot only so. */
const FLAGS = ['--use-webgpu-adapter=swiftshader', '--enable-features=Vulkan',
    '--use-vulkan=swiftshader', '--use-angle=swiftshader'];
const SECONDS = 90;

/** @param {number} ms */
const pause = ms=>new Promise(done=>setTimeout(done, ms));

/**
 * @param {CdpEndpoint} cdp @param {string} sessionId @param {string} expression
 * @returns {Promise<any>}
 */
async function evaluate(cdp, sessionId, expression){
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate',
        { expression, returnByValue: true, awaitPromise: true, userGesture: true }, sessionId);
    if (exceptionDetails)
    {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    return result.value;
}

/**
 * A program's picture once it stands still, as PNG in base64. Its window stands first, painted
 * and with no frame in it yet: the bar says which it is.
 *
 * @param {CdpEndpoint} cdp @param {string} url @param {(data: string) => Promise<boolean>} isFrame
 */
async function pictureOf(cdp, url, isFrame){
    const { targetId, sessionId } = await openPage(cdp, url);
    const ask = (/** @type {string} */ expression)=>evaluate(cdp, sessionId, expression);
    const status = ()=>ask('document.getElementById(\'status\')?.textContent ?? \'\'');
    const deadline = Date.now() + SECONDS * 1000;
    const late = async()=>{
        if (Date.now() > deadline)
        {
            throw new Error(`no picture within ${SECONDS} s (${await status()})`);
        }
        await pause(500);
    };
    try
    {
        while (!await ask('document.getElementById(\'start\')?.hidden === false'))
        {
            await late();
        }
        await ask('document.getElementById(\'start\').click()');
        while (!/\d+×\d+/.test(await status()))
        {
            await late();
        }
        for (let before = '';;)
        {
            await late();
            const clip = await ask(`(()=>{ const { x, y, width, height } =
                document.getElementById('screen').getBoundingClientRect();
                return { x, y, width, height, scale: 1 }; })()`);
            const { data } = await cdp.send('Page.captureScreenshot', { format: 'png', clip },
                sessionId);
            if (data === before && await isFrame(data))
            {
                return data;
            }
            before = data;
        }
    }
    finally
    {
        await cdp.send('Target.closeTarget', { targetId }).catch(()=>{});
    }
}

/**
 * Looked at in a page: where two pictures differ, how much, and each one's bar and how many
 * colours it has.
 *
 * @param {CdpEndpoint} cdp @param {string} sessionId @param {string[]} pictures
 */
const looked = (cdp, sessionId, pictures)=>evaluate(cdp, sessionId, `(async()=>{
    const images = await Promise.all(${JSON.stringify(pictures)}.map(async data=>{
        const image = await createImageBitmap(await (await fetch('data:image/png;base64,' + data))
            .blob());
        const context = new OffscreenCanvas(image.width, image.height).getContext('2d');
        context.drawImage(image, 0, 0);
        return context.getImageData(0, 0, image.width, image.height);
    }));
    const [a, b] = images;
    const at = ({ data, width }, x, y)=>data.slice((y * width + x) * 4, (y * width + x) * 4 + 3)
        .join();
    const box = [Infinity, Infinity, -1, -1];
    let differing = 0;
    let most = 0;
    for (let i = 0; i < a.width * ${BAR}; i++)
    {
        const apart = Math.max(...[0, 1, 2].map(k=>
            Math.abs(a.data[i * 4 + k] - b.data[i * 4 + k])));
        if (apart > 0)
        {
            const [x, y] = [i % a.width, Math.floor(i / a.width)];
            differing++;
            most = Math.max(most, apart);
            [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)]
                .forEach((side, k)=>{ box[k] = side; });
        }
    }
    return { sizes: images.map(({ width, height })=>width + 'x' + height), differing, most, box,
        bars: images.map(image=>at(image, 5, ${BAR} + 5)),
        colours: images.map(image=>new Set(new Uint32Array(image.data.buffer)).size) };
})()`);

/** @param {{ against: string, only?: string, out: string, headed: boolean }} options */
export async function spriteGate({ against, only, out, headed }){
    const folder = mkdtempSync(join(tmpdir(), 'sprites-'));
    const names = Object.keys(PICTURES).filter(name=>!only || name === only);
    mkdirSync(out, { recursive: true });
    /** @type {{ tree: string, server: any }[]} */
    const served = [];
    const browser = await launchWithGpu({ headed, extraFlags: FLAGS });
    const cdp = new CdpEndpoint(browser.browserWs);
    let failed = 0;
    try
    {
        await cdp.open();
        for (const name of names)
        {
            await packBottle(folder, name, spriteProgram(PICTURES[name]));
        }
        for (const tree of [REPO_ROOT, resolve(against)])
        {
            refuseStaleBuild(tree);
            const { servePlayer } = await import(
                pathToFileURL(join(tree, 'tools', 'run', 'play.mjs')).href);
            served.push({ tree, server: await servePlayer({ bundles: join(folder, 'bundles') }) });
        }
        const { sessionId } = await openPage(cdp, 'about:blank');
        const isFrame = async(/** @type {string} */ data)=>/^(0,255,0|255,0,\d+)$/.test(
            (await looked(cdp, sessionId, [data, data])).bars[0]);
        for (const name of names)
        {
            const pictures = [];
            for (const [i, { server }] of served.entries())
            {
                const data = await pictureOf(cdp,
                    `http://127.0.0.1:${server.port}/?bottle=${name}&graphics=canvas&memory=128`,
                    isFrame);
                writeFileSync(join(out, `sprite-${name}-${i === 0 ? 'now' : 'before'}.png`),
                    Buffer.from(data, 'base64'));
                pictures.push(data);
            }
            const { sizes, differing, most, box, bars, colours } = await looked(cdp, sessionId,
                pictures);
            const isDrawn = colours.every((/** @type {number} */ count)=>count > 8)
                && sizes.every((/** @type {string} */ size)=>size.startsWith(`${WIDTH}x`));
            const isRestored = bars[0] === '0,255,0';
            failed += differing > 0 || !isDrawn || !isRestored ? 1 : 0;
            const drawn = isDrawn ? '' : `not drawn (${sizes}, ${colours} colours), `;
            const apart = differing === 0 ? 'the same'
                : `${differing} pixels differ, by ${most} at most, in ${box}`;
            const [now, before] = bars.map((/** @type {string} */ bar)=>(bar === '0,255,0'
                ? 'as it was' : `changed (${bar})`));
            console.log(`${name}: ${drawn}${apart}; the device is left ${now}, before ${before}`);
        }
    }
    finally
    {
        cdp.close();
        await shutdown(browser);
        await Promise.all(served.map(({ server })=>server.close()));
        rmSync(folder, { recursive: true, force: true });
    }
    return failed;
}

if (isMain(import.meta.url))
{
    const args = process.argv.slice(2);
    const against = option(args, '--against');
    if (!against)
    {
        throw new Error('d3dx-sprite-gate: --against DIR, a checkout with a build');
    }
    process.exitCode = await spriteGate({ against, only: option(args, '--only') ?? undefined,
        out: option(args, '--out') ?? join(REPO_ROOT, 'tools', 'gates', 'reports'),
        headed: args.includes('--headed') }) === 0 ? 0 : 1;
}
