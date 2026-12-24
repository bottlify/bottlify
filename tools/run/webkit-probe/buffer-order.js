/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The drawing of buffer-order.html. A frame is a grid of cells, one costly draw a cell, each
 * reading whether it is lit from a buffer. As the frame is submitted the buffer is written dark,
 * as for a next frame, in one of the ways the engine does it; then the frame is read back. A cell
 * dark in it was drawn with bytes written after its submit.
 */

const SIDE = 16;
const CELLS = SIDE * SIDE;
const PIXELS = 32;
/** A dynamic offset's step, the least every device takes. */
const STEP = 256;
const SHADER = `
struct Cell { lit: vec4f };
@group(0) @binding(0) var<uniform> cell: Cell;
struct Out { @builtin(position) at: vec4f, @location(0) lit: f32 };
@vertex fn vs(@builtin(vertex_index) v: u32, @builtin(instance_index) i: u32,
    @location(0) fromVertices: f32) -> Out {
    let corner = vec2f(f32((v * 2u) & 2u), f32(v & 2u)) * 0.5;
    let place = vec2f(f32(i % ${SIDE}u), f32(i / ${SIDE}u));
    var out: Out;
    let p = (place + corner * 2.0) / ${SIDE}.0 * 2.0 - 1.0;
    out.at = vec4f(p.x, -p.y, 0.0, 1.0);
    out.lit = cell.lit.x * fromVertices;
    return out;
}
@fragment fn fs(in: Out) -> @location(0) vec4f {
    var x = in.at.x * 0.001;
    for (var k = 0u; k < u32(cell.lit.y); k++) { x = fract(sin(x + f32(k)) * 43758.5453); }
    return vec4f(in.lit, x * 0.01, 0.0, 1.0);
}`;

/** What is done between a frame's submit and its bytes' overwrite, or in place of it. */
const WAYS = [
    // The two that say whether the probe can answer at all.
    { name: 'CHECK written before the submit (every frame must be bad)', before: true, bad: true },
    { name: 'CHECK written once the GPU is done (none may be bad)', done: true },
    { name: 'uniforms written right after the submit' },
    { name: 'uniforms written a task after the submit', task: true },
    { name: 'uniforms written after a second submit', second: true },
    { name: 'uniforms written in 256-byte pieces', pieces: true },
    { name: 'vertices written right after the submit', vertices: true },
    { name: 'uniform buffer destroyed right after the submit', destroyed: true },
];

/** @param {number} rounds @param {(line: string) => void} say */
export async function measure(rounds, say){
    const adapter = await /** @type {any} */ (navigator).gpu?.requestAdapter();
    if (!adapter)
    {
        throw new Error('no WebGPU adapter here');
    }
    const device = await adapter.requestDevice();
    const { queue } = device;
    /** @type {string[]} */
    const refused = [];
    device.addEventListener('uncapturederror',
        (/** @type {any} */ { error })=>refused.push(error.message));
    const module = device.createShaderModule({ code: SHADER });
    const group = device.createBindGroupLayout({ entries: [{ binding: 0,
        visibility: 3, buffer: { type: 'uniform', hasDynamicOffset: true,
            minBindingSize: 16 } }] });
    const pipeline = await device.createRenderPipelineAsync({
        layout: device.createPipelineLayout({ bindGroupLayouts: [group] }),
        vertex: { module, entryPoint: 'vs', buffers: [{ arrayStride: 4, stepMode: 'instance',
            attributes: [{ shaderLocation: 0, offset: 0, format: 'float32' }] }] },
        fragment: { module, entryPoint: 'fs', targets: [{ format: 'rgba8unorm' }] } });
    const size = SIDE * PIXELS;
    const target = ()=>device.createTexture({ size: [size, size], format: 'rgba8unorm',
        usage: 0x10 | 0x01 });
    const shown = target();
    const other = target();
    const row = Math.ceil(size * 4 / 256) * 256;
    let work = 64;
    const bytes = (/** @type {number} */ lit)=>{
        const all = new Float32Array(CELLS * STEP / 4);
        for (let at = 0; at < CELLS; at++)
        {
            all[at * STEP / 4] = lit;
            all[at * STEP / 4 + 1] = work;
        }
        return all;
    };
    const uniforms = ()=>device.createBuffer({ size: CELLS * STEP, usage: 0x40 | 0x08 });
    const vertices = device.createBuffer({ size: CELLS * 4, usage: 0x20 | 0x08 });
    let buffer = uniforms();
    const draw = (/** @type {any} */ into)=>{
        const encoder = device.createCommandEncoder();
        const pass = encoder.beginRenderPass({ colorAttachments: [{ view: into.createView(),
            loadOp: 'clear', storeOp: 'store', clearValue: [0, 0, 0, 1] }] });
        const bound = device.createBindGroup({ layout: group, entries: [{ binding: 0,
            resource: { buffer, size: 16 } }] });
        pass.setPipeline(pipeline);
        pass.setVertexBuffer(0, vertices);
        for (let at = 0; at < CELLS; at++)
        {
            pass.setBindGroup(0, bound, [at * STEP]);
            pass.draw(3, 1, 0, at);
        }
        pass.end();
        queue.submit([encoder.finish()]);
    };
    const idle = ()=>queue.onSubmittedWorkDone();
    /** The cells of the frame that are dark. */
    const dark = async()=>{
        const read = device.createBuffer({ size: row * size, usage: 0x01 | 0x08 });
        const encoder = device.createCommandEncoder();
        encoder.copyTextureToBuffer({ texture: shown }, { buffer: read, bytesPerRow: row },
            [size, size]);
        queue.submit([encoder.finish()]);
        await read.mapAsync(1);
        const pixels = new Uint8Array(read.getMappedRange());
        const cells = [];
        for (let at = 0; at < CELLS; at++)
        {
            const x = (at % SIDE) * PIXELS + 2;
            const y = Math.floor(at / SIDE) * PIXELS + 2;
            if (pixels[y * row + x * 4] < 128)
            {
                cells.push(at);
            }
        }
        read.destroy();
        return cells;
    };
    // Dear enough that the GPU is still at it as the bytes are written: 40 ms a frame.
    let frameMs = 0;
    while (work < 1 << 20)
    {
        queue.writeBuffer(buffer, 0, bytes(1));
        queue.writeBuffer(vertices, 0, new Float32Array(CELLS).fill(1));
        await idle();
        const from = performance.now();
        draw(shown);
        await idle();
        frameMs = performance.now() - from;
        if (frameMs >= 40)
        {
            break;
        }
        work *= 2;
    }
    say(`  a frame of ${CELLS} draws takes the GPU ${frameMs.toFixed(0)} ms`);
    const rows = [];
    const none = new Float32Array(CELLS);
    for (const way of WAYS)
    {
        let bad = 0;
        /** @type {number[]} */
        const firsts = [];
        for (let round = 0; round < rounds; round++)
        {
            await idle();
            queue.writeBuffer(buffer, 0, bytes(1));
            queue.writeBuffer(vertices, 0, new Float32Array(CELLS).fill(1));
            const overwrite = ()=>{
                if (way.vertices)
                {
                    queue.writeBuffer(vertices, 0, none);
                    return;
                }
                const next = bytes(0);
                for (let at = 0; at < CELLS && way.pieces; at++)
                {
                    queue.writeBuffer(buffer, at * STEP, next, at * STEP / 4, STEP / 4);
                }
                if (!way.pieces)
                {
                    queue.writeBuffer(buffer, 0, next);
                }
            };
            if (way.before)
            {
                overwrite();
            }
            draw(shown);
            if (way.second)
            {
                queue.submit([device.createCommandEncoder().finish()]);
            }
            if (way.task)
            {
                await new Promise(done=>setTimeout(done));
            }
            if (way.done)
            {
                await idle();
            }
            if (way.destroyed)
            {
                buffer.destroy();
                buffer = uniforms();
            }
            else if (!way.before)
            {
                overwrite();
            }
            draw(other);
            const cells = await dark();
            if (cells.length > 0)
            {
                bad++;
                firsts.push(cells[0]);
            }
        }
        const right = way.bad ? bad === rounds : bad === 0;
        rows.push({ way: way.name, rounds, bad, firsts, right });
        say(`  ${right ? 'right' : 'WRONG'}  ${way.name}: ${bad} of ${rounds} frames bad`
            + (bad > 0 && !way.bad ? `; first dark cell of ${CELLS}: ${firsts.join(' ')}` : ''));
    }
    if (refused.length > 0)
    {
        say(`  the device refused: ${[...new Set(refused)].join('; ')}`);
    }
    device.destroy();
    return rows;
}

if (typeof document === 'undefined')
{
    globalThis.onmessage = async({ data: { rounds } })=>{
        try
        {
            postMessage({ rows: await measure(rounds, line=>postMessage({ line })) });
        }
        catch (e){
            postMessage({ failed: String(/** @type {any} */ (e)?.message ?? e) });
        }
    };
}
