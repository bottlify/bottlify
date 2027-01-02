/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Takes a part of the GPU's work away while a program runs (`app.debug.divide`), to see in
 * the frame time what that part costs where the device does not say (Safari has no timestamps).
 * Done to the device, so it divides a renderer in Rust and in JavaScript alike. In a diagnostics
 * build only.
 */

/** What is left out or made cheap, by name. */
export const DIVISIONS = Object.freeze({
    '': 'every draw as it is',
    'no fixed': 'draws without a pixel shader of the program\'s are not made',
    'flat fixed': 'their pixels are one colour: the vertices and the area stay',
    'flat shaded': 'pixels by a shader of the program\'s are one colour',
    flat: 'all pixels are one colour',
    'no small': 'nothing is drawn by a viewport of up to 256 pixels',
    'no pixels': 'the vertices alone: no pixel is inside the scissor',
});
const SMALL = 256;
/** The program's own draws, by what shades their pixels: not the frame's showing, nor mips. */
const SHADED = 'ps_main';
const FIXED = /^(fragmentMain|diffuse|(post_)?(shade|constant))/;

/** A copy of a descriptor its caller fills again, the GPU's objects in it the same.
 * @param {any} value @returns {any} */
// cold: in a diagnostics build, as a pipeline is made.
const copied = value=>(Array.isArray(value) ? value.map(copied)
    : value && Object.getPrototypeOf(value) === Object.prototype
        ? Object.fromEntries(Object.entries(value).map(([name, one])=>[name, copied(one)]))
        : value);

/**
 * @param {any} device  its pipelines and encoders are made through this from now on
 * @returns {(name: string) => void}  divides by that name from the next submit on
 */
export function divideDraws(device){
    let how = '';
    /** @type {WeakMap<object, { descriptor: any, shaded: boolean, flat: any }>} */
    const ours = new WeakMap();
    /** @param {any} pipeline @param {any} descriptor */
    const keep = (pipeline, descriptor)=>{
        const entry = descriptor.fragment?.entryPoint ?? '';
        if (entry === SHADED || FIXED.test(entry))
        {
            ours.set(pipeline, { descriptor, shaded: entry === SHADED, flat: null });
        }
        return pipeline;
    };
    const make = device.createRenderPipeline.bind(device);
    const makeLater = device.createRenderPipelineAsync.bind(device);
    const begin = device.createCommandEncoder.bind(device);
    device.createRenderPipeline = (/** @type {any} */ descriptor)=>
        keep(make(descriptor), copied(descriptor));
    device.createRenderPipelineAsync = (/** @type {any} */ descriptor)=>{
        const kept = copied(descriptor);
        return makeLater(descriptor).then((/** @type {any} */ made)=>keep(made, kept));
    };
    const makeSoon = device.createRenderPipelineSoon;
    if (makeSoon)
    {
        device.createRenderPipelineSoon = (/** @type {any} */ descriptor, /** @type {any} */ ready)=>{
            const kept = copied(descriptor);
            return keep(makeSoon(descriptor, (/** @type {any} */ made, /** @type {any} */ before)=>
                ready(keep(made, kept), before)), kept);
        };
    }
    /** The pipeline with one colour for its pixels. @param {any} one  what is kept of it */
    // cold: once a pipeline.
    const flatOf = one=>{
        if (!one.flat)
        {
            const { targets } = one.descriptor.fragment;
            const outputs = targets.map((/** @type {any} */ target, /** @type {number} */ i)=>
                (target ? `@location(${i}) o${i}: vec4f,` : '')).join('');
            const colours = targets.filter(Boolean).map(()=>'vec4f(0.5, 0.5, 0.5, 1.0)').join();
            const module = device.createShaderModule({ label: 'divided', code: outputs
                ? `struct Out { ${outputs} } @fragment fn one() -> Out { return Out(${colours}); }`
                : '@fragment fn one() {}' });
            one.flat = make({ ...one.descriptor,
                fragment: { module, entryPoint: 'one', targets } });
        }
        return one.flat;
    };
    /** @param {any} pass */
    const dividedPass = pass=>{
        let skipped = false;
        let small = false;
        /** The scissor as asked, or the viewport. @type {number[] | null} */
        let inside = null;
        const over = {
            setPipeline(/** @type {any} */ pipeline){
                const one = ours.get(pipeline);
                skipped = one !== undefined && (how === 'no fixed' && !one.shaded);
                const flat = one && (how === 'flat' || how === 'flat fixed' && !one.shaded
                    || how === 'flat shaded' && one.shaded);
                pass.setPipeline(flat ? flatOf(one) : pipeline);
                if (how === 'no pixels' && (one || inside))
                {
                    pass.setScissorRect(...one ? [0, 0, 0, 0] : inside ?? []);
                }
            },
            setScissorRect(/** @type {number[]} */ ...rect){
                inside = rect;
                pass.setScissorRect(...how === 'no pixels' ? [0, 0, 0, 0] : rect);
            },
            setViewport(/** @type {number[]} */ ...rect){
                small = rect[2] <= SMALL;
                inside ??= rect.slice(0, 4).map(Math.floor);
                pass.setViewport(...rect);
            },
            draw: (/** @type {number[]} */ ...args)=>skipped || small && how === 'no small'
                || pass.draw(...args),
            drawIndexed: (/** @type {number[]} */ ...args)=>skipped || small && how === 'no small'
                || pass.drawIndexed(...args),
        };
        return through(pass, over);
    };
    device.createCommandEncoder = (/** @type {any} */ descriptor)=>{
        const encoder = begin(descriptor);
        return how === '' ? encoder : through(encoder, {
            beginRenderPass: (/** @type {any} */ asked)=>dividedPass(encoder.beginRenderPass(asked)),
        });
    };
    return name=>{
        if (!Object.hasOwn(DIVISIONS, name))
        {
            throw new Error(`divide: one of ${Object.keys(DIVISIONS).map(one=>`'${one}'`)}`);
        }
        how = name;
    };
}

/** An object of the GPU's with some of its methods others. @param {any} object @param {any} over */
const through = (object, over)=>new Proxy(object, {
    get: (_, name)=>over[name]
        ?? (typeof object[name] === 'function' ? object[name].bind(object) : object[name]),
});
