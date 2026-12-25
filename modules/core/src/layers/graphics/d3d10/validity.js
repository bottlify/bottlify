/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Which resources a Direct3D 10 device agrees to create, and which swap chains
 * DXGI agrees to make.
 *
 * These are tables, not branches. Usage, bind flags and CPU access interact in
 * ways that are simply enumerated -- there is no rule underneath to factor out
 * -- and a table can be walked by a test, which a chain of conditions cannot.
 *
 * The shape worth naming, because it is the whole of the resource model:
 * **usage says who may write, and bind flags say who may read.** `DEFAULT` is
 * the GPU's to write and the CPU's to never touch; `IMMUTABLE` is nobody's,
 * which is why the contents have to arrive with the creation call; `DYNAMIC` is
 * the CPU's to write and so cannot be a render target or a stream-output
 * target; `STAGING` is neither side's to use in the pipeline at all, so it
 * takes no bind flag whatsoever and exists only to move bytes. `DYNAMIC` and
 * `STAGING` further *require* a CPU access flag -- a resource the CPU cannot
 * touch has no reason to be either -- which is the row of the table most often
 * got wrong, because it is a requirement rather than a permission.
 */

import {
    D3D10_BIND, D3D10_CPU_ACCESS, D3D10_LIMITS, D3D10_RESOURCE_MISC, D3D10_USAGE,
    D3D11_BIND_UNORDERED_ACCESS, D3D11_LIMITS, D3D11_RESOURCE_MISC, D3D_FEATURE_LEVEL,
    DXGI_FORMAT, DXGI_SWAP_EFFECT, DXGI_USAGE, E_INVALIDARG, FORMAT_INFO, FORMAT_KIND, S_OK,
} from './constants.js';

/**
 * @typedef {Object} ResourceAccessRow
 * @property {number} usage
 * @property {number} bindFlags
 * @property {boolean} valid              Whether usage and bind flags may be combined at all.
 * @property {number} allowedCpuAccess    The CPU access bits this row permits, and no others.
 */

/**
 * Usage x bind flag, and the CPU access each combination allows. A zero bind
 * flag is a row of its own because it is the only one `STAGING` accepts and the
 * only one `IMMUTABLE` and `DYNAMIC` refuse.
 *
 * @type {readonly ResourceAccessRow[]}
 */
export const RESOURCE_ACCESS = Object.freeze([
    { usage: D3D10_USAGE.DEFAULT, bindFlags: 0, valid: true, allowedCpuAccess: 0 },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.VERTEX_BUFFER,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.INDEX_BUFFER,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.CONSTANT_BUFFER,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.SHADER_RESOURCE,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.STREAM_OUTPUT,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.RENDER_TARGET,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.DEFAULT, bindFlags: D3D10_BIND.DEPTH_STENCIL,
        valid: true, allowedCpuAccess: 0,
    },

    { usage: D3D10_USAGE.IMMUTABLE, bindFlags: 0, valid: false, allowedCpuAccess: 0 },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.VERTEX_BUFFER,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.INDEX_BUFFER,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.CONSTANT_BUFFER,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.SHADER_RESOURCE,
        valid: true, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.STREAM_OUTPUT,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.RENDER_TARGET,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.IMMUTABLE, bindFlags: D3D10_BIND.DEPTH_STENCIL,
        valid: false, allowedCpuAccess: 0,
    },

    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: 0,
        valid: false, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.VERTEX_BUFFER,
        valid: true, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.INDEX_BUFFER,
        valid: true, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.CONSTANT_BUFFER,
        valid: true, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.SHADER_RESOURCE,
        valid: true, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.STREAM_OUTPUT,
        valid: false, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.RENDER_TARGET,
        valid: false, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },
    {
        usage: D3D10_USAGE.DYNAMIC, bindFlags: D3D10_BIND.DEPTH_STENCIL,
        valid: false, allowedCpuAccess: D3D10_CPU_ACCESS.WRITE,
    },

    {
        usage: D3D10_USAGE.STAGING, bindFlags: 0, valid: true,
        allowedCpuAccess: D3D10_CPU_ACCESS.WRITE | D3D10_CPU_ACCESS.READ,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.VERTEX_BUFFER,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.INDEX_BUFFER,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.CONSTANT_BUFFER,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.SHADER_RESOURCE,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.STREAM_OUTPUT,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.RENDER_TARGET,
        valid: false, allowedCpuAccess: 0,
    },
    {
        usage: D3D10_USAGE.STAGING, bindFlags: D3D10_BIND.DEPTH_STENCIL,
        valid: false, allowedCpuAccess: 0,
    },
]);

/**
 * @param {number} usage
 * @param {number} bindFlags
 * @returns {ResourceAccessRow | null}
 */
function resourceAccessRow(usage, bindFlags){
    return RESOURCE_ACCESS.find(row=>row.usage === usage && row.bindFlags === bindFlags) ?? null;
}

/**
 * Whether a usage cannot exist without the CPU being able to reach the
 * resource. This is the half of the table that is a requirement rather than a
 * permission, and it is why a `DYNAMIC` resource with no CPU access flag fails.
 *
 * @param {number} usage
 * @returns {boolean}
 */
export function usageRequiresCpuAccess(usage){
    return usage === D3D10_USAGE.DYNAMIC || usage === D3D10_USAGE.STAGING;
}

/**
 * The table lists one bind flag per row, and a resource may carry several. A
 * combination is checked bit by bit rather than looked up whole: every flag has
 * to be legal for the usage on its own, and the CPU access the combination
 * allows is what all of them agree on. That is why sampling a depth buffer is
 * expressible -- `SHADER_RESOURCE | DEPTH_STENCIL` is two valid rows -- while
 * `STAGING` with any flag at all is not.
 *
 * @param {number} usage
 * @param {number} bindFlags
 * @param {number} cpuAccessFlags
 * @param {CreateRules} [rules]
 * @returns {number} S_OK or E_INVALIDARG
 */
export function resourceAccessResult(usage, bindFlags, cpuAccessFlags, rules = NO_RULES){
    // Direct3D 11's unordered access: written by a shader, so of the default
    // usage, out of the processor's reach, and of a level that has compute.
    if ((bindFlags & D3D11_BIND_UNORDERED_ACCESS) !== 0)
    {
        if (!rules.d3d11 || rules.featureLevel < D3D_FEATURE_LEVEL.LEVEL_11_0
            || usage !== D3D10_USAGE.DEFAULT || cpuAccessFlags !== 0)
        {
            return E_INVALIDARG;
        }
        bindFlags &= ~D3D11_BIND_UNORDERED_ACCESS;
    }
    let allowed = D3D10_CPU_ACCESS.READ | D3D10_CPU_ACCESS.WRITE;
    if (bindFlags === 0)
    {
        const row = resourceAccessRow(usage, 0);
        if (!row || !row.valid)
        {
            return E_INVALIDARG;
        }
        allowed = row.allowedCpuAccess;
    }
    for (const bit of Object.values(D3D10_BIND))
    {
        if ((bindFlags & bit) === 0)
        {
            continue;
        }
        const row = resourceAccessRow(usage, bit);
        if (!row || !row.valid)
        {
            return E_INVALIDARG;
        }
        allowed &= row.allowedCpuAccess;
    }
    // A flag outside the enumeration has no row to be judged by, so it is a
    // request this API cannot answer rather than one it ignores.
    const known = Object.values(D3D10_BIND).reduce((all, bit)=>all | bit, 0);
    if ((bindFlags & ~known) !== 0)
    {
        return E_INVALIDARG;
    }
    if (usageRequiresCpuAccess(usage) && cpuAccessFlags === 0)
    {
        return E_INVALIDARG;
    }
    return (cpuAccessFlags & ~allowed) === 0 ? S_OK : E_INVALIDARG;
}

/**
 * What a create is judged by past Direct3D 10's own rules: whether Direct3D
 * 11 made the device, and at what level.
 *
 * @typedef {Object} CreateRules
 * @property {boolean} d3d11
 * @property {number} featureLevel
 */

/** @type {CreateRules} */
const NO_RULES = Object.freeze({ d3d11: false, featureLevel: D3D_FEATURE_LEVEL.LEVEL_10_0 });

/**
 * D3D11_CENTER_MULTISAMPLE_PATTERN; D3D11_STANDARD_MULTISAMPLE_PATTERN is the
 * one above it, 0xffffffff.
 */
const MULTISAMPLE_PATTERN_CENTER = 0xfffffffe;

/** The bind flags that only a buffer may carry. */
const BUFFER_ONLY_BIND_FLAGS =
    D3D10_BIND.VERTEX_BUFFER | D3D10_BIND.INDEX_BUFFER | D3D10_BIND.CONSTANT_BUFFER;

/**
 * The typeless families that contain a depth format, and therefore the only
 * ones a depth stencil may be created over. Derived from the format table so
 * that adding a format cannot leave a second list stale.
 *
 * @type {ReadonlySet<number>}
 */
const DEPTH_CAPABLE_FAMILIES = new Set(Object.entries(FORMAT_INFO)
    .filter(([, info])=>info.kind === FORMAT_KIND.DEPTH)
    .map(([, info])=>info.family));

/**
 * The typeless families with a depth member that carries stencil.
 *
 * @type {ReadonlySet<number>}
 */
const STENCIL_FAMILIES = new Set([DXGI_FORMAT.D24_UNORM_S8_UINT,
    DXGI_FORMAT.D32_FLOAT_S8X24_UINT].map(format=>FORMAT_INFO[format].family));

/**
 * The typeless families with a member a render target may be made of, derived
 * the same way.
 *
 * @type {ReadonlySet<number>}
 */
const RENDERABLE_FAMILIES = new Set(Object.entries(FORMAT_INFO)
    .filter(([, info])=>info.kind === FORMAT_KIND.COLOUR && info.renderable)
    .map(([, info])=>info.family));

/**
 * Whether a texture of this format may carry this single bind flag.
 *
 * A depth format may only ever be a depth stencil, and a colour format may
 * never be one. A typeless format sits between them: it may be anything its
 * family can express, which is what lets a program write depth through one view
 * of a resource and sample it through another. A render target is further
 * limited to the formats a pixel shader can write.
 *
 * @param {number} format
 * @param {number} bindFlag  Exactly one bit.
 * @returns {boolean}
 */
export function formatAllowsBind(format, bindFlag){
    const info = FORMAT_INFO[format];
    if (!info)
    {
        return false;
    }
    if (bindFlag === D3D10_BIND.DEPTH_STENCIL)
    {
        return info.kind === FORMAT_KIND.DEPTH
            || (info.kind === FORMAT_KIND.TYPELESS && DEPTH_CAPABLE_FAMILIES.has(info.family));
    }
    if (bindFlag === D3D10_BIND.RENDER_TARGET)
    {
        // A shared exponent, a compressed block or the sampled half of a depth
        // format is read by a shader and never written by one.
        return info.kind === FORMAT_KIND.TYPELESS
            ? RENDERABLE_FAMILIES.has(info.family)
            : info.renderable;
    }
    if (bindFlag === D3D10_BIND.SHADER_RESOURCE)
    {
        return info.kind !== FORMAT_KIND.DEPTH;
    }
    // A view a shader writes texel by texel: no depth, no blocks, and no
    // family whose depth carries stencil (test_create_texture2d).
    if (bindFlag === D3D11_BIND_UNORDERED_ACCESS)
    {
        return info.kind !== FORMAT_KIND.DEPTH && info.blockEdge === 1
            && !STENCIL_FAMILIES.has(info.family);
    }
    return false;
}

/**
 * @param {number} width
 * @param {number} height
 * @param {number} depth
 * @returns {number} the number of mip levels a full chain has
 */
export function fullMipChainLength(width, height, depth){
    let levels = 1;
    let extent = Math.max(width, height, depth);
    while (extent > 1)
    {
        extent >>>= 1;
        levels++;
    }
    return levels;
}

/**
 * @param {number} size
 * @param {number} level
 * @returns {number} the extent of a mip level, never smaller than one texel
 */
export function levelExtent(size, level){
    return Math.max(1, size >>> level);
}

/**
 * @typedef {Object} BufferDesc
 * @property {number} ByteWidth
 * @property {number} Usage
 * @property {number} BindFlags
 * @property {number} CPUAccessFlags
 * @property {number} MiscFlags
 */

/**
 * @param {BufferDesc & { MiscFlags11?: number, StructureByteStride?: number }} desc
 * @param {boolean} hasInitialData
 * @param {CreateRules} [rules]
 * @returns {number} S_OK or E_INVALIDARG
 */
export function bufferCreateResult(desc, hasInitialData, rules = NO_RULES){
    // A buffer has no levels to generate (test_generate_mips), no faces and
    // nothing GDI draws into: Direct3D 10's GDI_COMPATIBLE is the bit
    // Direct3D 11's BUFFER_ALLOW_RAW_VIEWS is, which a Direct3D 10 device
    // refuses (d3d10core.c test_create_buffer).
    if (desc.ByteWidth === 0 || ((desc.MiscFlags ?? 0) & (D3D10_RESOURCE_MISC.GENERATE_MIPS
        | D3D10_RESOURCE_MISC.TEXTURECUBE | D3D10_RESOURCE_MISC.GDI_COMPATIBLE)) !== 0)
    {
        return E_INVALIDARG;
    }
    const eleven = desc.MiscFlags11 ?? 0;
    if ((eleven & ~(D3D11_RESOURCE_MISC.DRAWINDIRECT_ARGS
        | D3D11_RESOURCE_MISC.BUFFER_ALLOW_RAW_VIEWS | D3D11_RESOURCE_MISC.BUFFER_STRUCTURED
        | D3D11_RESOURCE_MISC.RESOURCE_CLAMP)) !== 0)
    {
        return E_INVALIDARG;
    }
    const viewsOnly = D3D10_BIND.SHADER_RESOURCE | D3D11_BIND_UNORDERED_ACCESS;
    // A raw buffer is read and written by views alone, four bytes at a time.
    if ((eleven & D3D11_RESOURCE_MISC.BUFFER_ALLOW_RAW_VIEWS) !== 0
        && ((desc.BindFlags & viewsOnly) === 0 || (desc.BindFlags & ~viewsOnly) !== 0
            || (eleven & D3D11_RESOURCE_MISC.BUFFER_STRUCTURED) !== 0))
    {
        return E_INVALIDARG;
    }
    // A structured buffer is whole structures of four-byte members, at most
    // 2048 bytes each, read and written by views.
    const stride = desc.StructureByteStride ?? 0;
    if ((eleven & D3D11_RESOURCE_MISC.BUFFER_STRUCTURED) !== 0
        && (stride < 4 || stride > 2048 || stride % 4 !== 0 || desc.ByteWidth % stride !== 0
            || (desc.BindFlags & ~viewsOnly) !== 0))
    {
        return E_INVALIDARG;
    }
    // A constant buffer is fetched a register at a time, and a register is four
    // floats: a size that is not a whole number of them has no meaning.
    if ((desc.BindFlags & D3D10_BIND.CONSTANT_BUFFER) !== 0
        && desc.ByteWidth % D3D10_LIMITS.CONSTANT_BUFFER_SIZE_GRANULARITY !== 0)
    {
        return E_INVALIDARG;
    }
    if (!hasInitialData && desc.Usage === D3D10_USAGE.IMMUTABLE)
    {
        return E_INVALIDARG;
    }
    return resourceAccessResult(desc.Usage, desc.BindFlags, desc.CPUAccessFlags, rules);
}

/**
 * @typedef {Object} TextureDesc
 * @property {number} Width
 * @property {number} [Height]
 * @property {number} [Depth]
 * @property {number} MipLevels     Zero asks for the full chain.
 * @property {number} [ArraySize]
 * @property {number} Format
 * @property {{ Count: number, Quality: number }} [SampleDesc]
 * @property {number} Usage
 * @property {number} BindFlags
 * @property {number} CPUAccessFlags
 * @property {number} MiscFlags
 */

/**
 * @typedef {Object} DeviceCaps
 * @property {(format: number, sampleCount: number) => number} multisampleQualityLevels
 *           Zero means the format cannot be multisampled at that count at all.
 */

/**
 * @param {number} dimension  A D3D10_RESOURCE_DIMENSION for a texture.
 * @param {CreateRules} rules
 * @returns {number} the largest extent that dimension allows
 */
function maxExtentFor(dimension, rules){
    const limits = rules.d3d11 && rules.featureLevel >= D3D_FEATURE_LEVEL.LEVEL_11_0
        ? D3D11_LIMITS : D3D10_LIMITS;
    if (dimension === 2)
    {
        return limits.MAX_TEXTURE1D_DIMENSION;
    }
    return dimension === 4
        ? limits.MAX_TEXTURE3D_DIMENSION
        : limits.MAX_TEXTURE2D_DIMENSION;
}

/**
 * Whether a device of a feature level knows a format: BC6H and BC7 only from
 * level 11 (a level 10 device has neither, as Direct3D 10's runtime did not).
 *
 * @param {number} format @param {number | undefined} featureLevel
 */
export function levelHasFormat(format, featureLevel){
    const family = FORMAT_INFO[format]?.family;
    return (family !== DXGI_FORMAT.BC6H_TYPELESS && family !== DXGI_FORMAT.BC7_TYPELESS)
        || (featureLevel ?? 0) >= 0xb000;
}

/**
 * @param {TextureDesc} desc
 * @param {number} dimension  A D3D10_RESOURCE_DIMENSION.
 * @param {DeviceCaps} caps
 * @param {boolean} hasInitialData
 * @param {CreateRules} [rules]
 * @returns {number} S_OK or E_INVALIDARG
 */
export function textureCreateResult(desc, dimension, caps, hasInitialData, rules = NO_RULES){
    const arraySize = desc.ArraySize ?? 1;
    const height = desc.Height ?? 1;
    const depth = desc.Depth ?? 1;
    const sample = desc.SampleDesc ?? { Count: 1, Quality: 0 };
    const limit = maxExtentFor(dimension, rules);
    // Of Direct3D 11's own flags a texture may only be clamped, or shared by
    // an NT handle.
    if (((/** @type {any} */ (desc).MiscFlags11 ?? 0)
        & ~(D3D11_RESOURCE_MISC.RESOURCE_CLAMP | D3D11_RESOURCE_MISC.SHARED_NTHANDLE)) !== 0)
    {
        return E_INVALIDARG;
    }

    if (desc.Width < 1 || height < 1 || depth < 1
        || desc.Width > limit || height > limit || depth > limit)
    {
        return E_INVALIDARG;
    }
    // BC6H and BC7 are feature level 11's (test_texture skips them below it).
    if (!levelHasFormat(desc.Format, rules.featureLevel))
    {
        return E_INVALIDARG;
    }
    // A 3D texture has a depth instead of an array, so the field a 1D or 2D
    // texture counts slices in must never be zero -- and for a 3D texture it is
    // not a field the caller sets at all.
    if (dimension !== 4 && arraySize < 1)
    {
        return E_INVALIDARG;
    }
    if ((desc.BindFlags & BUFFER_ONLY_BIND_FLAGS) !== 0)
    {
        return E_INVALIDARG;
    }
    // Both at once would ask one surface to be written by the output merger's
    // colour and depth halves in the same draw.
    const renderAndDepth = D3D10_BIND.RENDER_TARGET | D3D10_BIND.DEPTH_STENCIL;
    if ((desc.BindFlags & renderAndDepth) === renderAndDepth)
    {
        return E_INVALIDARG;
    }
    // Nor depth and a shader's writes.
    const depthAndWrites = D3D10_BIND.DEPTH_STENCIL | D3D11_BIND_UNORDERED_ACCESS;
    if ((desc.BindFlags & depthAndWrites) === depthAndWrites)
    {
        return E_INVALIDARG;
    }
    for (const bindFlag of [
        D3D10_BIND.SHADER_RESOURCE, D3D10_BIND.RENDER_TARGET, D3D10_BIND.DEPTH_STENCIL,
        D3D11_BIND_UNORDERED_ACCESS,
    ])
    {
        if ((desc.BindFlags & bindFlag) !== 0 && !formatAllowsBind(desc.Format, bindFlag))
        {
            return E_INVALIDARG;
        }
    }
    if (!FORMAT_INFO[desc.Format])
    {
        return E_INVALIDARG;
    }

    // Generating a level means drawing into it from the one above, so the
    // texture has to be both a target and something a shader can read.
    const mipGeneration = D3D10_BIND.RENDER_TARGET | D3D10_BIND.SHADER_RESOURCE;
    if ((desc.MiscFlags & D3D10_RESOURCE_MISC.GENERATE_MIPS) !== 0
        && (desc.BindFlags & mipGeneration) !== mipGeneration)
    {
        return E_INVALIDARG;
    }
    // A texture GDI draws into is a default render target of BGRA's eight bits
    // with alpha (test_getdc).
    if ((desc.MiscFlags & D3D10_RESOURCE_MISC.GDI_COMPATIBLE) !== 0
        && ((desc.Usage ?? D3D10_USAGE.DEFAULT) !== D3D10_USAGE.DEFAULT
            || (desc.BindFlags & D3D10_BIND.RENDER_TARGET) === 0
            || !(/** @type {number[]} */ ([DXGI_FORMAT.B8G8R8A8_UNORM,
                DXGI_FORMAT.B8G8R8A8_TYPELESS, DXGI_FORMAT.B8G8R8A8_UNORM_SRGB]))
                .includes(desc.Format)))
    {
        return E_INVALIDARG;
    }
    const shared = D3D10_RESOURCE_MISC.SHARED | D3D10_RESOURCE_MISC.SHARED_KEYEDMUTEX;
    // A texture is shared one way: a plain share or a keyed mutex, and an NT
    // handle only names one of those (test_shared_resource).
    const named = ((/** @type {any} */ (desc).MiscFlags11 ?? 0)
        & D3D11_RESOURCE_MISC.SHARED_NTHANDLE) !== 0;
    if ((desc.MiscFlags & shared) === shared || (named && (desc.MiscFlags & shared) === 0))
    {
        return E_INVALIDARG;
    }
    // One the program writes through a map as it draws is no other device's, nor is a staging one
    // named by an NT handle.
    if ((desc.MiscFlags & shared) !== 0 && (desc.Usage === D3D10_USAGE.DYNAMIC
        || desc.Usage === D3D10_USAGE.IMMUTABLE || (named && desc.Usage === D3D10_USAGE.STAGING)))
    {
        return E_INVALIDARG;
    }
    if ((desc.MiscFlags & D3D10_RESOURCE_MISC.TEXTURECUBE) !== 0)
    {
        // A cube is six faces. From feature level 10.1, which Direct3D 10's
        // device is not, a texture made as cubes may have more slices than
        // six; a view of it as cubes takes them six at a time
        // (test_create_texture2d).
        const cubeArrays = rules.d3d11 && rules.featureLevel >= D3D_FEATURE_LEVEL.LEVEL_10_1;
        if (dimension !== 3 || (cubeArrays ? arraySize < 6 : arraySize !== 6))
        {
            return E_INVALIDARG;
        }
    }

    if (sample.Count < 1 || sample.Count > D3D10_LIMITS.MAX_MULTISAMPLE_SAMPLE_COUNT)
    {
        return E_INVALIDARG;
    }
    if (sample.Count > 1 || sample.Quality > 0)
    {
        const levels = caps.multisampleQualityLevels(desc.Format, sample.Count);
        // From feature level 10.1 a quality may name a fixed pattern instead,
        // D3D11_STANDARD_MULTISAMPLE_PATTERN or _CENTER_, at any count the
        // format multisamples at (Wine's test_standard_pattern).
        const pattern = (sample.Quality >>> 0) >= MULTISAMPLE_PATTERN_CENTER
            && rules.featureLevel >= D3D_FEATURE_LEVEL.LEVEL_10_1;
        if (levels === 0 || (sample.Quality >= levels && !pattern))
        {
            return E_INVALIDARG;
        }
    }
    // A multisampled texture is one level the GPU draws and resolves: there
    // is no chain to fill, no bytes a program could hand it, and nothing the
    // processor may map.
    if (sample.Count > 1
        && ((desc.MipLevels || fullMipChainLength(desc.Width, height, depth)) !== 1
            || hasInitialData || desc.Usage !== D3D10_USAGE.DEFAULT))
    {
        return E_INVALIDARG;
    }

    if (desc.MipLevels > fullMipChainLength(desc.Width, height, depth))
    {
        return E_INVALIDARG;
    }
    if (!hasInitialData && desc.Usage === D3D10_USAGE.IMMUTABLE)
    {
        return E_INVALIDARG;
    }
    return resourceAccessResult(desc.Usage, desc.BindFlags, desc.CPUAccessFlags, rules);
}

/**
 * Whether a view may name this format over a resource stored in that one.
 *
 * A view over a typed resource must name the same type or nothing at all; a
 * view over a typeless resource must name something, and that something has to
 * belong to the resource's family. `DXGI_FORMAT_UNKNOWN` over a typeless
 * resource is the case that catches people out: there is nothing to inherit.
 *
 * @param {number} resourceFormat
 * @param {number} viewFormat
 * @param {boolean} [swapChainBuffer]  whether the resource is a swap chain's buffer
 * @returns {number | null} the format the view ends up with, or null if refused
 */
export function resolveViewFormat(resourceFormat, viewFormat, swapChainBuffer = false){
    const resource = FORMAT_INFO[resourceFormat];
    if (!resource)
    {
        return null;
    }
    if (viewFormat === DXGI_FORMAT.UNKNOWN)
    {
        return resource.kind === FORMAT_KIND.TYPELESS ? null : resourceFormat;
    }
    const view = FORMAT_INFO[viewFormat];
    if (!view || view.kind === FORMAT_KIND.TYPELESS || view.family !== resource.family)
    {
        return null;
    }
    // A typed resource is viewed as its own type (test_create_shader_resource_view):
    // a swap chain's buffer as its sRGB twin too, as DXGI lets a program draw
    // into one without converting.
    if (resource.kind !== FORMAT_KIND.TYPELESS && viewFormat !== resourceFormat
        && !(swapChainBuffer && SRGB_TWINS.get(resourceFormat) === viewFormat))
    {
        return null;
    }
    return viewFormat;
}

/** Each format with an sRGB twin, both ways. */
/** @type {Map<number, number>} */
const SRGB_TWINS = new Map([
    [DXGI_FORMAT.R8G8B8A8_UNORM, DXGI_FORMAT.R8G8B8A8_UNORM_SRGB],
    [DXGI_FORMAT.B8G8R8A8_UNORM, DXGI_FORMAT.B8G8R8A8_UNORM_SRGB],
    [DXGI_FORMAT.B8G8R8X8_UNORM, DXGI_FORMAT.B8G8R8X8_UNORM_SRGB],
].flatMap(([plain, srgb])=>[[plain, srgb], [srgb, plain]]));

// --- swap chains ---

/**
 * @typedef {Object} SwapEffectRule
 * @property {number} minBuffers
 * @property {number} maxBuffers
 * @property {boolean} sequentialAccess  Whether buffers past zero can be read at all.
 * @property {boolean} allowsMultisample
 */

/**
 * What each swap effect allows.
 *
 * The two flip effects are the ones that surprise people twice over: they need
 * at least two buffers where the older effects accept one, and they refuse
 * multisampling outright, because a flip presents the buffer itself rather than
 * copying it and there is nothing left to resolve it into.
 *
 * @type {Readonly<Record<number, SwapEffectRule>>}
 */
const SWAP_EFFECT_RULES = Object.freeze({
    [DXGI_SWAP_EFFECT.DISCARD]: Object.freeze({
        minBuffers: 1, maxBuffers: D3D10_LIMITS.MAX_SWAP_CHAIN_BUFFERS,
        sequentialAccess: false, allowsMultisample: true,
    }),
    [DXGI_SWAP_EFFECT.SEQUENTIAL]: Object.freeze({
        minBuffers: 1, maxBuffers: D3D10_LIMITS.MAX_SWAP_CHAIN_BUFFERS,
        sequentialAccess: true, allowsMultisample: true,
    }),
    [DXGI_SWAP_EFFECT.FLIP_SEQUENTIAL]: Object.freeze({
        minBuffers: 2, maxBuffers: D3D10_LIMITS.MAX_SWAP_CHAIN_BUFFERS,
        sequentialAccess: true, allowsMultisample: false,
    }),
    [DXGI_SWAP_EFFECT.FLIP_DISCARD]: Object.freeze({
        minBuffers: 2, maxBuffers: D3D10_LIMITS.MAX_SWAP_CHAIN_BUFFERS,
        sequentialAccess: false, allowsMultisample: false,
    }),
});

/**
 * @param {import('./structs.js').SwapChainFields} desc
 * @returns {number} S_OK or DXGI_ERROR_INVALID_CALL is the caller's to decide;
 *          this reports S_OK or E_INVALIDARG and the caller translates
 */
export function swapChainDescResult(desc){
    const rule = SWAP_EFFECT_RULES[desc.swapEffect];
    if (!rule)
    {
        return E_INVALIDARG;
    }
    if (desc.bufferCount < rule.minBuffers || desc.bufferCount > rule.maxBuffers)
    {
        return E_INVALIDARG;
    }
    if (desc.sampleDesc.count > 1 && !rule.allowsMultisample)
    {
        return E_INVALIDARG;
    }
    if (desc.outputWindow === 0)
    {
        return E_INVALIDARG;
    }
    return S_OK;
}

/**
 * The formats a swap chain's buffers can be shown from, which are also the
 * ones CheckFormatSupport says DISPLAY for and an output lists modes in: the
 * four Direct3D 10 requires (d3d10core.c display_format_support), the
 * BGRA pair it allows, and the extended-range format level 11 requires
 * (kept without its bias: decisions.md A83).
 *
 * @type {ReadonlySet<number>}
 */
export const DISPLAY_FORMATS = new Set([
    DXGI_FORMAT.R8G8B8A8_UNORM, DXGI_FORMAT.R8G8B8A8_UNORM_SRGB, DXGI_FORMAT.B8G8R8A8_UNORM,
    DXGI_FORMAT.B8G8R8A8_UNORM_SRGB, DXGI_FORMAT.R16G16B16A16_FLOAT,
    DXGI_FORMAT.R10G10B10A2_UNORM, DXGI_FORMAT.R10G10B10_XR_BIAS_A2_UNORM,
]);

/**
 * @param {number} swapEffect
 * @param {number} bufferCount
 * @returns {number} the largest index `GetBuffer` answers for
 */
export function highestAccessibleBuffer(swapEffect, bufferCount){
    const rule = SWAP_EFFECT_RULES[swapEffect];
    return rule && rule.sequentialAccess ? bufferCount - 1 : 0;
}

/**
 * What a back buffer reports its usage as, which is not what was asked for.
 *
 * Buffer zero gains the two bits that say it is the one being drawn into and
 * that its contents do not survive a present. Every buffer past it is readable
 * and nothing more, whatever the swap chain was created with.
 *
 * @param {number} requestedUsage
 * @param {number} index
 * @returns {number}
 */
export function backBufferUsage(requestedUsage, index){
    if (index === 0)
    {
        return requestedUsage | DXGI_USAGE.BACK_BUFFER | DXGI_USAGE.DISCARD_ON_PRESENT;
    }
    return requestedUsage | DXGI_USAGE.BACK_BUFFER | DXGI_USAGE.READ_ONLY;
}

/**
 * The bind flags of the texture behind a back buffer. A swap chain's usage
 * word and a resource's bind flags are two spellings of one idea, and this is
 * the whole of the translation between them.
 *
 * @param {number} usage
 * @returns {number}
 */
export function bindFlagsForUsage(usage){
    let bindFlags = 0;
    if ((usage & DXGI_USAGE.RENDER_TARGET_OUTPUT) !== 0)
    {
        bindFlags |= D3D10_BIND.RENDER_TARGET;
    }
    if ((usage & DXGI_USAGE.SHADER_INPUT) !== 0)
    {
        bindFlags |= D3D10_BIND.SHADER_RESOURCE;
    }
    if ((usage & DXGI_USAGE.UNORDERED_ACCESS) !== 0)
    {
        bindFlags |= D3D11_BIND_UNORDERED_ACCESS;
    }
    return bindFlags;
}
