/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * In what each draw differs from the draw before it, as the GPU has them, whatever API made it:
 * the parts of the pipeline, the buffers read and from where, the textures and samplers by
 * binding, the uniform blocks, what the pass sets, the target. What a draw works out anew though
 * it does not differ is the engine's own cost. A uniform block differs where it lies elsewhere:
 * a block written again with the same values is taken for another.
 */

/** @typedef {{ draws: number, bindings: number, bindingsChanged: number,
 *     kinds: Map<string, number>, rows: Map<string, number>,
 *     many: Map<string, number> }} Differences */

/** The kinds, in the order a row names them. */
export const KINDS = Object.freeze(['shaders', 'vertex layout', 'blend', 'colour mask', 'depth',
    'stencil', 'cull and topology', 'depth bias', 'target formats', 'vertices: another buffer',
    'vertices: another offset', 'index buffer', 'textures', 'samplers', 'uniform blocks',
    'other buffers', 'scissor', 'viewport', 'stencil reference', 'blend constant', 'target']);

/** Each object by a number of its own. */
const numbers = new WeakMap();
let numbered = 0;
/** @param {any} object */
const numberOf = object=>{
    if (object === null || typeof object !== 'object')
    {
        return String(object);
    }
    if (!numbers.has(object))
    {
        numbers.set(object, ++numbered);
    }
    return `#${numbers.get(object)}`;
};
/** @param {{ buffer: string, offset: number } | undefined} slot */
const bufferOf = slot=>slot?.buffer;
/** @param {{ buffer: string, offset: number } | undefined} slot */
const offsetOf = slot=>slot?.offset;
const text = (/** @type {any} */ value)=>JSON.stringify(value) ?? '';

/** @type {WeakMap<object, Record<string, string>>} */
const pipelineParts = new WeakMap();
/**
 * What of a draw a pipeline decides, by kind.
 * @param {any} pipeline @returns {Record<string, string>}
 */
const partsOf = pipeline=>{
    const known = pipelineParts.get(pipeline);
    if (known)
    {
        return known;
    }
    const { vertex = {}, fragment, primitive, depthStencil, multisample }
        = pipeline.descriptor ?? {};
    const targets = fragment?.targets ?? [];
    const stage = (/** @type {any} */ one)=>[numberOf(one?.module), one?.entryPoint,
        one?.constants];
    const { stencilFront, stencilBack, stencilReadMask, stencilWriteMask, depthCompare,
        depthWriteEnabled, depthBias, depthBiasSlopeScale, depthBiasClamp, format }
        = depthStencil ?? {};
    const parts = { shaders: text([stage(vertex), stage(fragment)]),
        'vertex layout': text(vertex.buffers),
        blend: text(targets.map((/** @type {any} */ one)=>one?.blend ?? null)),
        'colour mask': text(targets.map((/** @type {any} */ one)=>one?.writeMask ?? 15)),
        depth: text([depthCompare, depthWriteEnabled, primitive?.unclippedDepth]),
        stencil: text([stencilFront, stencilBack, stencilReadMask, stencilWriteMask]),
        'cull and topology': text([primitive?.cullMode, primitive?.frontFace, primitive?.topology,
            primitive?.stripIndexFormat]),
        'depth bias': text([depthBias, depthBiasSlopeScale, depthBiasClamp]),
        'target formats': text([targets.map((/** @type {any} */ one)=>one?.format ?? null), format,
            multisample?.count]) };
    pipelineParts.set(pipeline, parts);
    return parts;
};

/**
 * Compares every draw made on a fake device from here on with the one before it.
 *
 * @param {{ device: any }} gpu
 * @returns {{ found: Differences, begin: () => void }}  `begin` counts from the next draw on
 */
export function watchDraws({ device }){
    /** @type {Differences} */
    const found = { draws: 0, bindings: 0, bindingsChanged: 0, kinds: new Map(), rows: new Map(),
        many: new Map() };
    /** @type {{ kinds: Record<string, string>, textures: Map<string, string> } | null} */
    let before = null;
    const add = (/** @type {Map<string, number>} */ to, /** @type {string} */ key)=>
        to.set(key, (to.get(key) ?? 0) + 1);

    /** What the GPU has at a draw. @param {any} at  the pass's state */
    const drawn = at=>{
        /** @type {Map<string, string>} */
        const textures = new Map();
        /** @type {string[]} */
        const samplers = [];
        /** @type {(string | number)[]} */
        const uniforms = [];
        /** @type {(string | number)[]} */
        const others = [];
        at.groups.forEach((/** @type {any} */ bound, /** @type {number} */ index)=>{
            const layout = bound.group?.descriptor?.layout?.descriptor?.entries ?? [];
            let offset = 0;
            const entries = [...bound.group?.entries ?? []].sort((a, b)=>a.binding - b.binding);
            for (const { binding, resource } of entries)
            {
                const place = `${index}:${binding}`;
                if (!resource?.buffer)
                {
                    if (resource?.texture)
                    {
                        textures.set(place, numberOf(resource));
                        continue;
                    }
                    samplers.push(place, numberOf(resource));
                    continue;
                }
                const asked = layout.find((/** @type {any} */ one)=>one.binding === binding)?.buffer;
                const moved = asked?.hasDynamicOffset ? bound.offsets?.[offset++] ?? 0 : 0;
                (asked?.type?.includes('storage') ? others : uniforms).push(place,
                    numberOf(resource.buffer), (resource.offset ?? 0) + moved);
            }
        });
        return { textures, kinds: { ...partsOf(at.pipeline),
            'vertices: another buffer': text(at.vertices.map(bufferOf)),
            'vertices: another offset': text(at.vertices.map(offsetOf)),
            'index buffer': at.indices, textures: text([...textures]), samplers: text(samplers),
            'uniform blocks': text(uniforms), 'other buffers': text(others),
            scissor: at.scissor, viewport: at.viewport, 'stencil reference': at.reference,
            'blend constant': at.constant, target: at.target } };
    };
    const compare = (/** @type {any} */ at)=>{
        if (!at.pipeline)
        {
            return;
        }
        const now = drawn(at);
        const last = before;
        before = now;
        if (last === null)
        {
            return;
        }
        found.draws++;
        /** @type {Record<string, string>} */
        const kinds = now.kinds;
        const differ = KINDS.filter(kind=>kinds[kind] !== last.kinds[kind]);
        differ.forEach(kind=>add(found.kinds, kind));
        add(found.rows, differ.join(' + ') || 'nothing but the vertices or indices drawn');
        const changed = [...now.textures].filter(([place, one])=>last.textures.get(place) !== one);
        found.bindings += now.textures.size;
        found.bindingsChanged += changed.length;
        add(found.many, `${changed.length} of ${now.textures.size}`);
    };

    const { createCommandEncoder } = device;
    device.createCommandEncoder = (/** @type {any[]} */ ...given)=>{
        const encoder = createCommandEncoder.apply(device, given);
        const { beginRenderPass } = encoder;
        encoder.beginRenderPass = (/** @type {any} */ descriptor)=>{
            const target = text([...descriptor.colorAttachments ?? [],
                descriptor.depthStencilAttachment].map(one=>
                numberOf(one?.view?.texture ?? one?.view)));
            const pass = beginRenderPass.call(encoder, descriptor);
            /** @type {any} */
            const at = { pipeline: null, groups: [], vertices: [], indices: '', scissor: '',
                viewport: '', reference: '0', constant: '', target };
            /** @param {string} name @param {(...args: any[]) => void} note */
            const heard = (name, note)=>{
                const own = pass[name];
                pass[name] = (/** @type {any[]} */ ...args)=>{
                    note(...args);
                    return own.apply(pass, args);
                };
            };
            heard('setPipeline', pipeline=>{
                at.pipeline = pipeline;
            });
            heard('setBindGroup', (index, group, offsets)=>{
                at.groups[index] = { group, offsets: offsets && [...offsets] };
            });
            heard('setVertexBuffer', (slot, buffer, offset = 0)=>{
                at.vertices[slot] = { buffer: numberOf(buffer), offset };
            });
            heard('setIndexBuffer', (buffer, format)=>{
                at.indices = `${numberOf(buffer)} ${format}`;
            });
            heard('setScissorRect', (...rect)=>{
                at.scissor = text(rect);
            });
            heard('setViewport', (...rect)=>{
                at.viewport = text(rect);
            });
            heard('setStencilReference', reference=>{
                at.reference = String(reference);
            });
            heard('setBlendConstant', constant=>{
                at.constant = text(constant);
            });
            for (const name of ['draw', 'drawIndexed', 'drawIndirect', 'drawIndexedIndirect'])
            {
                heard(name, ()=>compare(at));
            }
            return pass;
        };
        return encoder;
    };
    return { found, begin(){
        found.draws = found.bindings = found.bindingsChanged = 0;
        [found.kinds, found.rows, found.many].forEach(one=>one.clear());
    } };
}

/** The rows are said until so much of the draws is covered. */
const COVERED = 0.95;
const MOST_ROWS = 30;

/** @param {Differences} found @returns {string} */
export function differencesText({ draws, bindings, bindingsChanged, kinds, rows, many }){
    if (draws === 0)
    {
        return 'draws compared: not measured, fewer than two were drawn';
    }
    const share = (/** @type {number} */ count, of = draws)=>
        `${(100 * count / of).toFixed(1).padStart(5)}%`;
    const most = (/** @type {Map<string, number>} */ from)=>[...from].sort((a, b)=>b[1] - a[1]);
    const lines = [`${draws} draws, each against the one before it; it differs in`,
        ...most(kinds).map(([kind, count])=>`  ${share(count)}  ${kind}`),
        'together, and the sum so far'];
    let sum = 0;
    for (const [row, count] of most(rows).slice(0, MOST_ROWS))
    {
        sum += count;
        lines.push(`  ${share(count)} ${share(sum)}  ${row}`);
        if (sum >= COVERED * draws)
        {
            break;
        }
    }
    lines.push(`  ${rows.size} rows in all`);
    if (bindings > 0)
    {
        lines.push(`textures bound: ${(bindings / draws).toFixed(1)} a draw, ${
            share(bindingsChanged, bindings).trim()} of them others than in the draw before;`
            + ` how many of a draw's: ${most(many).slice(0, 8).map(([row, count])=>
                `${row} in ${share(count).trim()}`).join(', ')}`);
    }
    return lines.join('\n');
}
