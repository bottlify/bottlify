/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/** WebGPU sink for the Rust GL worker. All GL records have already been decoded.
 * Native handles, shader translation and the device queue stay in this realm. */
import { linkStages, programOf } from './shaders.mjs';

const compare = ['never', 'less', 'equal', 'less-equal',
    'greater', 'not-equal', 'greater-equal', 'always'];
const blend = { 0: 'zero', 1: 'one', 768: 'src', 769: 'one-minus-src', 770: 'src-alpha',
    771: 'one-minus-src-alpha', 772: 'dst-alpha', 773: 'one-minus-dst-alpha', 774: 'dst',
    775: 'one-minus-dst' };
const operation = { 0: 'zero', 0x1e00: 'keep', 0x1e01: 'replace', 0x1e02: 'increment-clamp',
    0x1e03: 'decrement-clamp', 0x8507: 'increment-wrap', 0x8508: 'decrement-wrap' };
const addressMode = v=>v ? 'repeat' : 'clamp-to-edge';
const round4 = n=>(n+3) & ~3;
const P = 5024;
const R = 4864;
const A = 4880;
const UNIFORM = 2048;
const BYTES = 8 << 20;
export function createDevice(services, s, f, wasm){
    const { guest, run, gpuDevice: gpu } = services;
    const queue = gpu.queue;
    const backend = services.backend();
    const programs = new Map();
    const textures = new Map();
    const stores = new Map();
    const pipelines = new Map();
    const samplers = new Map();
    const kept = new Map();
    const retired = [];
    const colourFormat = 'rgba8unorm';
    const depthFormat = 'depth24plus-stencil8';
    const surface = backend.createSurface({ label: 'gl-rust', format: colourFormat,
        width: s[0], height: s[1] });
    const depth = gpu.createTexture({ format: depthFormat, size: [s[0], s[1]], usage: 16 });
    const depthView = depth.createView();
    const params = gpu.createBuffer({ size: BYTES, usage: 72 });
    const paramBase = run.place(BYTES, { name: 'gl' });
    const paramBytes = new Uint8Array(run.memory.buffer, paramBase, BYTES);
    const index = gpu.createBuffer({ size: BYTES, usage: 24 });
    const indexBase = run.place(BYTES, { name: 'gl' });
    const indices = new Uint32Array(run.memory.buffer, indexBase, BYTES/4);
    wasm.targets(s.byteOffset, paramBase, indexBase);
    const groups = new Map();
    let used = 0;
    let paramsUsed = 0;
    let encoder = null;
    let pass = null;
    let last = null;
    let issued = 0;
    let uploadAt = 0;
    let uploadBytes = 0;
    let error = null;
    const stats = ()=>({ submitted: issued, lists, pipelines: pipelines.size,
        programs: programs.size,
        images: textures.size, buffers: stores.size, error });
    const failed = event=>{
        error ??= event.error.message;
    };
    gpu.addEventListener('uncapturederror', failed);
    function commands(){
        return encoder ??= gpu.createCommandEncoder();
    }
    function end(){
        pass?.end();
        pass = null;
        last = null;
    }
    function begin(mask = 0){
        if (pass && !mask)
        {
            return pass;
        }
        end();
        pass = commands().beginRenderPass({ colorAttachments: [{ view: surface.view,
            loadOp: mask & 0x4000 ? 'clear' : 'load', storeOp: 'store',
            clearValue: [f[24], f[25], f[26], f[27]] }],
        depthStencilAttachment: { view: depthView,
            depthLoadOp: mask & 0x100 ? 'clear' : 'load', depthStoreOp: 'store',
            depthClearValue: f[22], stencilLoadOp: mask & 0x400 ? 'clear' : 'load',
            stencilStoreOp: 'store', stencilClearValue: s[21] } });
        return pass;
    }
    function flush(){
        end();
        if (encoder)
        {
            if (used)
            {
                queue.writeBuffer(index, 0, indices, 0, used);
            }
            if (paramsUsed)
            {
                queue.writeBuffer(params, 0, paramBytes, 0, paramsUsed);
            }
            queue.submit([encoder.finish()]);
            encoder = null;
        }
        for (const resource of retired)
        {
            resource.destroy();
        }
        retired.length = used = paramsUsed = 0;
    }
    const masks = new Map();
    function clear(mask){
        const x = s[R+4];
        const y = s[R+5];
        const w = s[R+6];
        const h = s[R+7];
        if (!w || !h)
        {
            return;
        }
        if (!x && !y && w === s[0] && h === s[1])
        {
            begin(mask);
            return;
        }
        const key = mask + ':' + f[22] + ':' + f[24] + ':' + f[25] + ':' + f[26] + ':' + f[27];
        let pipeline = masks.get(key);
        if (!pipeline)
        {
            const module = gpu.createShaderModule({ code: `
@vertex fn v(@builtin(vertex_index) n:u32) -> @builtin(position) vec4f {
    return vec4f(select(-1.,3.,n==1u),select(-1.,3.,n==2u),${f[22]},1.);
}
@fragment fn p() -> @location(0) vec4f {
    return vec4f(${f[24]},${f[25]},${f[26]},${f[27]});
}` });
            const face = { passOp: 'replace' };
            pipeline = gpu.createRenderPipeline({ layout: 'auto', vertex: { module },
                fragment: { module, targets: [{ format: colourFormat,
                    writeMask: mask & 0x4000 ? 15 : 0 }] },
                depthStencil: { format: depthFormat, depthCompare: 'always',
                    depthWriteEnabled: !!(mask & 0x100), stencilFront: face, stencilBack: face,
                    stencilWriteMask: mask & 0x400 ? 255 : 0 } });
            masks.set(key, pipeline);
        }
        const p = begin();
        p.setPipeline(pipeline);
        p.setViewport(0, 0, s[0], s[1], 0, 1);
        p.setScissorRect(x, y, w, h);
        p.setStencilReference(s[21]);
        p.draw(3);
        last = null;
    }
    function texture(id){
        let t = textures.get(id);
        if (!t)
        {
            t = { id };
            textures.set(id, t);
        }
        return t;
    }
    function allocate(t, w, h, cube, levels, format){
        if (t.gpu)
        {
            retired.push(t.gpu);
        }
        t.gpu = gpu.createTexture({ format, size: [w, h, cube ? 6 : 1], mipLevelCount: levels,
            usage: 7 });
        t.w = w;
        t.h = h;
        t.levels = levels;
        t.format = format;
        t.cube = cube;
        t.view = t.gpu.createView({ dimension: cube ? 'cube' : '2d' });
    }
    function sampler(t){
        const flags = s[253952+t.id];
        const key = (t.levels<<6) | flags;
        let result = samplers.get(key);
        if (!result)
        {
            result = gpu.createSampler({ addressModeU: addressMode(flags & 16),
                addressModeV: addressMode(flags & 32), addressModeW: 'clamp-to-edge',
                magFilter: flags & 1 ? 'linear' : 'nearest',
                minFilter: flags & 2 ? 'linear' : 'nearest',
                mipmapFilter: flags & 8 ? 'linear' : 'nearest',
                lodMaxClamp: flags & 4 ? t.levels - 1 : 0 });
            samplers.set(key, result);
        }
        return result;
    }
    function upload(w, i, compressed){
        const t = texture(s[23]);
        const target = w[i];
        const cube = target !== 0xde1;
        const face = cube ? target - 0x8515 : 0;
        const level = w[i+1];
        const fmt = w[i+2];
        const width = w[i+3];
        const height = w[i+4];
        if (!width || !height)
        {
            return;
        }
        const rgb = w[i+6] === 0x80e0 || w[i+6] === 0x1907;
        const block = fmt <= 0x83f1 ? 8 : 16;
        const bytes = compressed ? w[i+6] : round4(width*(rgb ? 3 : 4))*height;
        if (width > gpu.limits.maxTextureDimension2D || height > gpu.limits.maxTextureDimension2D
            || (compressed && (fmt < 0x83f0 || fmt > 0x83f3
                || bytes !== round4(width)*round4(height)*block/16))
            || (!compressed && w[i+7] !== 0x1401))
        {
            throw new Error('invalid texture level or unsupported pixel type');
        }
        const ptr = w[i+(compressed ? 7 : 8)];
        let data = ptr ? guest.view(ptr, bytes) : null;
        const rgba = 'rgba8unorm';
        const native = compressed && gpu.features.has('texture-compression-bc')
            && (level || !(width % 4 || height % 4));
        const format = native ? ['bc1-rgba-unorm', 'bc1-rgba-unorm',
            'bc2-rgba-unorm', 'bc3-rgba-unorm'][fmt-0x83f0] : rgba;
        if (!level && (!t.gpu || !cube || t.w !== width || t.h !== height))
        {
            const levels = 1 + Math.floor(Math.log2(Math.max(width, height)));
            allocate(t, width, height, cube, levels, format);
        }
        if (!t.gpu || level >= t.levels)
        {
            throw new Error('incomplete texture ' + t.id + ' level ' + level);
        }
        if (!data)
        {
            return;
        }
        let row = width*4;
        let x = width;
        let y = height;
        if (compressed && t.format !== rgba)
        {
            x = round4(width);
            y = round4(height);
            row = (x/4)*block;
        }
        else if (compressed || w[i+6] !== 0x1908 || fmt !== 0x8058)
        {
            const required = round4(bytes) + width*height*4;
            if (uploadBytes < required)
            {
                if (uploadAt)
                {
                    run.give(uploadAt);
                }
                uploadAt = run.place(required, { name: 'gl' });
                uploadBytes = required;
            }
            new Uint8Array(run.memory.buffer, uploadAt, bytes).set(data);
            const dst = uploadAt+round4(bytes);
            if (compressed)
            {
                wasm.unpack(uploadAt, dst, width, height, fmt);
            }
            else
            {
                wasm.rgba(uploadAt, dst, width, height, w[i+6], fmt);
            }
            data = new Uint8Array(run.memory.buffer, dst, width*height*4);
        }
        queue.writeTexture({ texture: t.gpu, mipLevel: level, origin: [0, 0, face] }, data,
            { bytesPerRow: row }, [x, y, 1]);
    }
    function writeStore(w, i, length, sub){
        const id = s[23];
        let store = stores.get(id);
        const size = w[i+(sub ? 2 : 1)];
        const offset = sub ? w[i+1] : 0;
        const address = w[i+(sub ? 3 : 2)];
        if (!sub)
        {
            if (store)
            {
                retired.push(store);
            }
            store = gpu.createBuffer({ size: Math.max(4, round4(size)), usage: 56 });
            stores.set(id, store);
        }
        if (!size || !address)
        {
            return;
        }
        if (!store || offset+size > store.size)
        {
            throw new Error('invalid buffer ' + id + ' at ' + offset + '+' + size);
        }
        if ((length-4)*4 >= size)
        {
            queue.writeBuffer(store, offset, w, i+4, round4(size)/4);
        }
        else
        {
            queue.writeBuffer(store, offset, guest.view(address, size));
        }
    }

    function createPipeline(id){
        const inputs = [];
        const buffers = [];
        for (let k = 0; k < 16; k++)
        {
            const a = A+k*8;
            if (!s[a+3])
            {
                continue;
            }
            const size = s[a+3];
            const format = s[a+4] === 0x1401 ? 'unorm8x4' : 'float32x' + size;
            buffers.push({ arrayStride: s[a+2],
                attributes: [{ shaderLocation: inputs.length, offset: 0, format }] });
            inputs.push({ slot: k, size });
        }
        const linked = linkStages(s, programs, inputs);
        const module = gpu.createShaderModule({ code: linked.code });
        const entries = [0, 17, 18].map((binding, k)=>({ binding, visibility: 3,
            buffer: { type: 'uniform', hasDynamicOffset: true, minBindingSize: k ? 512 : 1024 } }));
        for (const { unit, target } of linked.textures)
        {
            entries.push({ binding: 1+2*unit, visibility: 2,
                texture: { viewDimension: target === 'CUBE' ? 'cube' : '2d' } });
            entries.push({ binding: 2+2*unit, visibility: 2, sampler: {} });
        }
        const group = gpu.createBindGroupLayout({ entries });
        const face = at=>s[at] ? { compare: compare[s[at]-512],
            failOp: operation[s[at+4]], depthFailOp: operation[s[at+5]],
            passOp: operation[s[at+6]] } : {};
        const component = { srcFactor: blend[s[P+4]&65535], dstFactor: blend[s[P+4]>>>16] };
        const target = { format: colourFormat, writeMask: s[P] };
        if (s[P+4])
        {
            target.blend = { color: component, alpha: component };
        }
        const handle = gpu.createRenderPipeline({
            layout: gpu.createPipelineLayout({ bindGroupLayouts: [group] }),
            vertex: { module, buffers, entryPoint: 'vertexMain' },
            fragment: { module, targets: [target], entryPoint: 'fragmentMain' },
            primitive: { cullMode: !s[P+3] ? 'none' : s[P+3] === 0x405 ? 'back' : 'front' },
            depthStencil: { format: depthFormat, depthWriteEnabled: !!s[P+2],
                depthCompare: compare[s[P+1]-512], depthBias: f[P+5]|0,
                depthBiasSlopeScale: f[P+6], stencilFront: face(P+8), stencilBack: face(P+16),
                stencilReadMask: s[P+10], stencilWriteMask: s[P+11] },
        });
        const slot = run.place(linked.slots.byteLength + 32, { name: 'gl' });
        new Uint32Array(run.memory.buffer, slot, linked.slots.length).set(linked.slots);
        const kinds = new Uint32Array(run.memory.buffer, slot + linked.slots.byteLength, 8);
        kinds.fill(0);
        for (const { unit, target: kind } of linked.textures)
        {
            kinds[unit] = kind === 'CUBE' ? 2 : 1;
        }
        pipelines.set(id, { group, handle, slot, inputs, textures: linked.textures });
        return slot;
    }

    function bind(p, id){
        const entries = [0, 17, 18].map((binding, k)=>({ binding,
            resource: { buffer: params, size: k ? 512 : 1024 } }));
        for (const { unit } of p.textures)
        {
            const name = s[5376+unit];
            const t = textures.get(name);
            if (!t?.view)
            {
                throw new Error('incomplete sampled texture ' + name + ' at unit ' + unit);
            }
            entries.push({ binding: 1+unit*2, resource: t.view },
                { binding: 2+unit*2, resource: sampler(t) });
        }
        groups.set(id, gpu.createBindGroup({ layout: p.group, entries }));
    }

    // Only the transport's retained and directly lent index spans need a JS lookup.
    function retained(w, i, first, mode){
        const count = w[i+1];
        const address = w[i+3];
        let byCount = kept.get(address);
        if (!byCount)
        {
            byCount = new Map();
            kept.set(address, byCount);
        }
        if (mode === 2)
        {
            byCount.set(count, indices.slice(first, first+count));
            return;
        }
        if (mode === 3)
        {
            let owned = byCount.get(count);
            if (!owned)
            {
                owned = new Uint32Array(count);
                byCount.set(count, owned);
            }
            guest.snapshot(address, count*4, new Uint8Array(owned.buffer));
        }
        const source = byCount.get(count);
        if (!source)
        {
            throw new Error('missing retained indices at ' + address);
        }
        indices.set(source, first);
    }

    const offsets = new Uint32Array(3);
    const LIST = 229376;
    let lists = 0;
    function drawList(count){
        const p = begin();
        lists++;
        for (let at = LIST; at < LIST+count*48; at += 48)
        {
            const pipe = pipelines.get(s[at]);
            if (last !== pipe)
            {
                p.setPipeline(pipe.handle);
                last = pipe;
            }
            p.setViewport(s[at+8], s[at+9], s[at+10], s[at+11], f[at+6], f[at+7]);
            p.setScissorRect(s[at+12], s[at+13], s[at+14], s[at+15]);
            p.setStencilReference(s[at+5]);
            offsets[0] = s[at+2];
            offsets[1] = offsets[0]+1024;
            offsets[2] = offsets[0]+1536;
            p.setBindGroup(0, groups.get(s[at+1]), offsets, 0, 3);
            paramsUsed = offsets[0]+UNIFORM;
            for (let k = 0; k < pipe.inputs.length; k++)
            {
                const a = at+16+2*k;
                const buffer = stores.get(s[a]);
                if (!buffer)
                {
                    throw new Error('missing vertex buffer ' + s[a]);
                }
                p.setVertexBuffer(k, buffer, s[a+1]);
            }
            p.setIndexBuffer(index, 'uint32');
            p.drawIndexed(s[at+4], 1, s[at+3]);
            used = s[at+3]+s[at+4];
            issued++;
        }
    }


    function copy(w, i, allocateImage){
        end();
        const t = texture(s[23]);
        const dx = allocateImage ? 0 : w[i+2];
        const dy = allocateImage ? 0 : w[i+3];
        const x = w[i+(allocateImage ? 3 : 4)];
        const y = w[i+(allocateImage ? 4 : 5)];
        const width = w[i+(allocateImage ? 5 : 6)];
        const height = w[i+(allocateImage ? 6 : 7)];
        if (allocateImage)
        {
            allocate(t, width, height, false, 1, colourFormat);
        }
        const enc = commands();
        const cols = Math.min(width, t.w - dx, s[0]-x);
        const rows = Math.min(height, t.h - dy, s[1]-y);
        if (cols <= 0)
        {
            return;
        }
        for (let row = 0; row < rows; row++)
        {
            enc.copyTextureToTexture({ texture: surface.texture, origin: [x, s[1]-y-row-1] },
                { texture: t.gpu, origin: [dx, dy+row], mipLevel: w[i+1] }, [cols, 1]);
        }
    }

    async function read(x, y, width, height, fmt){
        end();
        const pitch = Math.ceil(width*4/256)*256;
        const buffer = gpu.createBuffer({ size: pitch*height, usage: 9 });
        commands().copyTextureToBuffer({ texture: surface.texture, origin: [x, s[1]-y-height] },
            { buffer, bytesPerRow: pitch }, [width, height]);
        flush();
        await buffer.mapAsync(1);
        const bytes = new Uint8Array(buffer.getMappedRange());
        const channels = fmt === 0x1907 ? 3 : 4;
        const result = new Uint8Array(width*height*channels);
        let k = 0;
        for (let j = height-1; j >= 0; j--)
        {
            for (let i = 0; i < width; i++)
            {
                for (let c = 0; c < channels; c++)
                {
                    result[k++] = bytes[j*pitch+i*4+c];
                }
            }
        }
        buffer.unmap();
        buffer.destroy();
        return result;
    }

    return { stats, flush,
        close(){
            flush();
            for (const p of pipelines.values())
            {
                run.give(p.slot);
            }
            for (const t of textures.values())
            {
                t.gpu?.destroy();
            }
            for (const store of stores.values())
            {
                store.destroy();
            }
            if (uploadAt)
            {
                run.give(uploadAt);
            }
            run.give(paramBase);
            run.give(indexBase);
            gpu.removeEventListener('uncapturederror', failed);
            index.destroy();
            params.destroy();
            depth.destroy();
            backend.destroyTexture(surface.texture);
        },
        issue(op, w, i, length, mode){
            switch (op)
            {
                case 1: clear(w[i]); break;
                case 3: case 4: writeStore(w, i, length, op === 4); break;
                case 5: drawList(length); break;
                case 13: return createPipeline(mode);
                case 14: bind(pipelines.get(length), mode); break;
                case 15: groups.clear(); break;
                case 16: flush(); break;
                case 17: retained(w, i, length, mode); break;
                case 6: case 7: copy(w, i, op === 7); break;
                case 8: case 9: upload(w, i, op === 9); break;
                case 10: {
                    const source = guest.view(w[i+3], w[i+2]);
                    programs.set(s[23], programOf(source));
                    break;
                }
                case 11: {
                    flush();
                    const frame = backend.beginFrame();
                    frame.present(surface);
                    frame.end();
                    break;
                }
                case 12: return read(w[i], w[i+1], w[i+2], w[i+3], w[i+4]);
                default: throw new Error('bad GPU opcode ' + op);
            }
        },
    };
}
