/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { wholeView } from '../../../system/buffer-now.js';
import { putBytes } from '../../../system/byte-source.js';
import { ShaderStage, TextureUsage } from '../webgpu/gpu-flags.js';
import { HANDED } from '../internal/handed.js';
import { textureBytes } from '../webgpu/ledger.js';

// Hardware-facing part only. Wasm owns format, conversion, sampler and target decisions.
const formats = [null, 'bgra8unorm', 'rgba8unorm', 'depth24plus-stencil8', 'rg16float',
    'rgba16float', 'r32float', 'bc1-rgba-unorm', 'bc2-rgba-unorm', 'bc3-rgba-unorm',
    'bc5-rg-unorm', 'rgba8snorm', 'depth24plus', 'depth16unorm',
    'r16float', 'rg32float', 'rgba32float', 'rg8unorm'];
// View aliases share the underlying GPU storage. Only colour formats with
// a compatible sRGB twin permit decode-before-filter sampling.
const twins = formats.map((format, i)=>[1, 2, 7, 8, 9].includes(i) ? [format + '-srgb'] : []);
/** @param {number} value  the core's `default_depth_format` of it @param {any} format */
export function depthFormatOf(value, format){
    if (value < 0)
    {
        throw new RangeError('Unsupported D3D9 depth format ' + format);
    }
    return formats[value];
}
const dimensions = [null, '2d', '2d', 'cube', '3d'];
const modes = ['clamp-to-edge', 'repeat', 'mirror-repeat', 'clamp-to-edge'];
const filter = ['nearest', 'nearest', 'linear', 'linear'];
/**
 * @param {any} device @param {any} core @param {any} stats @param {any} options
 * @param {any} color @param {any} depth @param {any} checked @param {any} word
 * @param {any} [regenerate] @param {any} [commands] @param {any} [stageTexels]
 */
export function imageAdapter(device, core, stats, options, color, depth, checked, word,
    regenerate, commands, stageTexels)
{
    const full = device.features?.has('float32-filterable')
        && device.features.has('float32-blendable');
    const blocks = options.compressedTextures !== false
        && device.features?.has('texture-compression-bc');
    const features = (blocks ? 1 : 0) | (full ? 2 : 0);
    const images = new Map(), surfaces = new Map(), samplers = new Map(), layouts = new Map();
    const groups = new Map();
    stats.liveTextureGroups = stats.peakTextureGroups = stats.textureGroupEvictions = 0;
    /**
     * A view change only retires the bind groups that reference that texture.
     * Reverse links have the same lifetime and limit as the group cache.
     *
     * @param {number} key
     */
    function retire(key){
        const { refs } = groups.get(key);
        for (let i = 0; i < refs.length; i += 2)
        {
            refs[i].keys.delete(key);
        }
        groups.delete(key);
        stats.liveTextureGroups = groups.size;
    }
    /** @param {any} t */
    function unlink(t){
        if (t.keys)
        {
            for (const key of t.keys)
            {
                retire(key);
            }
        }
    }
    const fallback = { color: { gpu: color, view: color.createView() },
        depth: { gpu: depth, view: depth.createView() } };
    let hasDefaults = false;
    const invalid = ()=>{ throw new RangeError('Bad D3D9 texture, surface or level'); };
    /** @param {number} id */
    const get = id=>images.get(id) ?? invalid();
    // The submit being kept, and in each image the last one with a command
    // of it: a write goes ahead of every command kept.
    let kept = 1;
    /** @param {any} refs */
    function markRead(refs){
        for (let i = 0; i < refs.length; i += 2) refs[i].read = kept;
    }
    /**
     * @param {number} id @param {number} width @param {number} height @param {number} d
     * @param {number} levels @param {number} kind @param {number} usage @param {number} fmt
     * @param {number} pool @param {any} [mipFilter]
     */
    function make(id, width, height, d, levels, kind, usage, fmt, pool, mipFilter){
        const ptr = checked(core.create_image(word(id), word(width), word(height), word(d),
            word(levels), kind, word(usage), word(fmt), word(pool), features));
        const meta = new Uint32Array(core.memory.buffer, ptr, 14);
        /** @type {any} */
        const format = formats[meta[8]];
        const faces = kind === 3 ? 6 : 1;
        levels = meta[4];
        const gpuLevels = usage & 0x400 ? checked(core.gpu_mip_levels(id)) : levels;
        const autoGen = gpuLevels > levels;
        const isDepth = format.startsWith('depth');
        // Whole depth copies use COPY_DST. Never upload depth24plus guest
        // bytes using writeTexture, which WebGPU does not permit.
        let flags = TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_SRC | TextureUsage.COPY_DST;
        if (usage & 3 || autoGen)
        {
            flags |= TextureUsage.RENDER_ATTACHMENT;
        }
        const image = { id, width, height, d, gpu: null, view: null, kind, levels, faces,
            gpuLevels, autoGen, mipFilter,
            usage, pool, fmt, flags, format, base: 0, depthOnly: isDepth && kind !== 1,
            none: fmt === 1280070990,
            gpuFormat: meta[8], outputUnit: meta[12] ? core.converted_unit(meta[12]) : 0,
            unit: meta[10], block: meta[9], convert: meta[12], refs: 1, lod: 0,
            keys: null, dirty: false, read: 0, pending: new Uint8Array(levels * faces) };
        // One of the system's memory or the scratch pool fills others, from where it lies in the
        // program's: a command that only names it gives it none of the GPU's. A managed one has
        // it from its first draw.
        if (pool === 0 || kind === 1 || usage & 3)
        {
            allocate(image, 0);
        }
        if (options.readTexture && kind !== 1 && !isDepth && !(usage & 3))
        {
            image.pending.fill(1);
            image.dirty = true;
        }
        (kind === 1 ? surfaces : images).set(id, image);
        stats.liveImages++;
    }
    /** @param {any} t */
    function view(t){
        t.srgbView = null;
        t.footprint = t.srgbFootprint = null;
        t.view = t.gpu.createView({ dimension: dimensions[t.kind], baseMipLevel: t.lod - t.base,
            aspect: t.depthOnly ? 'depth-only' : 'all' });
    }
    /** @param {any} t @param {number} level @param {number} block */
    function extent(t, level, block){
        return [Math.ceil(Math.max(1, t.width >> level) / block) * block,
            Math.ceil(Math.max(1, t.height >> level) / block) * block,
            Math.max(1, t.d >> level) * t.faces];
    }
    /**
     * A managed texture can start at its first visible level. Grow towards
     * level zero on demand, retaining writes to all previously resident mips.
     *
     * @param {any} t @param {number} base
     */
    function allocate(t, base){
        const block = t.convert ? 1 : t.block;
        // BC base dimensions must be block aligned. Never round up the logical size.
        if (block > 1)
        {
            while (base && ((t.width >> base) % 4 || (t.height >> base) % 4
                || !(t.width >> base) || !(t.height >> base)))
            {
                base--;
            }
        }
        const gpu = device.createTexture({ format: t.format, size: extent(t, base, 1),
            label: t.kind === 1 ? 'surface' : t.kind === 3 ? 'cube'
                : t.kind === 4 ? 'volume' : 'texture',
            mipLevelCount: t.gpuLevels - base, dimension: t.kind === 4 ? '3d' : '2d',
            usage: t.flags, viewFormats: twins[t.gpuFormat] });
        if (t.gpu)
        {
            // Only managed, non-renderable images start above mip zero. The
            // copy takes its turn among the kept commands, and what is written
            // to the new image follows it there.
            const encoder = commands();
            for (let level = t.base; level < t.levels; level++)
            {
                encoder.copyTextureToTexture({ texture: t.gpu, mipLevel: level - t.base },
                    { texture: gpu, mipLevel: level - base }, extent(t, level, block));
            }
            t.read = kept;
            superseded.push(t.gpu);
            unlink(t);
        }
        t.gpu = gpu;
        t.base = base;
        view(t);
    }
    /** @param {any} t @param {number} level @param {number} face */
    function checkLevel(t, level, face){
        if (word(level) >= t.levels || word(face) >= t.faces)
        {
            invalid();
        }
    }
    /**
     * The queue's write goes ahead of every kept command, so an image one of
     * them reads or fills is written by a command after it.
     *
     * @param {any} t @param {any} to @param {Uint8Array} source @param {any} layout
     * @param {number[]} size @param {number} rowBytes @param {number} rows
     */
    function put(t, to, source, layout, size, rowBytes, rows){
        if (t.read === kept)
        {
            stageTexels(to, source, layout, size, rowBytes, rows);
        }
        else
        {
            device.queue.writeTexture(to, source, layout, size);
        }
        stats.textureWrites++;
    }
    // What `write` says of each part, filled again: read at the call, or copied by a kept one.
    /** @type {{ texture: any, mipLevel: number, origin: number[] }} */
    const to = { texture: null, mipLevel: 0, origin: [0, 0, 0] };
    const shape = { offset: 0, bytesPerRow: 0, rowsPerImage: 0 };
    const extents = [0, 0, 1];
    /** @param {number} offset @param {number} pitch @param {number} rows */
    const layoutOf = (offset, pitch, rows)=>{
        shape.offset = offset;
        shape.bytesPerRow = pitch;
        shape.rowsPerImage = rows;
        return shape;
    };
    /** @param {number[]} out @param {number} x @param {number} y @param {number} z */
    const three = (out, x, y, z)=>{
        out[0] = x;
        out[1] = y;
        out[2] = z;
        return out;
    };
    const memoryBytes = wholeView(Uint8Array, ()=>core.memory);
    /** @param {number} id @param {number} level @param {any} bytes @param {number} pitch */
    function write(id, level, bytes, pitch, face = 0, slicePitch = 0, t = get(id),
        left = 0, top = 0, width = 0, height = 0, slice = -1)
    {
        checkLevel(t, level, face);
        const w = width || Math.max(1, t.width >> level);
        const h = height || Math.max(1, t.height >> level);
        const layers = slice < 0 ? Math.max(1, t.d >> level) : 1;
        const cols = Math.ceil(w / t.block), rows = Math.ceil(h / t.block);
        const row = cols * t.unit;
        pitch ||= row;
        slicePitch ||= pitch * rows;
        if (!(bytes instanceof Uint8Array) || word(pitch) < row || word(slicePitch) < pitch * rows
            || bytes.byteLength < slicePitch * (layers - 1) + pitch * (rows - 1) + row)
        {
            invalid();
        }
        if (!t.gpu || t.base > level)
        {
            allocate(t, Math.min(t.lod, level));
        }
        to.texture = t.gpu;
        to.mipLevel = level - t.base;
        three(to.origin, left, top, slice < 0 ? face : slice);
        if (!t.convert && slicePitch % pitch === 0)
        {
            put(t, to, bytes, layoutOf(0, pitch, slicePitch / pitch),
                three(extents, cols * t.block, rows * t.block, layers), row, rows);
        }
        else
        {
            const chunk = core.texel_capacity(), step = Math.floor(chunk / pitch);
            if (!step)
            {
                invalid();
            }
            for (let z = 0; z < layers; z++)
            {
                to.origin[2] = z + (slice < 0 ? face : slice);
                for (let y = 0; y < rows; y += step)
                {
                    const count = Math.min(step, rows - y);
                    const offset = slicePitch * z + pitch * y;
                    to.origin[1] = top + y * t.block;
                    if (t.convert)
                    {
                        const whole = memoryBytes();
                        putBytes(whole, core.texels(), bytes, offset, (count - 1) * pitch + row);
                        const at = checked(core.convert_texels(t.convert, cols, count, pitch));
                        const wide = cols * t.block * t.outputUnit;
                        const high = Math.min(h - y * t.block, count * t.block);
                        put(t, to, whole, layoutOf(at, wide, high),
                            three(extents, w, high, 1), wide, high);
                    }
                    else
                    {
                        put(t, to, bytes, layoutOf(offset, pitch, count),
                            three(extents, cols * t.block, count * t.block, 1), row, count);
                    }
                }
            }
        }
        t.pending[face * t.levels + level] = 0;
        if (t.sent)
        {
            t.sent[face * t.levels + level] = 1;
        }
        if (t.autoGen)
        {
            t.dirty = true;
        }
    }
    /** @param {any} t @param {number} level @param {number} x @param {number} y
     * @param {number} w @param {number} h */
    const partial = (t, level, x, y, w, h)=>x || y || w !== Math.max(1, t.width >> level)
        || h !== Math.max(1, t.height >> level);
    /**
     * Whether just these bytes of a row were handed over, and neither of their neighbours.
     *
     * @param {any} handed @param {number} at @param {number} first @param {number} n
     * @param {number} unit @param {number} row
     */
    const stretch = (handed, at, first, n, unit, row)=>handed(at + first, n) === HANDED.ALL
        && (first === 0 || handed(at + first - unit, unit) !== HANDED.ALL)
        && (first + n === row || handed(at + first + n, unit) !== HANDED.ALL);
    /**
     * The GPU keeps the gaps. A later guest write there may already belong to another call.
     *
     * @param {any} t @param {number} level @param {number} face @param {any} source
     * @param {number} x @param {number} y @param {number} w @param {number} h
     */
    function takeRows(t, level, face, source, x, y, w, h){
        const { base, pitch, slicePitch, loans, reuse } = source;
        const { handed, tookIn, guest } = loans;
        const { block, unit } = t;
        w ||= Math.max(1, t.width >> level);
        h ||= Math.max(1, t.height >> level);
        const row = Math.ceil(w / block) * unit;
        const rows = Math.ceil(h / block);
        const layers = Math.max(1, t.d >> level);
        const start = base + y / block * pitch + x / block * unit;
        const length = (layers - 1) * slicePitch + (rows - 1) * pitch + row;
        const has = handed(start, length);
        // An unwritten compressed block can decode to opaque black. Convert its
        // initial zeros once, preserving resident texels on every later partial upload.
        const place = face * t.levels + level;
        const fresh = t.convert && (t.sent ??= new Uint8Array(t.pending.length))[place] === 0;
        if (fresh && loans.readHanded && has !== HANDED.ALL)
        {
            const bytes = loans.readHanded(start, length, reuse(length));
            write(t.id, level, bytes, pitch, face, slicePitch, t, x, y, w, h);
            tookIn?.(start, length);
            return true;
        }
        if (has === HANDED.NONE)
        {
            return false;
        }
        if (has === HANDED.ALL)
        {
            const bytes = guest.view(start, length, pitch, row, reuse);
            write(t.id, level, bytes, pitch, face, slicePitch, t, x, y, w, h);
        }
        else
        {
            for (let z = 0; z < layers; z++)
            {
                for (let r = 0; r < rows; r++)
                {
                    const at = start + z * slicePitch + r * pitch;
                    for (let i = 0; i < row; i += unit)
                    {
                        const first = i;
                        while (i < row && handed(at + i, unit) === HANDED.ALL)
                        {
                            i += unit;
                        }
                        const n = i - first;
                        // Rows with the same stretch handed over go in one write, the first's.
                        if (n === 0 || r > 0 && stretch(handed, at - pitch, first, n, unit, row))
                        {
                            continue;
                        }
                        let high = 1;
                        while (r + high < rows
                            && stretch(handed, at + high * pitch, first, n, unit, row))
                        {
                            high++;
                        }
                        // What lies between the rows was not handed over, and may be nowhere.
                        const bytes = reuse(high * n) ?? new Uint8Array(high * n);
                        for (let k = 0; k < high; k++)
                        {
                            guest.snapshot(at + k * pitch + first, n, bytes, k * n);
                        }
                        write(t.id, level, bytes, n, face, high * n, t, x + first / unit * block,
                            y + r * block, Math.min(n / unit * block, w - first / unit * block),
                            Math.min(high * block, h - r * block), t.kind === 4 ? z : -1);
                    }
                }
            }
        }
        tookIn?.(start, length);
        return true;
    }
    /**
     * A level nobody wrote: zeros in its own format, which the GPU's zeros are not once it is
     * stored in another (DXT1's are opaque black).
     *
     * @param {any} t @param {number} level @param {number} face
     */
    function blank(t, level, face){
        const place = face * t.levels + level;
        if (!t.convert || t.sent?.[place])
        {
            return;
        }
        const w = Math.max(1, t.width >> level), h = Math.max(1, t.height >> level);
        const cols = Math.ceil(w / t.block), rows = Math.ceil(h / t.block);
        const pitch = cols * t.unit, wide = cols * t.block * t.outputUnit;
        const step = Math.min(rows, Math.floor(core.texel_capacity() / pitch));
        memoryBytes().fill(0, core.texels(), core.texels() + step * pitch);
        const offset = checked(core.convert_texels(t.convert, cols, step, pitch));
        const texels = memoryBytes();
        for (let z = 0; z < Math.max(1, t.d >> level); z++)
        {
            for (let y = 0; y < h; y += step * t.block)
            {
                const high = Math.min(h - y, step * t.block);
                put(t, { texture: t.gpu, mipLevel: level - t.base, origin: [0, y, z + face] },
                    texels, { offset, bytesPerRow: wide }, [w, high], wide, high);
            }
        }
        (t.sent ??= new Uint8Array(t.pending.length))[place] = 1;
    }
    /** @type {any} */
    let regionWords;
    /** @param {any} t @param {number} level @param {number} face */
    function readLevel(t, level, face){
        const place = face * t.levels + level;
        const part = t.pending[place] === 2 ? t.parts : null;
        const at = place * 4;
        const x = part ? part[at] : 0, y = part ? part[at + 1] : 0;
        const w = part ? part[at + 2] : 0, h = part ? part[at + 3] : 0;
        const data = part ? options.readTexture?.(t.id, level, face, x, y, w, h)
            : options.readTexture?.(t.id, level, face);
        let sent = !!data;
        if (data?.loans)
        {
            sent = takeRows(t, level, face, data, x, y, w, h);
        }
        else if (data)
        {
            write(t.id, level, data.bytes, data.pitch, face, data.slicePitch, t, x, y, w, h);
        }
        else
        {
            blank(t, level, face);
        }
        t.pending[place] = 0;
        return sent;
    }
    /** @param {any} t */
    function ready(t){
        for (let at = 0; at < t.pending.length; at++)
        {
            if (t.pending[at] && at % t.levels >= t.lod)
            {
                const level = at % t.levels, face = Math.floor(at / t.levels);
                readLevel(t, level, face);
            }
        }
        // Both cold bindings and cache hits arrive here on the first read
        // after a write. Upload every pending cube face before making mips.
        if (t.autoGen)
        {
            regenerate(t, t.mipFilter?.() !== 1);
        }
        t.dirty = false;
    }
    /** On the GPU with all that was written of it. @param {any} t */
    function up(t){
        t.gpu || allocate(t, t.lod);
        t.dirty && ready(t);
    }
    /** @param {any} t */
    function destroyTexture(t){
        if (options.sharing?.leave(t))
        {
            return;
        }
        options.onScreen?.overwriting(t);
        t.destroy();
    }
    /** @param {any} t */
    function drop(t){
        if (!--t.refs)
        {
            if (t.read === kept && t.gpu)
            {
                superseded.push(t.gpu);
            }
            else if (t.gpu)
            {
                destroyTexture(t.gpu);
            }
            stats.liveImages--;
        }
    }
    /** @param {any} table @param {number} id */
    function release(table, id){
        const t = table.get(id) ?? invalid();
        checked(core.release_image(id));
        unlink(t);
        table.delete(id);
        drop(t.parent ?? t);
    }
    const blanks = new Map();
    /** @param {number} kind */
    function unbound(kind){
        let t = blanks.get(kind);
        if (!t)
        {
            // The JS renderer samples opaque black from an empty slot or a
            // texture whose dimensionality does not match the shader.
            const layers = kind === 3 ? 6 : 1;
            const size = [1, 1, layers];
            const gpu = device.createTexture({ format: 'rgba8unorm', size,
                dimension: kind === 4 ? '3d' : '2d',
                usage: TextureUsage.TEXTURE_BINDING | TextureUsage.COPY_DST });
            device.queue.writeTexture({ texture: gpu }, new Uint32Array(layers).fill(0xff000000),
                { bytesPerRow: 4, rowsPerImage: 1 }, size);
            t = { gpu, id: 0, lod: 0, kind, view: gpu.createView({ dimension: dimensions[kind] }) };
            blanks.set(kind, t);
        }
        return t;
    }
    /** @param {number} bits */
    function anisotropic(bits){
        return (bits >> 10 & 3) && (bits >> 12 & 31) >= 2
            && ((bits >> 6 & 3) === 3 || (bits >> 8 & 3) === 3);
    }
    /** @param {number} bits @param {number} lod @param {number} whole */
    function sampler(bits, lod, whole){
        // Use a view-relative clamp. MIPFILTER=NONE selects the texture's
        // own finest level and ignores MAXMIPLEVEL.
        const finest = Math.max(lod, bits >>> 24 & 31);
        const clamp = whole ? finest : finest - lod;
        bits = bits & 0xffffff | clamp << 24;
        let s = samplers.get(bits);
        if (!s)
        {
            const mag = bits >> 6 & 3, min = bits >> 8 & 3, mip = bits >> 10 & 3;
            const rawDepth = (bits >>> 17 & 127) === 64;
            const aniso = !rawDepth && anisotropic(bits);
            s = device.createSampler({ addressModeU: modes[bits & 3],
                addressModeV: modes[bits >> 2 & 3], addressModeW: modes[bits >> 4 & 3],
                minFilter: rawDepth ? 'nearest' : aniso ? 'linear' : filter[min],
                magFilter: rawDepth ? 'nearest' : aniso ? 'linear' : filter[mag],
                mipmapFilter: rawDepth ? 'nearest' : aniso ? 'linear' : filter[mip],
                lodMinClamp: mip ? clamp : 0, lodMaxClamp: mip ? 32 : 0,
                maxAnisotropy: aniso ? bits >> 12 & 31 : 1,
                compare: (bits >>> 17 & 127) === 1 ? 'less-equal' : undefined });
            samplers.set(bits, s);
        }
        return s;
    }
    const fixedStages = [null, null, 'shade2d', 'shadeCube', 'shadeVolume'].map(
        (fixed, kind)=>({ fixed, reads: [kind << 8], signature: fixed, base: kind*2 - 3 }));
    const shadowStage = { fixed: 'shadeShadow', reads: [512], signature: 'shadeShadow', base: 1 };
    const fixedTypes = [null, 'Shadow', 'Color', 'Cube', 'Volume'];
    /** @type {any[]} */
    const pairs = [];
    /** @param {number} first @param {number} second */
    function fixedPair(first, second){
        const index = first * 5 + second;
        if (!pairs[index])
        {
            const fixed = first === 2 && second === 2 ? 'shadePair'
                : first === 1 && second === 1 ? 'shadeShadowPair'
                    : 'shade' + fixedTypes[first] + fixedTypes[second];
            // Comparison views and ordinary color views both bind 2D textures.
            const reads = [Math.max(2, first) << 8, (Math.max(2, second) << 8) | 1];
            pairs[index] = { fixed, reads, signature: fixed, base: 1 };
        }
        return pairs[index];
    }
    /**
     * @param {any} state @param {number} at @param {any} layout @param {any} vertex
     * @param {any} vtf
     */
    function fixedBinding(state, at, layout, vertex, vtf){
        const image = state[at+5] ? get(state[at+5]) : null;
        // The sampler modes in Rust's binding snapshot distinguish comparison
        // textures from INTZ, which must never use a comparison sampler.
        const firstMode = state[at+25] >>> 17 & 127;
        if (firstMode === 64)
        {
            return null;
        }
        const next = state[at+110] && state[at+6] ? get(state[at+6]) : null;
        const secondMode = state[at+26] >>> 17 & 127;
        // The first combiner can use only a constant or diffuse colour.
        // Keep the second texture in slot one and bind a blank for slot zero.
        const both = next && secondMode !== 64;
        if (!both && !image)
        {
            return null;
        }
        const stage = both ? fixedPair(firstMode === 1 ? 1 : image?.kind ?? 2,
            secondMode === 1 ? 1 : next.kind)
            : firstMode === 1 ? shadowStage : fixedStages[image.kind];
        const info = vertex ? stage.post ??= { ...stage, fixed: 'post_' + stage.fixed,
            signature: 'post/' + stage.signature } : stage;
        return binding(info, state, at, layout, vertex, vtf);
    }
    const noPixelReads = { reads: [], signature: 'none' };
    /**
     * Share one texture group across stages. Rust packs vertex samplers
     * 257..260 into slots 16..19 of the binding snapshot. Keep the original
     * shader metadata stage-local and ordered exactly like the WGSL bindings.
     *
     * @param {any} ps @param {any} vs
     */
    function linked(ps, vs){
        const pairsHere = vs.pairs ??= new WeakMap();
        let info = pairsHere.get(ps);
        if (!info)
        {
            const reads = [...ps.reads, ...vs.reads.map((/** @type {any} */ read)=>read + 16)];
            info = { reads, fixed: ps.fixed, base: ps.base, start: ps.reads.length,
                explicit: ps.explicit | (vs.explicit << 16), salt: ps.salt,
                signature: ps.signature + '/vs/' + vs.signature };
            pairsHere.set(ps, info);
        }
        return info;
    }
    /**
     * Whether a read takes the texture bound: one of its own kind, or of those the core names
     * for it beside (`read_as`), which depth, with its own layouts, is not.
     *
     * @param {any} bound @param {number} read  the slot, the kind, and the kinds taken as bits
     */
    function accepts(bound, read){
        return bound.kind === (read >> 8 & 255)
            || (!bound.depthOnly && (read >>> 16 + bound.kind & 1) !== 0);
    }
    /**
     * @param {any} ps @param {any} state @param {number} at @param {any} vsLayout
     * @param {any} psLayout @param {any} [vtf]
     */
    function binding(ps, state, at, vsLayout, psLayout, vtf){
        if (vtf)
        {
            ps = linked(ps ?? noPixelReads, vtf);
        }
        const base = ps.base ?? 0;
        const reads = ps.reads;
        const start = ps.start ?? reads.length;
        // Hash into a small bounded cache. Check the original words on
        // a hit, so a collision can only cause a rebind, never a wrong draw.
        // The same texture may be used by a fixed stage, a texld and a texldl
        // in successive draws. Hash the shader layout too, avoiding eviction
        // of a still-valid group on every switch.
        let key = (ps.explicit ?? 0) ^ (base << 16) ^ (ps.salt ?? 0)
            ^ (ps.fixed && psLayout ? 1 << 20 : 0);
        for (let i = 0; i < reads.length; i++)
        {
            const slot = reads[i] & 255;
            key = Math.imul(key ^ reads[i], 16777619);
            key = Math.imul(key ^ state[at + 5 + slot], 16777619);
            key = Math.imul(key ^ state[at + 25 + slot], 16777619);
        }
        // A small number: a hash past 2^30 is an object of V8's at each draw.
        key >>>= 2;
        let cached = groups.get(key);
        if (cached?.signature === ps.signature)
        {
            // Release and view changes unlink every dependent group before
            // an id can be reused. In-place writes keep the same view.
            const refs = cached.refs;
            let i = 0, dirty = false;
            for (; i < reads.length; i++)
            {
                const slot = reads[i] & 255;
                const t = refs[2*i];
                const id = state[at + 5 + slot];
                let bits = state[at + 25 + slot];
                if (!t.id)
                {
                    // A missing or wrong-dimensional texture sampled the blank.
                    // Recheck the live handle as its old id can now refer to a
                    // matching texture. Blank views never carry depth state.
                    if (id && accepts(get(id), reads[i]))
                    {
                        break;
                    }
                    bits &= ~(127 << 17);
                }
                else if (t.id !== id)
                {
                    break;
                }
                if (refs[2*i+1] !== bits)
                {
                    break;
                }
                dirty ||= t.dirty;
            }
            if (i === reads.length)
            {
                if (dirty)
                {
                    for (let j = 0; j < refs.length; j += 2)
                    {
                        if (refs[j].dirty)
                        {
                            ready(refs[j]);
                        }
                    }
                }
                stats.textureGroupHits++;
                markRead(refs);
                return cached;
            }
        }
        let depthMask = 0, rawDepthMask = 0, crossed = 0;
        const refs = [];
        let footprints = 0;
        for (let i = 0; i < reads.length; i++)
        {
            const slot = reads[i] & 255;
            const id = state[at + 5 + slot];
            const kind = reads[i] >> 8 & 255;
            const bound = id ? get(id) : null;
            const t = bound && accepts(bound, reads[i]) ? bound : unbound(kind);
            bound && t !== bound && options.unlikeTexture?.(`a ${dimensions[bound.kind]} texture at`
                + ` stage ${slot} is read as black: the shader declares ${dimensions[kind]}`);
            if (t.kind !== kind)
            {
                crossed |= 1 << i;
            }
            const bits = state[at + 25 + slot] & (t === bound ? -1 : ~(127 << 17));
            // Anisotropic taps depend on the original texel footprint, even
            // when SetLOD keeps the finer levels out of the selected range.
            // Expose the full chain only to implicit reads. Leave uploads
            // deferred and keep explicit LOD and fixed shaders view-relative.
            const footprint = t.lod && t.kind === 2 && !t.depthOnly && !ps.fixed && i < start
                && !(ps.explicit & 1 << slot) && anisotropic(bits);
            if (footprint)
            {
                footprints |= 1 << i;
            }
            footprint && (!t.gpu || t.base) && allocate(t, 0);
            up(t);
            if ((bits >>> 17 & 127) === 1)
            {
                depthMask |= 1 << i;
            }
            else if ((bits >>> 17 & 127) === 64)
            {
                rawDepthMask |= 1 << i;
            }
            refs.push(t, bits);
        }
        if (cached && groups.has(key))
        {
            retire(key);
        }
        else if (groups.size === 2048)
        {
            retire(groups.keys().next().value);
            stats.textureGroupEvictions++;
        }
        const signature = ps.signature + '/' + depthMask + '/' + rawDepthMask + '/' + crossed;
        let layout = layouts.get(signature);
        if (!layout)
        {
            const entries = [];
            for (let i = 0; i < reads.length; i++)
            {
                const visibility = i < start ? ShaderStage.FRAGMENT : ShaderStage.VERTEX;
                const bindingHere = i < start ? base + i * 2 : 32 + (i - start) * 2;
                const shadow = depthMask & 1 << i, raw = rawDepthMask & 1 << i;
                entries.push({ binding: bindingHere, visibility, texture: {
                    sampleType: shadow || raw ? 'depth' : 'float',
                    viewDimension: dimensions[refs[2*i].kind] } },
                { binding: bindingHere + 1, visibility, sampler: {
                    type: shadow ? 'comparison' : raw ? 'non-filtering' : 'filtering' } });
            }
            const group = device.createBindGroupLayout({ entries });
            layout = { group, pipeline: device.createPipelineLayout({
                bindGroupLayouts: !psLayout ? [vsLayout, group]
                    : ps.fixed ? [vsLayout, group, psLayout] : [vsLayout, psLayout, group] }) };
            layouts.set(signature, layout);
        }
        let style = '', vertexStyle = '';
        const entries = [];
        for (let i = 0; i < reads.length; i++)
        {
            const slot = reads[i] & 255;
            const bits = refs[2*i+1];
            const bindingHere = i < start ? base + i * 2 : 32 + (i - start) * 2;
            let mode = '';
            if ((bits >>> 17 & 127) || bits >>> 30 || !(bits & 3) || !(bits & 12) || !(bits & 48))
            {
                mode += '/' + slot + ':' + (bits & 0x40c6003f);
            }
            const t = refs[2*i];
            if (crossed & (1 << i))
            {
                mode += '/' + slot + 'd' + t.kind;
            }
            if (t.lod && ps.explicit & 1 << slot)
            {
                mode += '/' + slot + '@' + t.lod;
            }
            if (i < start)
            {
                style += mode;
            }
            else
            {
                vertexStyle += mode;
            }
            // The fixed 2D stage computes addressing and LOD in its shader,
            // like the reference. It always reads through a repeating linear sampler.
            const flags = i < start && ps.fixed?.endsWith('shade2d') ? 0x0a95 : bits;
            const footprint = footprints & (1 << i);
            const srgb = (bits & (1 << 29)) && t.id && twins[t.gpuFormat].length;
            let resource = t.view;
            if (footprint)
            {
                resource =
                    srgb ? t.srgbFootprint ??= t.gpu.createView({ format: twins[t.gpuFormat][0] })
                        : t.footprint ??= t.gpu.createView();
            }
            else if (srgb)
            {
                resource = t.srgbView ??= t.gpu.createView({ dimension: dimensions[t.kind],
                    baseMipLevel: t.lod - t.base, format: twins[t.gpuFormat][0] });
            }
            entries.push({ binding: bindingHere, resource },
                { binding: bindingHere + 1, resource: sampler(flags, t.lod, footprint) });
        }
        cached = { style, vertexStyle, fixed: ps.fixed, signature: ps.signature, refs,
            layout: layout.pipeline,
            rawDepth: rawDepthMask ? { layout: layout.group, entries } : null,
            group: device.createBindGroup({ layout: layout.group, entries }) };
        for (let i = 0; i < refs.length; i += 2)
        {
            (refs[i].keys ??= new Set()).add(key);
        }
        groups.set(key, cached);
        stats.liveTextureGroups = groups.size;
        stats.peakTextureGroups = Math.max(groups.size, stats.peakTextureGroups);
        stats.textureGroups++;
        markRead(refs);
        return cached;
    }
    const api = {
        /** @param {number} id */
        takeTexture(id){
            const image = get(id);
            // The same fence can carry other levels and cube faces. Their lends
            // also end here, even when only one range was refused in advance.
            for (let place = 0; place < image.pending.length; place++)
            {
                const pending = image.pending[place];
                if (pending)
                {
                    readLevel(image, place % image.levels, Math.floor(place / image.levels));
                    // A second lend may arrive before the first draw samples this region.
                    image.pending[place] = pending;
                    image.dirty = true;
                }
            }
        },
        /** @param {number} id */
        takeMoves(id){
            // A copy's destination is lent to this call. The next draw may have no lend.
            const image = get(id);
            if (image.dirty)
            {
                ready(image);
            }
        },
        /** @param {number} id */
        preload: id=>up(get(id)),
        /** @param {number} id */
        generateMipSubLevels(id){
            const t = get(id);
            if (t.autoGen)
            {
                t.dirty = true;
            }
        },
        /**
         * One just made is drawn with as a share's from now on: with the texture another device
         * gave the share, or its own, which the share is given.
         *
         * @param {number} id @param {any} share
         */
        share(id, share){
            const t = images.get(id) ?? surfaces.get(id) ?? invalid();
            t.flags |= TextureUsage.RENDER_ATTACHMENT;
            t.gpu && destroyTexture(t.gpu);
            t.gpu = share.texture;
            t.gpu ? view(t) : allocate(t, 0);
            options.sharing.use(share, t.gpu);
            // What it holds is whoever's that writes it, and not this device's memory.
            t.pending.fill(0);
            t.dirty = false;
            stats.shares = (stats.shares ?? 0) + 1;
        },
        /**
         * @param {number} id @param {number} w @param {number} h @param {number} levels
         * @param {number} usage @param {number} fmt @param {number} pool @param {any} [mipFilter]
         */
        createTexture(id, w, h, levels, usage, fmt, pool, mipFilter){
            make(id, w, h, 1, levels, 2, usage, fmt, pool, mipFilter);
        },
        /**
         * @param {number} id @param {number} edge @param {number} levels @param {number} usage
         * @param {number} fmt @param {number} pool @param {any} [mipFilter]
         */
        createCubeTexture(id, edge, levels, usage, fmt, pool, mipFilter){
            make(id, edge, edge, 1, levels, 3, usage, fmt, pool, mipFilter);
        },
        /**
         * @param {number} id @param {number} w @param {number} h @param {number} d
         * @param {number} levels @param {number} usage @param {number} fmt @param {number} pool
         */
        createVolumeTexture(id, w, h, d, levels, usage, fmt, pool){
            make(id, w, h, d, levels, 4, usage, fmt, pool);
        },
        /**
         * @param {number} id @param {number} w @param {number} h @param {number} fmt
         * @param {number} pool
         */
        createOffscreenPlainSurface(id, w, h, fmt, pool){
            make(id, w, h, 1, 1, 1, 0, fmt, pool);
            const t = surfaces.get(id);
            t.plain = true;
            t.pending[0] = Number(Boolean(options.readTexture));
        },
        /** @param {number} id */
        invalidatePlainSurface(id){
            const t = surfaces.get(id);
            if (!t?.plain)
            {
                invalid();
            }
            t.pending[0] = 1;
        },
        /**
         * @param {number} id @param {any} format @param {number} x @param {number} y
         * @param {number} w @param {number} h @param {any} guest @param {number} address
         * @param {number} pitch
         */
        updateSurface(id, format, x, y, w, h, guest, address, pitch){
            const length = checked(core.surface_update_span(word(id), word(format), word(x),
                word(y), word(w), word(h), word(pitch)));
            const surface = surfaces.get(id) ?? invalid();
            const parent = surface.parent ?? surface;
            const level = surface.level ?? 0, face = surface.face ?? 0;
            if (surface === fallback.color && parent.inputFormat !== format)
            {
                const layout = checked(core.implicit_upload_format(format));
                Object.assign(parent, { block: 1, unit: layout >>> 16, convert: layout & 65535,
                    outputUnit: 4, d: 1, levels: 1, faces: 1, base: 0, inputFormat: format,
                    width: color.width, height: color.height, pending: new Uint8Array(1) });
            }
            // The COM copy is already reflected in this level's storage.
            if (partial(parent, level, x, y, w, h)
                && parent.pending[face * parent.levels + level] && readLevel(parent, level, face))
            {
                return;
            }
            write(parent.id, level, guest.view(address, length), pitch, face, 0,
                parent, x, y, w, h);
        },
        /**
         * A rectangle of a texture with no storage of its own, from the memory it comes from.
         *
         * @param {number} id @param {number} level @param {number} face
         * @param {{ left: number, top: number, right: number, bottom: number }} part
         * @param {any} move  `LevelsUpdate`'s
         * @param {any} guest @param {(length: number) => Uint8Array | undefined} reuse
         */
        takeFrom(id, level, face, part, move, guest, reuse){
            const t = get(id);
            checkLevel(t, level, face);
            if (!t.gpu || t.base > level)
            {
                allocate(t, Math.min(t.lod, level));
            }
            const { block } = t;
            const x = Math.floor(part.left / block) * block;
            const y = Math.floor(part.top / block) * block;
            const w = Math.min(Math.max(1, t.width >> level),
                Math.ceil(part.right / block) * block) - x;
            const h = Math.min(Math.max(1, t.height >> level),
                Math.ceil(part.bottom / block) * block) - y;
            if (partial(t, level, x, y, w, h))
            {
                blank(t, level, face);
            }
            const row = Math.ceil(w / block) * t.unit;
            const length = (Math.ceil(h / block) - 1) * move.fromPitch + row;
            write(id, level, guest.view(move.from, length, move.fromPitch, row, reuse),
                move.fromPitch, face, 0, t, x, y, w, h);
        },
        /** @param {number} id @param {any} rect @param {number} value */
        colorFill(id, rect, value){
            const t = surfaces.get(id) ?? invalid();
            const parent = t.parent ?? t;
            const level = t.level ?? 0;
            const w = Math.max(1, (parent.width ?? color.width) >> level);
            const h = Math.max(1, (parent.height ?? color.height) >> level);
            const [r, g, b, a] = [value >> 16 & 255, value >> 8 & 255, value & 255, value >>> 24];
            const x = rect?.left ?? rect?.[0] ?? 0, y = rect?.top ?? rect?.[1] ?? 0;
            const endX = rect?.right ?? rect?.[2] ?? w, endY = rect?.bottom ?? rect?.[3] ?? h;
            if (x < 0 || y < 0 || endX <= x || endY <= y || endX > w || endY > h)
            {
                invalid();
            }
            if (x === 0 && y === 0 && endX === w && endY === h
                && (parent.usage & 1 || t === fallback.color))
            {
                commands().beginRenderPass({ colorAttachments: [{ view: t.view,
                    loadOp: 'clear', storeOp: 'store', clearValue: { r: r / 255, g: g / 255,
                        b: b / 255, a: a / 255 } }] }).end();
                parent.read = kept;
            }
            else
            {
                const format = parent.gpuFormat ?? 1;
                const pitch = (endX - x) * checked(core.fill_unit(format));
                const texels = memoryBytes();
                const rows = Math.min(endY - y, Math.floor(core.texel_capacity() / pitch));
                const offset = checked(core.fill_color(format, value, pitch * rows));
                const filled = { texture: t.gpu, mipLevel: level, origin: [x, y, t.face ?? 0] };
                const layout = { offset, bytesPerRow: pitch };
                const size = [endX - x, rows];
                for (let top = y; top < endY; top += rows)
                {
                    filled.origin[1] = top;
                    size[1] = Math.min(rows, endY - top);
                    put(parent, filled, texels, layout, size, pitch, size[1]);
                }
            }
            if (parent.autoGen)
            {
                parent.dirty = true;
            }
            if (parent.pending)
            {
                parent.pending[(t.face ?? 0) * parent.levels + level] = 0;
            }
        },
        /** @param {number} id @param {number} w @param {number} h @param {number} fmt */
        createRenderTarget(id, w, h, fmt){
            make(id, w, h, 1, 1, 1, 1, fmt, 0);
        },
        /** @param {number} id @param {number} w @param {number} h @param {number} fmt */
        createDepthStencilSurface(id, w, h, fmt){
            make(id, w, h, 1, 1, 1, 2, fmt, 0);
        },
        /** @param {number} id @param {number} parent @param {number} level */
        getSurfaceLevel(id, parent, level, face = 0){
            const t = get(parent);
            checkLevel(t, level, face);
            checked(core.surface_level(word(id), parent, level, face));
            // Surface handles use absolute mip numbers throughout the adapter.
            if (!t.gpu || t.base)
            {
                allocate(t, 0);
            }
            t.refs++;
            surfaces.set(id, { parent: t, gpu: t.gpu, level, face, none: t.none,
                view: t.gpu.createView({ dimension: '2d', baseMipLevel: level, mipLevelCount: 1,
                    baseArrayLayer: face, arrayLayerCount: 1 }) });
        },
        /** @param {number} id */
        releaseTexture(id){ release(images, id); },
        /** @param {number} id */
        releaseSurface(id){ release(surfaces, id); },
        /** @param {number} id @param {any} layout @param {any} moves */
        invalidateMoves(id, layout, moves){
            const t = get(id);
            const slots = t.levels * t.faces;
            if (layout.length !== 2 * slots || !moves.length || moves.length > slots)
            {
                invalid();
            }
            const words = new Float64Array(core.memory.buffer, core.texture_update_numbers(),
                4 * (slots + moves.length));
            for (let i = 0; i < slots; i++)
            {
                words[4*i] = layout[2*i];
                words[4*i+1] = layout[2*i+1];
            }
            let at = slots * 4;
            for (const move of moves)
            {
                words[at++] = move.to;
                words[at++] = move.toPitch;
                words[at++] = move.rowBytes;
                words[at++] = move.rows;
            }
            let remaining = checked(core.texture_updates(id, slots, moves.length));
            const rect = {};
            for (let i = 0; remaining && i < slots; i++)
            {
                const from = i * 4;
                if (!words[from+2])
                {
                    continue;
                }
                rect.left = words[from];
                rect.top = words[from+1];
                rect.right = words[from+2];
                rect.bottom = words[from+3];
                api.invalidateTexture(id, i % t.levels, Math.floor(i / t.levels), rect);
                remaining--;
            }
        },
        /** @param {number} id @param {number} level @param {any} [rect] */
        invalidateTexture(id, level, face = 0, rect, fromTop = false){
            const t = get(id);
            checkLevel(t, level, face);
            if (t.depthOnly)
            {
                return;
            }
            // A whole upload (including a fresh mip) dominates all parts.
            const place = face * t.levels + level;
            const at = place * 4;
            const old = t.pending[place] === 2 ? t.parts : null;
            const ptr = rect && t.pending[place] !== 1 && core.image_part(id, level,
                Number(fromTop), rect.left, rect.top, rect.right, rect.bottom,
                old ? old[at] : 0, old ? old[at + 1] : 0,
                old ? old[at + 2] : 0, old ? old[at + 3] : 0, Number(options.blockRows));
            if (ptr)
            {
                if (regionWords?.buffer !== core.memory.buffer)
                {
                    regionWords = new Uint32Array(core.memory.buffer);
                }
                const parts = t.parts ??= new Uint16Array(t.pending.length * 4);
                for (let i = 0; i < 4; i++)
                {
                    parts[at + i] = regionWords[ptr / 4 + i];
                }
            }
            t.pending[place] = ptr ? 2 : 1;
            t.dirty ||= level >= t.lod;
        },
        /**
         * @param {number} id @param {number} level @param {Uint8Array} bytes
         * @param {any} [pitch] @param {number} [face] @param {number} [slicePitch]
         */
        uploadTexture(id, level, bytes, pitch, face, slicePitch){
            write(id, level, bytes, pitch, face, slicePitch);
        },
        /** @param {number} id @param {number} value */
        setLOD(id, value){
            const t = get(id), previous = t.lod;
            t.lod = Math.min(t.levels - 1, word(value));
            if (t.lod === previous)
            {
                return previous;
            }
            checked(core.set_image_lod(id, t.lod));
            // Mips hidden by an earlier LOD keep their pending bits.
            t.dirty ||= t.lod < previous;
            if (t.gpu && t.lod < t.base)
            {
                allocate(t, t.lod);
            }
            else if (t.gpu)
            {
                view(t);
                unlink(t);
            }
            return previous;
        },
        /** @param {number} colorId @param {number} depthId */
        setDefaultSurfaces(colorId, depthId){
            checked(core.default_surfaces(word(colorId), word(depthId)));
            hasDefaults = true;
            surfaces.set(colorId, fallback.color);
            if (depthId)
            {
                surfaces.set(depthId, fallback.depth);
            }
        },
    };
    /**
     * A surface's rectangle in a texture of its own, for a copy or a blit back into the surface.
     *
     * @param {any} from @param {number} x @param {number} y @param {number} w @param {number} h
     */
    function takenOut(from, x, y, w, h){
        // cold: a program that copies a surface into itself.
        const gpu = device.createTexture({ label: 'taken-out', size: [w, h],
            format: from.gpu.format, usage: TextureUsage.COPY_SRC | TextureUsage.COPY_DST
                | TextureUsage.TEXTURE_BINDING });
        commands().copyTextureToTexture({ texture: from.gpu, mipLevel: from.level ?? 0,
            origin: [x, y, from.face ?? 0] }, { texture: gpu }, [w, h]);
        superseded.push(gpu);
        return { gpu, view: gpu.createView() };
    }
    /** @type {any[]} */
    const superseded = [];
    function submitted(){
        kept++;
        while (superseded.length)
        {
            destroyTexture(superseded.pop());
        }
    }
    /**
     * A device's images on the GPU by their kind, for a report, the heaviest first: how many and
     * how much, how many a command read in the last sixty submits, how long ago the last of them
     * was read, and how many have a surface of theirs held.
     */
    function held(){
        /** @type {Map<string, { count: number, bytes: number, lately: number, idle: number,
         *     surfaced: number }>} */
        const kinds = new Map();
        let unread = 0;
        for (const t of [...images.values(), ...surfaces.values()].filter(one=>one.gpu
            && !one.parent && one !== fallback.color && one !== fallback.depth))
        {
            const { width, height } = t.gpu, levels = t.gpuLevels - t.base;
            const kind = `${t.format} ${width}x${height}m${levels} of D3DFORMAT ${t.fmt}, pool ${
                t.pool}, usage ${t.usage}`;
            const one = kinds.get(kind)
                ?? { count: 0, bytes: 0, lately: 0, idle: Infinity, surfaced: 0 };
            const idle = kept - t.read;
            one.count++;
            const bytes = textureBytes({ format: t.format, mipLevelCount: levels,
                size: extent(t, t.base, 1), dimension: t.kind === 4 ? '3d' : '2d' });
            one.bytes += bytes;
            unread += t.read ? 0 : bytes;
            one.lately += Number(idle <= 60);
            one.idle = Math.min(one.idle, idle);
            one.surfaced += Number(t.refs > 1);
            kinds.set(kind, one);
        }
        const heaviest = [...kinds].sort((a, b)=>b[1].bytes - a[1].bytes).slice(0, 16);
        return `a device holds ${heaviest.map(([kind, one])=>`${kind}: ${one.count} ${
            (one.bytes / 2 ** 20).toFixed(1)} MB, read lately ${one.lately}, the last ${one.idle
        } submits ago, by a surface ${one.surfaced}`).join('; ')
            || 'no image'}, ${(unread / 2 ** 20).toFixed(1)} MB of them drawn from by nothing yet`;
    }
    function dispose(){
        submitted();
        for (const t of blanks.values())
        {
            t.gpu.destroy();
        }
        blanks.clear();
        for (const t of surfaces.values())
        {
            if (t !== fallback.color && t !== fallback.depth)
            {
                drop(t.parent ?? t);
            }
        }
        for (const t of images.values())
        {
            drop(t);
        }
        images.clear();
        surfaces.clear();
        groups.clear();
        stats.liveTextureGroups = 0;
        layouts.clear();
        samplers.clear();
    }
    return { api, fixedBinding, binding, dispose, held, submitted, takenOut,
        /** @param {any} next @param {any} z */
        reset(next, z){
            for (const [id, t] of surfaces)
            {
                if (t === fallback.color || t === fallback.depth)
                {
                    surfaces.delete(id);
                }
            }
            color = next;
            fallback.color = { gpu: color, view: color.createView() };
            fallback.depth = { gpu: z, view: z.createView() };
            hasDefaults = false;
        },
        /**
         * A surface looked at, which no kept command reads for that.
         *
         * @param {number} id
         */
        peek(id){
            return id ? surfaces.get(id) ?? invalid() : fallback.color;
        },
        /** @param {any} surface */
        markRead(surface){
            (surface.parent ?? surface).read = kept;
        },
        /** @param {number} id */
        copySource(id){
            const surface = surfaces.get(id) ?? invalid();
            if (surface.plain && surface.pending[0])
            {
                readLevel(surface, 0, 0);
            }
            const { parent, level, face } = surface;
            // A plain texture may never have been bound for sampling. This
            // copy requests its exact subresource even if LOD hides that mip.
            if (parent && parent.pending[face * parent.levels + level])
            {
                readLevel(parent, level, face);
            }
            (parent ?? surface).read = kept;
            return surface;
        },
        /** @param {number} id @param {boolean} [z] */
        surface(id, z){
            if (id)
            {
                const surface = surfaces.get(id) ?? invalid();
                (surface.parent ?? surface).read = kept;
                return surface;
            }
            return z ? hasDefaults ? null : fallback.depth : fallback.color;
        } };
}
