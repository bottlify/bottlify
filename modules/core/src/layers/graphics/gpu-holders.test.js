/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What the ledger files each GPU object under (`webgpu/ledger.js` `holderOf`), for every
 * label the layer's sources give one: a label is read as it is written where the object
 * is made, `N` for each part filled in, and one that is not in the list below fails, so
 * that a new one is given its holder by a person and not by a pattern it happens to fit.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { holderOf } from './webgpu/ledger.js';

const TARGET = { format: 'rgba8unorm', usage: 0x17 };
const SAMPLED = { format: 'rgba8unorm', usage: 0x07 };
const BUFFER = { size: 16, usage: 0xa8 };
const COPIES = { size: 16, usage: 0x0c };
const MAPPED = { size: 16, usage: 0x09 };

/** The labels by holder, each group with how its objects are made. @type {[string, any, string[]][]} */
const LABELS = [
    ['guest texture', SAMPLED, ['texture', 'cube', 'volume', 'plain', 'target-snapshot',
        'd3d10:textureNd:N']],
    // A GL texture may be drawn into by a copy and is a texture all the same.
    ['guest texture', TARGET, ['gl-texture:N', 'gl-texture:N:own:N']],
    ['render target', TARGET, ['texture', 'd3d10:textureNd:N', 'target', 'depth', 'gl-depth',
        'gl-renderbuffer:N', 'probe-target', 'probe-depth', 'image:N']],
    ['swap chain', TARGET, ['swapchain', 'd3d10:back-buffer', 'd3d10:presented:N',
        'gl-colour', 'gl-colour-front', 'gl-shown[N]', 'ddraw-primary', 'graphics-worker-frame',
        'graphics-worker-newest', 'windows over process N', 'layer of process N',
        'desktop of process N', 'picture of process N in N', 'composed screen']],
    ['stand-in', TARGET, ['depth-stand-in', 'colour-stand-in', 'd3d10:stand-in:N',
        'd3d10:blind:N', 'd3d10:twin:N']],
    ['stand-in', SAMPLED, ['placeholder', 'placeholder:N', 'gl-spare-image:N', 'd3d10:depth-floats',
        'd3d10:unbound-uav:N', 'd3d10:unbound-texture:N']],
    ['stand-in', BUFFER, ['zero-stream', 'gl-zero-block', 'gl-spare-storage', 'scratch:zeros',
        'scratch:unbound-N', 'd3d10:unbound-vertices', 'd3d10:unbound-constants',
        'd3d10:unbound-buffer-view', 'd3d10:unbound-uav', 'd3d10:zero-word']],
    ['uniform ring', BUFFER, ['uniforms#N']],
    ['staging', COPIES, ['reinterpreted', 'staging:uploads', 'staging:shared', 'staging:blocks',
        'occlusion-resolve',
        'pass-times-resolve',
        'd3d10:ordered-write', 'd3d10:ordered-texels', 'd3d10:uav-clear-texels',
        'probe-copy', 'picked texels']],
    ['staging', MAPPED, ['copy-out', 'snapshot', 'depth-readback', 'occlusion', 'pass-times',
        'probe-host', 'graphics-worker-readback', 'screen read', 'picked']],
    ['buffer', BUFFER, ['vertices', 'indices', 'scratch-vertices', 'scratch-indices',
        'gl-scratch-vertices', 'gl-scratch-indices', 'gl-scratch-uniforms', 'gl-buffer:N',
        'gl-kept-client-range', 'gl:geometry:N', 'gl:feedback:counters', 'gl:tessellation:N',
        'gl:tessellation:args', 'd3d10:buffer#N', 'd3d10:buffer#N+', 'd3d10:buffer-view',
        'd3d10:indirect-args', 'd3d10:vertex-pull', 'd3d10:depth-readback', 'd3d10:depth-upload',
        'd3d10:uav-counter', 'd3d10:uav-words', 'd3d10:uav-words-view', 'd3d10:uav-clear',
        'd3d11:geometry:N', 'd3d11:geometry:params', 'd3d11:geometry:args',
        'd3d11:stream-output:counters', 'd3d11:tessellation:N', 'd3d11:tessellation:params',
        'd3d11:tessellation:args', 'd3d11:tessellation:indirect', 'depth-read', 'depth-write',
        'present-gamma', 'long-pass', 'probe-indices', 'probe-block', 'probe-quad',
        ...['indirect-limit', 'vertices', 'places', 'starts', 'counts', 'offsets', 'indices',
            'points', 'constants', 'patches', 'domain', 'args', 'captured'].map(name=>
            `scratch:${name}`)]],
];

/** A label handed on, which is listed where it is written, a number added to it or not. */
const HANDED_ON = /^(label|\w+Label\([\w.]+\)|`\$\{this\.label\}#\$\{this\.#state\.generation\+\+\}`)$/;

/** @param {string} source @param {number} from  past an opening bracket @returns {string} */
const within = (source, from)=>{
    let depth = 1;
    let at = from;
    for (; depth > 0; at++)
    {
        depth += '({'.includes(source[at]) ? 1 : ')}'.includes(source[at]) ? -1 : 0;
    }
    return source.slice(from, at - 1);
};

/** The string literals of an expression, `N` for what is filled in. @param {string} expression */
const literals = expression=>[...expression.matchAll(/`((?:\$\{[^}]*\}|[^`])*)`|'([^']*)'/g)]
    .map(found=>(found[1] ?? found[2]).replace(/\$\{[^}]*\}/g, 'N'));

/** Every label the sources give a GPU object, with where. @returns {Map<string, string>} */
function written(){
    /** @type {Map<string, string>} */
    const labels = new Map();
    const root = fileURLToPath(new URL('.', import.meta.url));
    for (const file of /** @type {string[]} */ (readdirSync(root, { recursive: true })))
    {
        if (!file.endsWith('.js') || /test\.js$|fixture\.js$|(fake|checked)-device|ledger/.test(file)
            || /^(ddraw|seam|gdi)\//.test(file))
        {
            continue;
        }
        const source = readFileSync(`${root}${file}`, 'utf8');
        const made = /(?:\b(?:backend|using|gpu|device|maker)|\(gpu\)|backend\(\)|services\.backend)\s*\.create(?:Surface|Texture|DynamicBuffer|Buffer|SwapChain)\(\{|\bmadeTexture\(\{/g;
        for (const call of source.matchAll(made))
        {
            const body = within(source, call.index + call[0].length);
            const label = /\blabel(?::\s*((?:`[^`]*`|'[^']*'|[^,])+)|\b)/.exec(body);
            assert.ok(label, `${file}: an object made with no label: ${body.slice(0, 80)}`);
            const expression = (label[1] ?? 'label').trim();
            if (HANDED_ON.test(expression))
            {
                continue;
            }
            const found = literals(expression.replace(/===\s*'[^']*'/g, ''));
            assert.ok(found.length > 0, `${file}: a label the test cannot read: ${expression}`);
            found.forEach(one=>labels.set(one, file));
        }
        // Those made once for each name.
        for (const [, name] of source.matchAll(/\w+Label = madeOnce\(\w+=>(`[^`]*`)\)/g))
        {
            literals(name).forEach(one=>labels.set(one, file));
        }
        // The rings and the passes' scratch buffers, named where they are asked for.
        for (const [, kind, name] of source.matchAll(/\b(ring|scratchOf)\((`[^`]*`|'[^'/]*')/g))
        {
            literals(name).forEach(one=>
                labels.set(kind === 'ring' ? one : `scratch:${one}`, file));
        }
    }
    return labels;
}

test('every label the layer gives a GPU object has its holder, given by a person', ()=>{
    const listed = new Set(LABELS.flatMap(([, , labels])=>labels));
    const labels = written();
    assert.deepEqual([...labels].filter(([label])=>!listed.has(label)), [],
        'labels with no holder in the list above');
    assert.deepEqual([...listed].filter(label=>!labels.has(label)), [], 'labels nothing gives');
    for (const [holder, how, group] of LABELS)
    {
        for (const label of group)
        {
            assert.equal(holderOf({ ...how, label }), holder, label);
        }
    }
});
