#!/usr/bin/env node
/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Every kind of shader Direct3D 8 and 9 allow, one small shader each (`shader-kinds.fixture.js`):
 * the core in Rust takes it, a real browser compiles what it writes, and those it once refused draw
 * what the specification says, by numbers worked out by hand. A shader that is refused is a draw
 * the player does not see.
 *
 *     node tools/gates/d3d9-shader-kinds.mjs [--hardware]
 */

import { readFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { bundlePage } from '../lib/bundle-page.mjs';
import { launchWithGpu, shutdown } from '../lib/browser.mjs';
import { CdpEndpoint, openPage } from '../lib/cdp.mjs';
import { coreAlone } from '../run/d3d9-core-alone.mjs';
import { NOT_TAKEN, VERSIONS, shadersOf }
    from '../../modules/core/src/layers/graphics/d3d9-core/shader-kinds.fixture.js';

const MODULE = new URL('../../modules/core/src/layers/graphics/d3d9-core/d3d9.wasm',
    import.meta.url);

/** What the core makes of each, and the names of those it does not take. */
function translated(){
    const wasm = new WebAssembly.Module(readFileSync(MODULE));
    const gpu = Object.fromEntries(WebAssembly.Module.imports(wasm)
        .map(({ name })=>[name, ()=>{}]));
    const core = /** @type {any} */ (coreAlone(wasm, gpu).exports);
    /** @type {[string, string][]} */
    const texts = [];
    /** @type {string[]} */
    const refused = [];
    for (const [version, of] of VERSIONS)
    {
        for (const [what, tokens] of shadersOf(of))
        {
            const name = `${version} ${what}`;
            new Uint32Array(core.memory.buffer, core.token_input(), tokens.length).set(tokens);
            const size = core.compile_shader(tokens.length, 0);
            if (size > 0)
            {
                texts.push([name, new TextDecoder().decode(
                    new Uint8Array(core.memory.buffer, core.wgsl(), size))]);
            }
            size > 0 === NOT_TAKEN.has(name) && refused.push(`${name}: ${size > 0
                ? 'is taken by now: say so here' : `refused, ${size}`}`);
        }
    }
    return { texts, refused };
}

const { texts, refused } = translated();
const page = await bundlePage(new URL('./d3d9-shader-kinds-page.mjs', import.meta.url));
/** @type {Map<string, [string, string | Uint8Array]>} */
const files = new Map([['/', ['text/html', '<!doctype html><title>shader kinds</title>']],
    ['/page.js', ['text/javascript', page.outputFiles[0].contents]],
    ['/d3d9.wasm', ['application/wasm', readFileSync(MODULE)]],
    ['/texts.json', ['application/json', JSON.stringify(texts)]]]);
const server = createServer((request, response)=>{
    const [type, body] = files.get(request.url ?? '') ?? [];
    response.writeHead(type ? 200 : 404, { 'Content-Type': type ?? 'text/plain' }).end(body);
});
await new Promise(resolve=>server.listen(0, '127.0.0.1', ()=>resolve(undefined)));
const { port } = /** @type {import('node:net').AddressInfo} */ (server.address());
const browser = await launchWithGpu({ headed: false,
    hardware: process.argv.includes('--hardware') });
const cdp = new CdpEndpoint(browser.browserWs);
try
{
    await cdp.open();
    const { sessionId } = await openPage(cdp, `http://127.0.0.1:${port}/`);
    await new Promise(resolve=>setTimeout(resolve, 500));
    const { result, exceptionDetails } = await cdp.send('Runtime.evaluate', {
        expression: `import('/page.js').then(async page=>({ ...await page.run(),
            uncompiled: await page.compiled(await (await fetch('/texts.json')).json()) }))`,
        awaitPromise: true, returnByValue: true }, sessionId, 180_000);
    if (exceptionDetails)
    {
        throw new Error(exceptionDetails.exception?.description ?? exceptionDetails.text);
    }
    const { failures, drawn, uncompiled } = result.value;
    const all = [...refused, ...uncompiled, ...failures];
    all.forEach(line=>console.log(`RED  ${line}`));
    console.log(`shader kinds: ${texts.length} taken and compiled but for ${uncompiled.length}, ${
        refused.length} refused; ${drawn} drawn, ${failures.length} not as the specification says`);
    process.exitCode = all.length > 0 || drawn === 0 || texts.length === 0 ? 1 : 0;
}
finally
{
    cdp.close();
    server.close();
    await shutdown(browser);
}
