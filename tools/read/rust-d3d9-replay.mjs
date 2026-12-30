/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Check a local D3D9 graphics capture with the Rust worker on the test device.
 * node tools/read/rust-d3d9-replay.mjs FILE.gz [directory-with-adapter-and-wasm]
 * Requires Node with module.registerHooks. This checks command execution, not GPU speed.
 */
import { createReadStream } from 'node:fs';
import { registerHooks } from 'node:module';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createGunzip } from 'node:zlib';
import { liveHooks } from '../run/rust-d3d9-live.mjs';
import { playCapture } from './graphics-play.mjs';
import { captureRecords, capturedBatches, CAPTURE }
    from '../../modules/core/src/layers/graphics/remote/capture.js';

const [, , file, directory] = process.argv;
if (!file)
{
    throw new Error('Expected the path of a D3D9 capture');
}
const graphics = new URL('../../modules/core/src/layers/graphics/', import.meta.url);
const core = directory ? pathToFileURL(resolve(directory) + '/') : new URL('d3d9-core/', graphics);
Object.assign(globalThis, {
    GPUTextureUsage: { COPY_SRC: 1, COPY_DST: 2, TEXTURE_BINDING: 4, RENDER_ATTACHMENT: 16 },
    GPUBufferUsage: { MAP_READ: 1, COPY_SRC: 4, COPY_DST: 8, INDEX: 16, VERTEX: 32, UNIFORM: 64,
        QUERY_RESOLVE: 512 },
    GPUMapMode: { READ: 1 },
    GPUShaderStage: { VERTEX: 1, FRAGMENT: 2 },
});
const routes = new Set(['remote/plays-d3d.js', 'remote/worker.js', 'd3d9/device.js',
    'd3d9/shader.js', 'd3d9-core/live/entry.mjs'].map(name=>new URL(name, graphics).href));
let presented = 0;
const report = Symbol.for('bottlify.d3d9.replay.report');
const tally = { batches: 0, records: 0, bytes: 0, direct: 0, comUpdates: 0 };
/** @param {number} n @param {number} bytes @param {any} direct @param {number} updates */
function audit(n, bytes, direct, updates){
    tally.comUpdates += updates;
    if (direct)
    {
        tally.direct += n;
        return;
    }
    tally.batches++;
    tally.records += n;
    tally.bytes += bytes;
}
/** @type {any} */ (globalThis)[report] = (/** @type {any} */ status)=>{
    if (status.error || status.presents === 1 || status.presents%500 === 0)
    {
        console.error(JSON.stringify(status));
    }
    if (!status.error)
    {
        presented++;
    }
};
/** @type {any} */ (globalThis)[report].audit = audit;
const hooks = registerHooks({
    load(url, context, next){
        /** @type {any} */
        const result = next(url, context);
        if (!routes.has(url))
        {
            return result;
        }
        let source = liveHooks.script(new URL(url).pathname, result.source.toString());
        if (url.endsWith('/live/entry.mjs'))
        {
            source = [
                "import { readFileSync } from 'node:fs';",
                "import { playRust } from './root.mjs';",
                'import { createProbeSync } from '
                    + JSON.stringify(new URL('adapter.mjs', core)) + ';',
                'const wasm = readFileSync(new URL(' + JSON.stringify(new URL('d3d9.wasm', core))
                    + '));',
                'const module = new WebAssembly.Module(wasm);',
                'const create = (d, w, h, settings)=>createProbeSync(d, module, w, h, settings);',
                "const notify = globalThis[Symbol.for('bottlify.d3d9.replay.report')];",
                'export const play = s=>playRust({ ...s, reportAll: true, audit: notify.audit },'
                    + ' create, notify);',
            ].join('\n');
        }
        if (url.endsWith('/d3d9/shader.js'))
        {
            source = "import { readFileSync } from 'node:fs';\n"
                + source.replace('WebAssembly.instantiateStreaming(fetch(binary))',
                    'WebAssembly.instantiate(readFileSync(binary))')
                    .replace(/fetch\('\/rust-bytecode-status'[\s\S]*?\.catch\(\(\)=>\{\}\);/,
                        "if (count < 0) throw Error('Rust rejected a shader');");
        }
        return { ...result, source };
    },
});
/** @param {any} name */
const load = name=>import(new URL(name, graphics).href);
const engine = Object.assign({}, ...await Promise.all(['remote/worker.js',
    'webgpu/internal/fake-device.fixture.js', 'remote/write-stamps.js',
    'remote/ring.js', 'remote/wire.js'].map(load)));

async function* batches(){
    const stream = createReadStream(file).pipe(createGunzip({ chunkSize: 1 << 20 }));
    for await (const record of capturedBatches(captureRecords(stream)))
    {
        if (record.cut || (record.kind === CAPTURE.ROOT && record.json.api !== 'd3d9'))
        {
            throw new Error('Expected complete batches of a D3D9-only capture');
        }
        yield record;
    }
}

const result = await playCapture(engine, batches(), {
    checked: true, all: true,
    async settle(turns = 2){
        for (let k = 0; k < turns; k++)
        {
            await new Promise(done=>setImmediate(done));
        }
    },
    fail(message){ throw new Error(message); },
});
hooks.deregister();
delete /** @type {any} */ (globalThis)[report];
if (!presented || presented !== result.frames.length || result.missing?.reads !== 0)
{
    throw new Error('Incomplete Rust replay ' + JSON.stringify(result.missing));
}
console.log(JSON.stringify({ ...tally, presents: result.frames.length, missing: result.missing,
    deviceDraws: result.frames.reduce((sum, frame)=>sum+frame.draws, 0) }));
