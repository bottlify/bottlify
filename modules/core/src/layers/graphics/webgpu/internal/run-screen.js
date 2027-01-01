/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { createHandOver } from './shown-bitmaps.js';
import { baseOf, compositionPlan, visibleProcess } from './compose.js';

const PRESENT = Object.freeze({ label: 'present' });

/** Milliseconds on the clock every thread of the run reads alike. */
const sharedNow = ()=>performance.timeOrigin + performance.now();

/**
 * The run's screen: each process's newest picture, the windows over it, the display's gamma
 * and the canvas. One a run, on the thread that has the canvas; what each process shows on it
 * comes from the half of the presenter beside that process (`presenter.js`).
 *
 * It is a service of the run, not of a machine: the canvas, the format it was configured in and
 * the pictures outlive the process that drew them, so a replacement draws on the same canvas and
 * the last frame of the one before stays until it has something to show.
 */

/** The format of the pictures the drawing APIs in JavaScript and the presenter make. */
export const FORMAT = 'bgra8unorm';
/** And of those with red first. */
const RED_FIRST = 'rgba8unorm';

/** @param {Uint8Array} bytes  pixels of four, the first and the third of each exchanged */
function redFirst(bytes){
    for (let at = 0; at < bytes.length; at += 4)
    {
        const first = bytes[at];
        bytes[at] = bytes[at + 2];
        bytes[at + 2] = first;
    }
}
const LAYER = { label: 'layer' };
/** Frames of a process shown from its own surface before the texture of a copy is let go of. */
export const SETTLE_SHOWN = 120;

/** `GPUTextureUsage` bits, as numbers: this file reads no global. */
const TEXTURE_USAGE = { COPY_SRC: 0x01, COPY_DST: 0x02, TEXTURE_BINDING: 0x04,
    STORAGE_BINDING: 0x08, RENDER_ATTACHMENT: 0x10 };

/** `GPUBufferUsage` and `GPUShaderStage` bits the gamma pass needs. */
const BUFFER_USAGE = { COPY_DST: 0x08, UNIFORM: 0x40 };
const FRAGMENT_STAGE = 0x2;

/** Entries per channel of a gamma ramp, as DirectX and GDI both give one. */
export const GAMMA_ENTRIES = 256;

/**
 * @typedef {Object} GammaRamp  Sixteen-bit entries, 256 to a channel.
 * @property {ArrayLike<number>} red
 * @property {ArrayLike<number>} green
 * @property {ArrayLike<number>} blue
 */

/**
 * A ramp as the present pass reads it: 256 four-float rows of red, green,
 * blue and a spare, one per eight-bit input. An entry counts by its high
 * byte, which is as much of it as an eight-bit display shows: the ramps a
 * program calls the identity -- each index times 257, or shifted up by
 * eight -- then both hand every value back unchanged.
 *
 * @param {GammaRamp} ramp
 * @returns {Float32Array}
 */
export function gammaTable(ramp){
    const table = new Float32Array(GAMMA_ENTRIES * 4);
    for (let index = 0; index < GAMMA_ENTRIES; index++)
    {
        table[index * 4] = (ramp.red[index] >>> 8) / 255;
        table[index * 4 + 1] = (ramp.green[index] >>> 8) / 255;
        table[index * 4 + 2] = (ramp.blue[index] >>> 8) / 255;
    }
    return table;
}

/** @param {GammaRamp} ramp @returns {boolean} whether every value is shown as it is */
export function isIdentityRamp(ramp){
    for (let index = 0; index < GAMMA_ENTRIES; index++)
    {
        if ((ramp.red[index] >>> 8) !== index || (ramp.green[index] >>> 8) !== index
            || (ramp.blue[index] >>> 8) !== index)
        {
            return false;
        }
    }
    return true;
}

/**
 * The gamma pass: one triangle over the canvas, each pixel the frame's texel
 * looked up per channel in the ramp. A load rather than a sample, because the
 * frame and the canvas are the same size and a pixel is to be itself.
 */
export const GAMMA_WGSL = `
@group(0) @binding(0) var frame: texture_2d<f32>;
@group(0) @binding(1) var<uniform> ramp: array<vec4<f32>, ${GAMMA_ENTRIES}>;

@vertex
fn vs(@builtin(vertex_index) index: u32) -> @builtin(position) vec4<f32> {
    let x = f32((index << 1u) & 2u);
    let y = f32(index & 2u);
    return vec4<f32>(x * 2.0 - 1.0, 1.0 - y * 2.0, 0.0, 1.0);
}

@fragment
fn fs(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    let texel = textureLoad(frame, vec2<i32>(at.xy), 0);
    let entry = vec3<u32>(round(saturate(texel.rgb) * 255.0));
    return vec4<f32>(ramp[entry.r].r, ramp[entry.g].g, ramp[entry.b].b, 1.0);
}

@fragment
fn asItIs(@builtin(position) at: vec4<f32>) -> @location(0) vec4<f32> {
    return textureLoad(frame, vec2<i32>(at.xy), 0);
}
`;


/** The bytes of a rectangle's pixels. @param {import('./compose.js').Rect} rect */
export const rectBytes = ({ left, top, right, bottom })=>(right - left) * (bottom - top) * 4;

/** What a picture is counted by. @param {any} surface */
const labelOf = surface=>surface.holds ?? surface.label ?? 'surface';

/**
 * As `createPresenter` takes them: `screen` is the canvas's WebGPU context.
 *
 * @param {{ device?: any, queue?: any, screen?: any, canvas?: any, now?: () => number,
 *     onFrame?: (payload: any) => void, onPresented?: ((record: any) => void) | null,
 *     frameClock?: { tick: (at: number) => void } | null, onPresentFailed?: (payload: any) => void,
 *     presentTo?: (frame: any) => void, windows?: () => import('./compose.js').WindowOrder,
 *     foreground?: () => number | null }} options
 */
export function createRunScreen(options){
    const gpu = options.device ?? null;
    const queue = options.queue ?? null;
    const screen = options.screen ?? null;
    const canvas = options.canvas ?? screen?.canvas ?? null;
    const onFrame = options.onFrame ?? (()=>{});
    const onPresented = options.onPresented ?? null;
    const frameClock = options.frameClock ?? null;
    const onPresentFailed = options.onPresentFailed ?? (()=>{});
    const now = options.now ?? (()=>performance.now());
    // A caller that has no canvas to configure but does have somewhere to put a
    // frame -- a test harness reading back one surface -- is handed the frame
    // here instead. Without it a presenter made for a displayless build would
    // swallow every frame.
    const fallbackPresentTo = options.presentTo ?? null;
    /** `kept`: copies of a picture made, of the `layered` frames there were; `within`: pictures
     * the frame's own commands put on the canvas. */
    const counters = { shown: 0, gammaShown: 0, layered: 0, kept: 0, composed: 0,
        unshown: 0, veiled: 0, held: 0, within: 0 };
    /** The frame the page had no room for, where no picture is kept. @type {any} */
    let last = null;
    const hands = createHandOver(canvas, ()=>{
        const frame = standing() ?? last;
        last = null;
        frame && showNow(frame);
    });
    /**
     * Canvas copies by the label of the surface shown: a Direct3D target, a
     * GL swapchain, or the guest bytes of a primary or the desktop. A picture
     * that a device draws and something else paints over is two labels
     * rising together, and this is where that is seen.
     * @type {Record<string, number>}
     */
    const shownBy = {};
    /** The format the canvas was configured in, so it is configured once. */
    let screenFormat = '';
    /** @type {any[]} every canvas copy, for the host's `presented()` */
    const history = [];

    /** @type {Float32Array | null} the ramp in effect as the pass reads it; null is the identity */
    let gammaInEffect = null;
    let gammaVersion = 0;
    /**
     * What the gamma pass is built of, made on the first frame that needs
     * it. The table is written when the ramp changes, not every frame.
     *
     * @type {{ format: string, pipeline: any, layout: any, table: any, written: number }
     *     | null}
     */
    let gammaPass = null;
    /** @type {WeakMap<object, { layout: any, bindGroup: any }>} a frame texture's binding */
    const gammaGroups = new WeakMap();

    /**
     * Whether the gamma pass can read a frame's texture: bound as a texture,
     * one sample to a pixel. One it cannot is copied as it is.
     *
     * @param {any} frameTexture
     */
    const readable = frameTexture=>Boolean(frameTexture)
        && ((frameTexture.usage ?? 0) & TEXTURE_USAGE.TEXTURE_BINDING) !== 0
        && (frameTexture.sampleCount ?? 1) === 1;

    /**
     * The frame, drawn onto the canvas texture through the ramp.
     *
     * @param {any} encoder @param {any} surface @param {any} canvasTexture
     */
    const drawThroughRamp = (encoder, surface, canvasTexture)=>{
        if (!gammaPass || gammaPass.format !== surface.format)
        {
            gammaPass?.table.destroy();
            const layout = gpu.createBindGroupLayout({
                label: 'present-gamma',
                entries: [
                    { binding: 0, visibility: FRAGMENT_STAGE, texture: { sampleType: 'float' } },
                    { binding: 1, visibility: FRAGMENT_STAGE, buffer: { type: 'uniform' } },
                ],
            });
            const module = gpu.createShaderModule({ label: 'present-gamma', code: GAMMA_WGSL });
            gammaPass = {
                format: surface.format,
                layout,
                pipeline: gpu.createRenderPipeline({
                    label: 'present-gamma',
                    layout: gpu.createPipelineLayout({ bindGroupLayouts: [layout] }),
                    vertex: { module, entryPoint: 'vs' },
                    fragment: { module, entryPoint: 'fs', targets: [{ format: surface.format }] },
                    primitive: { topology: 'triangle-list' },
                }),
                table: gpu.createBuffer({
                    label: 'present-gamma', size: GAMMA_ENTRIES * 16,
                    usage: BUFFER_USAGE.UNIFORM | BUFFER_USAGE.COPY_DST,
                }),
                written: -1,
            };
        }
        const pass = /** @type {NonNullable<typeof gammaPass>} */ (gammaPass);
        if (pass.written !== gammaVersion)
        {
            queue.writeBuffer(pass.table, 0, /** @type {Float32Array} */ (gammaInEffect));
            pass.written = gammaVersion;
        }
        let group = gammaGroups.get(surface.texture);
        if (!group || group.layout !== pass.layout)
        {
            group = {
                layout: pass.layout,
                bindGroup: gpu.createBindGroup({
                    label: 'present-gamma',
                    layout: pass.layout,
                    entries: [
                        { binding: 0, resource: surface.texture.createView() },
                        { binding: 1, resource: { buffer: pass.table } },
                    ],
                }),
            };
            gammaGroups.set(surface.texture, group);
        }
        const render = encoder.beginRenderPass({
            label: 'present-gamma',
            colorAttachments: [{
                view: canvasTexture.createView(),
                loadOp: 'clear',
                clearValue: { r: 0, g: 0, b: 0, a: 1 },
                storeOp: 'store',
            }],
        });
        render.setPipeline(pass.pipeline);
        render.setBindGroup(0, group.bindGroup);
        render.draw(3);
        render.end();
    };

    /**
     * The canvas in a frame's own format, so the copy is a copy and not a conversion. Configured
     * the first time and not again: a reconfigure clears it, and the last frame of a process that
     * ended is to stay until the next has something to show.
     *
     * @param {string} format
     */
    const configured = format=>{
        if (screenFormat !== format)
        {
            screen.configure({
                device: gpu,
                format,
                usage: TEXTURE_USAGE.COPY_DST | TEXTURE_USAGE.RENDER_ATTACHMENT,
                alphaMode: 'opaque',
            });
            screenFormat = format;
        }
    };

    /** What a present hands the device, filled again by the next: it reads them at the call. */
    const copied = { from: { texture: /** @type {any} */ (null) },
        to: { texture: /** @type {any} */ (null) },
        size: { width: 0, height: 0, depthOrArrayLayers: 1 } };
    /** @type {any[]} */
    const commands = [null];
    /** An encoder's commands on the queue. @param {any} encoder @param {object} [label] */
    const submitted = (encoder, label)=>{
        commands[0] = encoder.finish(label);
        /** @type {any} */ (queue).submit(commands);
        commands[0] = null;
    };
    /** What the canvas was given by a frame's own commands (`finishing`): not copied again.
     * @type {any} */
    let given = null;
    /**
     * A surface onto the canvas, by commands of `encoder`.
     * @param {any} encoder @param {any} surface
     */
    const ontoCanvas = (encoder, surface)=>{
        const canvasTexture = screen.getCurrentTexture();
        if (gammaInEffect && readable(surface.texture))
        {
            drawThroughRamp(encoder, surface, canvasTexture);
            counters.gammaShown++;
            return;
        }
        copied.from.texture = surface.texture;
        copied.to.texture = canvasTexture;
        copied.size.width = surface.width;
        copied.size.height = surface.height;
        encoder.copyTextureToTexture(copied.from, copied.to, copied.size);
        copied.from.texture = copied.to.texture = null;
    };
    /** The finished frame, onto the canvas. @param {any} frame */
    const showNow = frame=>{
        const surface = frame.surface;
        if (!gpu || !queue || !screen)
        {
            fallbackPresentTo?.(frame);
            return;
        }
        if (hands !== null && !hands.ready())
        {
            // The page shows this one, or a newer, once it has taken the last.
            last = frame;
            counters.held++;
            return;
        }
        // A present's record -- when, how long, how big -- is kept for a report
        // and handed to whoever asked for it; a production bundle keeps none
        // and, with nobody asking, reads no clock for it either.
        const recorded = import.meta.BOTTLIFY_DIAGNOSTICS !== false || onPresented !== null;
        const startedAt = recorded ? now() : 0;
        try
        {
            const resized = canvas
                && (canvas.width !== surface.width || canvas.height !== surface.height);
            if (resized)
            {
                canvas.width = surface.width;
                canvas.height = surface.height;
            }
            if (given === null || given !== surface.texture)
            {
                configured(surface.format);
                const encoder = gpu.createCommandEncoder(PRESENT);
                ontoCanvas(encoder, surface);
                submitted(encoder);
            }
            else
            {
                counters.within++;
            }
            given = null;
            hands?.give();
            counters.shown++;
            frameClock?.tick(now());
            const label = labelOf(surface);
            shownBy[label] = (shownBy[label] ?? 0) + 1;
            if (recorded)
            {
                const record = {
                    index: frame.frameIndex, at: startedAt, ms: now() - startedAt,
                    w: surface.width, h: surface.height, failed: false, label,
                };
                if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
                {
                    history.push(record);
                    if (history.length > 600)
                    {
                        history.shift();
                    }
                }
                onPresented?.(record);
            }
            if (resized || counters.shown === 1)
            {
                onFrame({
                    width: surface.width, height: surface.height,
                    presented: counters.shown, resized: Boolean(resized),
                });
            }
        }
        catch (e){
            const record = {
                index: frame.frameIndex, at: startedAt, ms: -1, w: 0, h: 0, failed: true,
                label: labelOf(surface),
            };
            if (import.meta.BOTTLIFY_DIAGNOSTICS !== false)
            {
                history.push(record);
                if (history.length > 600)
                {
                    history.shift();
                }
            }
            onPresented?.(record);
            onPresentFailed({
                index: frame.frameIndex,
                message: e instanceof Error ? e.message : String(e),
            });
        }
    };

    /** When the program presented each process's picture shown, on the clock its threads share.
     * @type {Map<number, number>} */
    const shownFrom = new Map();
    /**
     * Each process's newest picture, by process (`keep`).
     *
     * @typedef {{ texture: any, width: number, height: number, format: string, label?: string,
     *     own: { texture: any, width: number, height: number, format: string } | null,
     *     wrote: boolean, unspoiled: number, source: number }} Layer
     *     `own`: the texture of its copies; `wrote`: a frame not submitted yet writes into the
     *     surface lent; `unspoiled`: frames since a copy was wanted
     * @type {Map<number, any>}  a `Layer`, or an upload's surface (`uploadLayer`)
     */
    const layers = new Map();
    let disposed = false;
    /** @type {Record<string, number>} frames shown or kept, by the process that drew them */
    const framesFrom = {};
    /** @type {{ texture: any, width: number, height: number, format: string } | null} */
    let composed = null;
    /**
     * A process's windows over its own picture, by process, while a GPU's frame
     * of it has the screen: the desktop it composed, uploaded, and where on it
     * those windows are. Laid over each frame of that process as it is shown,
     * into a texture of its own, so the frame kept as its layer is the frame.
     *
     * @type {Map<number, { texture: any, width: number, height: number, format: string,
     *     rects: { left: number, top: number, right: number, bottom: number }[] }>}
     */
    const veils = new Map();
    /** @type {Map<number, { texture: any, width: number, height: number, format: string }>} */
    const veiled = new Map();

    /** Lets go of what is laid over a process's picture. @param {number} source */
    const unveil = source=>{
        for (const held of [veils, veiled])
        {
            held.get(source)?.texture.destroy();
            held.delete(source);
        }
    };

    /**
     * A process's picture as it is to be seen: its layer, with its veil laid
     * over it when it has one.
     *
     * @param {number} source
     * @param {{ texture: any, width: number, height: number, format: string }} layer
     */
    const pictureOf = (source, layer)=>{
        const veil = veils.get(source);
        if (!veil || layer.format !== veil.format)
        {
            return layer;
        }
        let over = veiled.get(source);
        if (!over || over.width !== layer.width || over.height !== layer.height
            || over.format !== layer.format)
        {
            over?.texture.destroy?.();
            over = {
                texture: /** @type {any} */ (gpu).createTexture({
                    label: `windows over process ${source}`,
                    size: { width: layer.width, height: layer.height },
                    format: layer.format,
                    usage: TEXTURE_USAGE.COPY_SRC | TEXTURE_USAGE.COPY_DST
                        | TEXTURE_USAGE.TEXTURE_BINDING,
                }),
                width: layer.width, height: layer.height, format: layer.format,
            };
            veiled.set(source, over);
        }
        const encoder = /** @type {any} */ (gpu).createCommandEncoder({ label: 'veil' });
        encoder.copyTextureToTexture({ texture: layer.texture }, { texture: over.texture },
            { width: layer.width, height: layer.height, depthOrArrayLayers: 1 });
        for (const rect of veil.rects)
        {
            const right = Math.min(rect.right, layer.width, veil.width);
            const bottom = Math.min(rect.bottom, layer.height, veil.height);
            if (right <= rect.left || bottom <= rect.top)
            {
                continue;
            }
            encoder.copyTextureToTexture(
                { texture: veil.texture, origin: { x: rect.left, y: rect.top } },
                { texture: over.texture, origin: { x: rect.left, y: rect.top } },
                { width: right - rect.left, height: bottom - rect.top, depthOrArrayLayers: 1 });
        }
        /** @type {any} */ (queue).submit([encoder.finish()]);
        counters.veiled++;
        return { texture: over.texture, width: over.width, height: over.height,
            format: over.format };
    };

    /** The layers that are a surface of someone else's now, the first `lentCount`: a list emptied
     * and filled at each frame made its storage again. @type {Layer[]} */
    const lent = [];
    let lentCount = 0;
    /** @param {Layer} layer */
    const giveBack = layer=>{
        // The last in its place: a splice answers what it took out, in a list of its own.
        const at = lent.indexOf(layer);
        if (at >= 0)
        {
            lent[at] = lent[--lentCount];
            lent[lentCount] = /** @type {any} */ (null);
        }
        layer.wrote = false;
    };
    /** A layer goes, with what is its own. @param {any} layer */
    const letGo = layer=>{
        if (layer.own === undefined)
        {
            // An upload's (`uploadLayer`), all of it the layer's.
            layer.texture.destroy?.();
            return;
        }
        giveBack(layer);
        layer.own?.texture.destroy?.();
    };
    /**
     * A layer's picture into a texture of its own, from the surface it is on.
     *
     * @param {number} source @param {Layer} layer
     */
    const copyOwn = (source, layer)=>{
        if (!layer.own || layer.own.width !== layer.width || layer.own.height !== layer.height
            || layer.own.format !== layer.format)
        {
            layer.own?.texture.destroy?.();
            layer.own = {
                texture: /** @type {any} */ (gpu).createTexture({
                    label: `layer of process ${source}`,
                    size: { width: layer.width, height: layer.height },
                    format: layer.format,
                    usage: TEXTURE_USAGE.COPY_SRC | TEXTURE_USAGE.COPY_DST
                        | TEXTURE_USAGE.TEXTURE_BINDING,
                }),
                width: layer.width, height: layer.height, format: layer.format,
            };
        }
        const encoder = /** @type {any} */ (gpu).createCommandEncoder(LAYER);
        // The layer's own names both the destination texture and the extent of the copy.
        copied.from.texture = layer.texture;
        encoder.copyTextureToTexture(copied.from, layer.own, layer.own);
        copied.from.texture = null;
        submitted(encoder, LAYER);
        giveBack(layer);
        layer.texture = layer.own.texture;
        layer.unspoiled = 0;
        counters.kept++;
    };

    /**
     * A process's newest picture: the surface it was drawn into, while the frame says its drawer
     * tells before it changes (`lent`; `wrote`, `submitting`, `overwriting`); else a copy, since
     * a drawer draws over its surface again. One a shader may write into is never lent.
     *
     * @param {number} source @param {any} surface @param {boolean} [byDrawer]
     */
    const keep = (source, surface, byDrawer = false)=>{
        let layer = /** @type {any} */ (layers.get(source));
        if (layer === surface)
        {
            return;
        }
        if (layer && layer.own === undefined)
        {
            letGo(layer);
            layer = undefined;
        }
        if (!layer)
        {
            layer = { texture: null, width: 0, height: 0, format: '', label: undefined, own: null,
                wrote: false, unspoiled: 0, source };
            layers.set(source, layer);
        }
        giveBack(layer);
        layer.texture = surface.texture;
        layer.width = surface.width;
        layer.height = surface.height;
        layer.format = surface.format;
        const usage = surface.texture.usage ?? 0;
        if (!byDrawer || (usage & TEXTURE_USAGE.COPY_SRC) === 0
            || (usage & TEXTURE_USAGE.STORAGE_BINDING) !== 0
            || gammaInEffect !== null && !readable(surface.texture))
        {
            copyOwn(source, layer);
            return;
        }
        lent[lentCount++] = layer;
        if (layer.own && ++layer.unspoiled > SETTLE_SHOWN)
        {
            layer.own.texture.destroy?.();
            layer.own = null;
        }
    };

    /** Pictures drawn in another format, by process (`inFormat`).
     * @type {Map<number, { texture: any, width: number, height: number, format: string }>} */
    const turned = new Map();
    /** @type {{ format: string, pipeline: any, layout: any } | null} */
    let turning = null;
    /**
     * A picture in a format, which a copy between textures does not change: drawn where it is in
     * another, as OpenGL's in Rust beside a process of GDI.
     *
     * @param {number} source
     * @param {{ texture: any, width: number, height: number, format: string }} layer
     * @param {string} format @param {any} encoder
     */
    const inFormat = (source, layer, format, encoder)=>{
        if (layer.format === format)
        {
            return layer;
        }
        const device = /** @type {any} */ (gpu);
        if (turning?.format !== format)
        {
            const layout = device.createBindGroupLayout({ entries: [
                { binding: 0, visibility: FRAGMENT_STAGE, texture: {} }] });
            const module = device.createShaderModule({ label: 'in format', code: GAMMA_WGSL });
            turning = { format, layout, pipeline: device.createRenderPipeline({ label: 'in format',
                layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
                vertex: { module, entryPoint: 'vs' },
                fragment: { module, entryPoint: 'asItIs', targets: [{ format }] } }) };
        }
        const { width, height } = layer;
        let own = turned.get(source);
        if (!own || own.width !== width || own.height !== height || own.format !== format)
        {
            own?.texture.destroy?.();
            own = { width, height, format, texture: device.createTexture({
                label: `picture of process ${source} in ${format}`, size: { width, height }, format,
                usage: TEXTURE_USAGE.COPY_SRC | TEXTURE_USAGE.RENDER_ATTACHMENT }) };
            turned.set(source, own);
        }
        const pass = encoder.beginRenderPass({ label: 'in format', colorAttachments: [{
            view: own.texture.createView(), loadOp: 'clear', storeOp: 'store' }] });
        pass.setPipeline(turning.pipeline);
        pass.setBindGroup(0, device.createBindGroup({ layout: turning.layout,
            entries: [{ binding: 0, resource: layer.texture.createView() }] }));
        pass.draw(3);
        pass.end();
        return own;
    };

    /**
     * The screen of every process's picture, by the run's windows.
     *
     * @param {import('./compose.js').WindowOrder} windows @param {any} frame
     */
    const compose = (windows, frame)=>{
        const base = baseOf(windows, layers, options.foreground?.() ?? null);
        const under = base === null ? undefined : layers.get(base);
        if (base === null || !under)
        {
            return frame;
        }
        const screenSize = { width: under.width, height: under.height };
        if (!composed || composed.width !== under.width || composed.height !== under.height
            || composed.format !== under.format)
        {
            composed?.texture.destroy?.();
            composed = {
                texture: /** @type {any} */ (gpu).createTexture({
                    label: 'composed screen',
                    size: { width: under.width, height: under.height },
                    format: under.format,
                    usage: TEXTURE_USAGE.COPY_SRC | TEXTURE_USAGE.COPY_DST
                        | TEXTURE_USAGE.TEXTURE_BINDING,
                }),
                width: under.width, height: under.height, format: under.format,
            };
        }
        const target = composed;
        const plan = compositionPlan({ windows, layers, base, screen: screenSize });
        const encoder = /** @type {any} */ (gpu).createCommandEncoder({ label: 'compose' });
        const pictures = new Map();
        for (let k = 0; k < plan.length; k++)
        {
            const { source } = plan[k];
            if (!pictures.has(source))
            {
                pictures.set(source, inFormat(source, pictureOf(source,
                    /** @type {any} */ (layers.get(source))), target.format, encoder));
            }
        }
        for (const copy of plan)
        {
            const layer = /** @type {any} */ (pictures.get(copy.source));
            encoder.copyTextureToTexture(
                { texture: layer.texture, origin: { x: copy.x, y: copy.y } },
                { texture: target.texture, origin: { x: copy.toX, y: copy.toY } },
                { width: copy.width, height: copy.height, depthOrArrayLayers: 1 });
        }
        /** @type {any} */ (queue).submit([encoder.finish()]);
        counters.composed++;
        return { ...frame, surface: { texture: target.texture, width: target.width,
            height: target.height, format: target.format, label: 'composed' } };
    };

    /**
     * The screen from the pictures kept, with no new frame: composed while
     * more than one process has a window showing, else the base picture. Null for none.
     */
    const standing = ()=>{
        if (!options.windows || !gpu || !queue || layers.size === 0)
        {
            return null;
        }
        const windows = options.windows();
        const frame = { frameIndex: -1 };
        if (visibleProcess(windows) === -1)
        {
            const all = compose(windows, frame);
            return all.surface ? all : null;
        }
        const base = baseOf(windows, layers, options.foreground?.() ?? null);
        const layer = base === null ? undefined : layers.get(base);
        return base !== null && layer
            ? { ...frame, surface: { ...pictureOf(base, layer), label: 'layer' } } : null;
    };
    const reshow = ()=>{
        const frame = standing();
        if (frame)
        {
            showNow(frame);
        }
    };

    /**
     * The canvas copy, used as the backend's `presentTo`. A frame that says
     * whose it is is kept as that process's picture; while more than one
     * process has a window showing, the screen is composed of them, and while
     * one has, it is that one's.
     *
     * @param {any} frame
     */
    const show = frame=>{
        const from = frame.source === undefined ? 'unnamed' : String(frame.source >>> 0);
        framesFrom[from] = (framesFrom[from] ?? 0) + 1;
        // Composed wherever there is a GPU: a page with no canvas of its
        // own -- a harness reading the frames back -- is handed the composed
        // screen as a canvas would be shown it, not each process's in turn.
        // A frame counted with no picture (the graphics worker's `count`) has
        // nothing to keep or compose.
        if (frame.source === undefined || !frame.surface || !options.windows || !gpu || !queue)
        {
            showNow(frame);
            return;
        }
        const source = frame.source >>> 0;
        // One uploaded by `uploadLayer` said when it was presented; any other is presented now.
        if (layers.get(source) !== frame.surface)
        {
            shownFrom.set(source, sharedNow());
        }
        keep(source, frame.surface, frame.lent);
        counters.layered++;
        const windows = options.windows();
        const showing = visibleProcess(windows);
        if (showing === -1)
        {
            showNow(compose(windows, frame));
            return;
        }
        // Keep a background process's frame until its windows show.
        if (showing !== null && showing !== source && layers.has(showing))
        {
            counters.unshown++;
            return;
        }
        const layer = /** @type {any} */ (layers.get(source));
        showNow(veils.has(source)
            ? { ...frame, surface: { ...pictureOf(source, layer), label: frame.surface.label } }
            : frame);
    };

    return {
        /** Whether pictures are kept here to lay windows over: there is a GPU. */
        keeps: Boolean(gpu && queue),

        /**
         * A finished frame that `show` puts on the canvas later: its process's picture from now
         * on (`keep`).
         *
         * @param {any} frame  its surface that picture from here on
         */
        take(frame){
            if (frame.source === undefined || !frame.surface || !options.windows || !gpu || !queue)
            {
                return;
            }
            const source = frame.source >>> 0;
            if (layers.get(source) === frame.surface)
            {
                return;
            }
            shownFrom.set(source, sharedNow());
            keep(source, frame.surface, frame.lent);
            const layer = /** @type {any} */ (layers.get(source));
            layer.label = labelOf(frame.surface);
            frame.surface = layer;
        },

        show,

        /** A frame being recorded writes into a texture. @param {any} [texture]  one not named */
        wrote(texture){
            if (texture === undefined || texture === given)
            {
                given = null;
            }
            for (let at = 0; at < lentCount; at++)
            {
                lent[at].wrote ||= texture === undefined || lent[at].texture === texture;
            }
        },

        /**
         * That frame is about to be submitted: a picture it draws over is copied first, but where
         * it presents the next one of the same process.
         *
         * @param {number | null} presents  the process it presents a picture of
         */
        submitting(presents){
            for (let at = lentCount - 1; at >= 0; at--)
            {
                const layer = lent[at];
                if (layer.wrote && layer.source !== presents)
                {
                    copyOwn(layer.source, layer);
                }
                layer.wrote = false;
            }
        },

        /**
         * A frame of a process is about to be submitted and then shown, its picture `surface`: onto
         * the canvas by its own commands, where the picture is the whole screen as it is and the
         * canvas is ready for it. `show` then says it shown.
         *
         * @param {any} encoder @param {any} surface @param {number | undefined} source
         */
        finishing(encoder, surface, source){
            if (hands !== null || source === undefined || !options.windows || !gpu || !canvas
                || screenFormat !== surface.format || canvas.width !== surface.width
                || canvas.height !== surface.height || veils.has(source)
                || (surface.texture.usage & TEXTURE_USAGE.COPY_SRC) === 0)
            {
                return;
            }
            const showing = visibleProcess(options.windows());
            if (showing === null || showing === source)
            {
                ontoCanvas(encoder, surface);
                given = surface.texture;
            }
        },

        /** A texture is about to be written or destroyed at once. @param {any} [texture]  any */
        overwriting(texture){
            for (let at = lentCount - 1; at >= 0; at--)
            {
                if (texture === undefined || lent[at].texture === texture)
                {
                    copyOwn(lent[at].source, lent[at]);
                }
            }
        },

        standing,

        /** Black until something is shown: a canvas with nothing on it lets the page through. */
        blank(){
            configured(FORMAT);
            const encoder = gpu.createCommandEncoder({ label: 'blank' });
            encoder.beginRenderPass({ label: 'blank', colorAttachments: [{
                view: screen.getCurrentTexture().createView(), loadOp: 'clear',
                clearValue: { r: 0, g: 0, b: 0, a: 1 }, storeOp: 'store' }] }).end();
            queue.submit([encoder.finish()]);
            hands?.ready() && hands.give();
        },

        /**
         * A process's windows over its own picture: where they are on its desktop, inside it, and
         * their pixels one after another. Shown at once: a program stopped in a message box draws
         * no frame to carry them.
         *
         * @param {number} source @param {{ width: number, height: number }} desktop
         * @param {import('./compose.js').Rect[]} rects @param {Uint8Array} bytes  blue first;
         *     turned round in place where the picture is red first, as OpenGL's in Rust
         */
        veil(source, { width, height }, rects, bytes){
            let veil = veils.get(source);
            // A copy between textures changes no format: it is the picture's.
            const format = layers.get(source)?.format ?? FORMAT;
            if (format === RED_FIRST)
            {
                redFirst(bytes);
            }
            if (!veil || veil.width !== width || veil.height !== height || veil.format !== format)
            {
                veil?.texture.destroy?.();
                veil = {
                    texture: gpu.createTexture({
                        label: `desktop of process ${source}`,
                        size: { width, height },
                        format,
                        usage: TEXTURE_USAGE.COPY_SRC | TEXTURE_USAGE.COPY_DST,
                    }),
                    width, height, format, rects,
                };
                veils.set(source, veil);
            }
            veil.rects = rects;
            let at = 0;
            for (const rect of rects)
            {
                const size = { width: rect.right - rect.left, height: rect.bottom - rect.top };
                const length = rectBytes(rect);
                queue.writeTexture(
                    { texture: veil.texture, origin: { x: rect.left, y: rect.top } },
                    bytes.subarray(at, at + length), { bytesPerRow: size.width * 4 }, size);
                at += length;
            }
            reshow();
        },

        /** Lifts them. @param {number} source */
        unveil(source){
            if (veils.has(source))
            {
                unveil(source);
                reshow();
            }
        },

        /**
         * A worker picture belongs to this layer until forget, even if the
         * connection closes. Undefined leaves the upload to the connection.
         * A refused picture (null) leaves the last good one in place.
         * @param {any} device @param {number} source @param {any} frame
         * @param {(previous: any, frame: any) => any} write
         */
        uploadLayer(device, source, frame, write){
            if (disposed || !options.windows || !gpu || device !== gpu || !queue)
            {
                return undefined;
            }
            const id = source >>> 0;
            // Its way here may be longer than that of what the process showed after it.
            const at = frame.at || sharedNow();
            if (at < (shownFrom.get(id) ?? 0))
            {
                counters.unshown++;
                return null;
            }
            shownFrom.set(id, at);
            const previous = layers.get(id);
            // A layer copied from the local backend need not have the
            // render attachment usage an external image requires.
            const surface = write(previous && 'destination' in previous ? previous : null, frame);
            if (surface && surface !== previous)
            {
                previous && letGo(previous);
                layers.set(id, surface);
            }
            return surface;
        },

        /**
         * A process that ended: its picture is let go, and the screen is the
         * others' again at once -- the last frame shown had its windows in
         * it, and the processes left may have nothing new to present.
         *
         * @param {number} source
         */
        forget(source){
            unveil(source >>> 0);
            turned.get(source >>> 0)?.texture.destroy();
            // cold: as a process ends.
            turned.delete(source >>> 0);
            const layer = layers.get(source >>> 0);
            if (!layer)
            {
                return;
            }
            letGo(layer);
            layers.delete(source >>> 0);
            shownFrom.delete(source >>> 0);
            reshow();
        },

        /**
         * The ramp frames are shown through from now on, null for the identity.
         *
         * @param {GammaRamp | null} ramp
         */
        ramp(ramp){
            gammaInEffect = ramp && !isIdentityRamp(ramp) ? gammaTable(ramp) : null;
            gammaVersion++;
            // Shown again, a picture goes through the ramp's pass, which reads it as a texture.
            gammaInEffect && lent.slice(0, lentCount).filter(({ texture })=>!readable(texture))
                .forEach(layer=>copyOwn(layer.source, layer));
        },

        /** Whether a ramp reaches the picture: it is applied on the way to the canvas. */
        appliesGamma: Boolean(gpu && queue && screen),

        /**
         * Every frame that reached the canvas in this run, whatever machine
         * drew it. Cumulative across a replacement, because the canvas is.
         */
        presented: ()=>({ count: counters.shown, history: history.slice() }),

        /**
         * Canvas copies so far, in all and by what was shown (`shownBy`), as
         * they stand: the counts a live view reads once a frame, not copied.
         *
         * @returns {{ count: number, by: Readonly<Record<string, number>> }}
         */
        shown: ()=>({ count: counters.shown, by: shownBy }),

        figures: ()=>({
            ...counters,
            // Whose frames reached the canvas copy, by process, and whose
            // pictures are kept to compose the screen of.
            framesFrom: { ...framesFrom },
            layers: [...layers.keys()],
            composes: Boolean(options.windows),
            shownBy: { ...shownBy },
            gamma: gammaInEffect !== null,
        }),

        dispose(){
            hands?.close();
            disposed = true;
            layers.forEach(letGo);
            layers.clear();
            for (const held of [veils, veiled, turned])
            {
                held.forEach(each=>each.texture.destroy?.());
                held.clear();
            }
            composed?.texture.destroy?.();
            composed = null;
            gammaInEffect = null;
            gammaPass?.table.destroy();
            gammaPass = null;
        },
    };
}
