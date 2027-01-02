/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What a Direct3D 9 device says it can do.
 *
 * Every number here is a claim a program acts on, in one of two ways. A
 * capability claimed and not honoured sends a program down a path where its
 * picture comes out wrong with nothing to say why -- a clip plane that does
 * not clip, a scissor that does not cut, a stencil that ignores its back
 * face. A capability not claimed sends it down the other path it has, which
 * is the one it tests on the cards that lack the feature. So the rule is
 * that a bit is set here only when the renderer behind this device does what
 * the bit promises, and the zeroes are as deliberate as the ones.
 *
 * The bits are named from the header rather than written as blobs, because a
 * blob is unreviewable: nobody can tell a claim that can be honoured from one
 * that cannot.
 */

import { TEXTURE_OP_CAPS } from '../d3d8/validity.js';
import { PRESENTATION_INTERVALS } from './validity.js';
import { SIMULTANEOUS_TARGETS } from './constants.js';

const D3DCAPS_READ_SCANLINE = 0x00020000;
const D3DCAPS2_FULLSCREENGAMMA = 0x00020000;
const D3DCAPS2_DYNAMICTEXTURES = 0x20000000;
const D3DCAPS2_CANAUTOGENMIPMAP = 0x40000000;
const D3DCAPS3_ALPHA_FULLSCREEN_FLIP_OR_DISCARD = 0x00000020;
const D3DDEVCAPS2_STREAMOFFSET = 0x00000001;
const D3DDEVCAPS2_CAN_STRETCHRECT_FROM_TEXTURES = 0x00000010;

const D3DCURSORCAPS_COLOR = 0x00000001;
const D3DCURSORCAPS_LOWRES = 0x00000002;

const D3DDEVCAPS_EXECUTESYSTEMMEMORY = 0x00000010;
const D3DDEVCAPS_EXECUTEVIDEOMEMORY = 0x00000020;
const D3DDEVCAPS_TLVERTEXSYSTEMMEMORY = 0x00000040;
const D3DDEVCAPS_TLVERTEXVIDEOMEMORY = 0x00000080;
const D3DDEVCAPS_TEXTURESYSTEMMEMORY = 0x00000100;
const D3DDEVCAPS_TEXTUREVIDEOMEMORY = 0x00000200;
const D3DDEVCAPS_DRAWPRIMTLVERTEX = 0x00000400;
const D3DDEVCAPS_CANRENDERAFTERFLIP = 0x00000800;
const D3DDEVCAPS_TEXTURENONLOCALVIDMEM = 0x00001000;
const D3DDEVCAPS_DRAWPRIMITIVES2 = 0x00002000;
const D3DDEVCAPS_DRAWPRIMITIVES2EX = 0x00008000;
const D3DDEVCAPS_HWTRANSFORMANDLIGHT = 0x00010000;
const D3DDEVCAPS_CANBLTSYSTONONLOCAL = 0x00020000;
const D3DDEVCAPS_HWRASTERIZATION = 0x00080000;
const D3DDEVCAPS_PUREDEVICE = 0x00100000;

const D3DPMISCCAPS_MASKZ = 0x00000002;
const D3DPMISCCAPS_CULLNONE = 0x00000010;
const D3DPMISCCAPS_CULLCW = 0x00000020;
const D3DPMISCCAPS_CULLCCW = 0x00000040;
const D3DPMISCCAPS_COLORWRITEENABLE = 0x00000080;
const D3DPMISCCAPS_CLIPTLVERTS = 0x00000200;
const D3DPMISCCAPS_TSSARGTEMP = 0x00000400;
const D3DPMISCCAPS_BLENDOP = 0x00000800;
const D3DPMISCCAPS_PERSTAGECONSTANT = 0x00008000;
const D3DPMISCCAPS_SEPARATEALPHABLEND = 0x00020000;
const D3DPMISCCAPS_INDEPENDENTWRITEMASKS = 0x00004000;
const D3DPMISCCAPS_MRTINDEPENDENTBITDEPTHS = 0x00040000;
const D3DPMISCCAPS_MRTPOSTPIXELSHADERBLENDING = 0x00080000;
const D3DDTCAPS_UBYTE4 = 0x0001;
const D3DDTCAPS_UBYTE4N = 0x0002;
const D3DDTCAPS_SHORT2N = 0x0004;
const D3DDTCAPS_SHORT4N = 0x0008;
const D3DDTCAPS_USHORT2N = 0x0010;
const D3DDTCAPS_USHORT4N = 0x0020;
const D3DDTCAPS_FLOAT16_2 = 0x0100;
const D3DDTCAPS_FLOAT16_4 = 0x0200;

const D3DPRASTERCAPS_DITHER = 0x00000001;
const D3DPRASTERCAPS_ZTEST = 0x00000010;
const D3DPRASTERCAPS_MIPMAPLODBIAS = 0x00002000;
const D3DPRASTERCAPS_FOGVERTEX = 0x00000080;
const D3DPRASTERCAPS_FOGTABLE = 0x00000100;
const D3DPRASTERCAPS_FOGRANGE = 0x00010000;
const D3DPRASTERCAPS_WFOG = 0x00100000;
const D3DPRASTERCAPS_ZFOG = 0x00200000;
const D3DPRASTERCAPS_SCISSORTEST = 0x01000000;
const D3DPRASTERCAPS_ANISOTROPY = 0x00020000;
const D3DPRASTERCAPS_SLOPESCALEDEPTHBIAS = 0x02000000;
const D3DPRASTERCAPS_DEPTHBIAS = 0x04000000;

/** NEVER, LESS, EQUAL, LESSEQUAL, GREATER, NOTEQUAL, GREATEREQUAL, ALWAYS. */
const ALL_COMPARE_CAPS = 0x000000ff;

/**
 * Every blend factor up to BOTHINVSRCALPHA, and D3DPBLENDCAPS_BLENDFACTOR:
 * D3DRS_BLENDFACTOR is the pass's blend constant. XNA's Reach profile
 * requires it and refuses a device without it.
 */
const BLEND_CAPS = 0x00003fff;

const D3DPSHADECAPS_COLORGOURAUDRGB = 0x00000008;
const D3DPSHADECAPS_SPECULARGOURAUDRGB = 0x00000200;
const D3DPSHADECAPS_ALPHAGOURAUDBLEND = 0x00004000;
const D3DPSHADECAPS_FOGGOURAUD = 0x00080000;

const D3DPTEXTURECAPS_PERSPECTIVE = 0x00000001;
const D3DPTEXTURECAPS_ALPHA = 0x00000004;
const D3DPTEXTURECAPS_MIPMAP = 0x00004000;
const D3DPTEXTURECAPS_CUBEMAP = 0x00000800;
const D3DPTEXTURECAPS_MIPCUBEMAP = 0x00010000;
const D3DPTEXTURECAPS_VOLUMEMAP = 0x00002000;
const D3DPTEXTURECAPS_MIPVOLUMEMAP = 0x00008000;

const D3DPTFILTERCAPS_MINFPOINT = 0x00000100;
const D3DPTFILTERCAPS_MINFLINEAR = 0x00000200;
const D3DPTFILTERCAPS_MIPFPOINT = 0x00010000;
const D3DPTFILTERCAPS_MIPFLINEAR = 0x00020000;
const D3DPTFILTERCAPS_MAGFPOINT = 0x01000000;
const D3DPTFILTERCAPS_MAGFLINEAR = 0x02000000;
const D3DPTFILTERCAPS_MINFANISOTROPIC = 0x00000400;
const D3DPTFILTERCAPS_MAGFANISOTROPIC = 0x04000000;
const D3DVS20CAPS_PREDICATION = 0x00000001;
/** D3DPS20CAPS_ARBITRARYSWIZZLE, GRADIENTINSTRUCTIONS, PREDICATION, NODEPENDENTREADLIMIT, NOTEXINSTRUCTIONLIMIT. */
const PS20_MODEL_3_CAPS = 0x1f;

const FILTER_CAPS = D3DPTFILTERCAPS_MINFPOINT | D3DPTFILTERCAPS_MINFLINEAR
    | D3DPTFILTERCAPS_MIPFPOINT | D3DPTFILTERCAPS_MIPFLINEAR
    | D3DPTFILTERCAPS_MAGFPOINT | D3DPTFILTERCAPS_MAGFLINEAR
    | D3DPTFILTERCAPS_MINFANISOTROPIC | D3DPTFILTERCAPS_MAGFANISOTROPIC;

/** KEEP through DECR, every operation the pipeline maps, and the counter-clockwise set. */
const STENCIL_CAPS = 0x1ff;

const D3DPTADDRESSCAPS_WRAP = 0x00000001;
const D3DPTADDRESSCAPS_MIRROR = 0x00000002;
const D3DPTADDRESSCAPS_CLAMP = 0x00000004;
const D3DPTADDRESSCAPS_BORDER = 0x00000008;
const D3DPTADDRESSCAPS_INDEPENDENTUV = 0x00000010;
const D3DPTADDRESSCAPS_MIRRORONCE = 0x00000020;
/**
 * Every mode: border and mirror-once, which no WebGPU sampler has, are the
 * shader's over a clamping sampler (`addressVariantOf` in the renderer).
 */
const ADDRESS_CAPS = D3DPTADDRESSCAPS_WRAP | D3DPTADDRESSCAPS_MIRROR | D3DPTADDRESSCAPS_CLAMP
    | D3DPTADDRESSCAPS_BORDER | D3DPTADDRESSCAPS_INDEPENDENTUV | D3DPTADDRESSCAPS_MIRRORONCE;

const D3DLINECAPS_TEXTURE = 0x00000001;
const D3DLINECAPS_ZTEST = 0x00000002;
const D3DLINECAPS_BLEND = 0x00000004;
const D3DLINECAPS_ALPHACMP = 0x00000008;
const D3DLINECAPS_FOG = 0x00000010;

const D3DFVFCAPS_PSIZE = 0x00100000;

const D3DVTXPCAPS_TEXGEN = 0x00000001;
const D3DVTXPCAPS_MATERIALSOURCE7 = 0x00000002;
const D3DVTXPCAPS_DIRECTIONALLIGHTS = 0x00000008;
const D3DVTXPCAPS_POSITIONALLIGHTS = 0x00000010;
const D3DVTXPCAPS_LOCALVIEWER = 0x00000020;
const D3DVTXPCAPS_TWEENING = 0x00000040;

/** The high words of a shader version, which the two macros put there. */
const D3DVS_VERSION_MARK = 0xfffe0000;
const D3DPS_VERSION_MARK = 0xffff0000;

/**
 * @param {number} mark @param {{ major: number, minor: number }} version
 * @returns {number} D3DVS_VERSION or D3DPS_VERSION, as the header's macro spells it
 */
const shaderVersion = (mark, version)=>(mark | (version.major << 8) | version.minor) >>> 0;

/**
 * The value of every field of D3DCAPS9, from what the device knows of
 * itself. Names are the header's, so a reader can check each against it.
 *
 * @param {import('./device.js').DeviceCaps} caps
 * @param {{ deviceType?: number, adapterOrdinal?: number }} [identity]
 * @returns {Record<string, number>}
 */
export function capabilityWords(caps, identity = {}){
    const vs = caps.vertexShaderVersion;
    const ps = caps.pixelShaderVersion;
    const runsVertexShaders = vs.major >= 1;
    const runsPixelShaders = ps.major >= 1;
    return {
        DeviceType: identity.deviceType ?? 1,
        AdapterOrdinal: identity.adapterOrdinal ?? 0,
        // The raster the clock gives can be read; there is no overlay.
        Caps: D3DCAPS_READ_SCANLINE,
        // Textures may be made dynamic, and are uploaded when they change. A
        // full-screen device's ramp is claimed where the display shows it.
        Caps2: D3DCAPS2_DYNAMICTEXTURES | D3DCAPS2_CANAUTOGENMIPMAP
            | (caps.fullscreenGamma === true ? D3DCAPS2_FULLSCREENGAMMA : 0),
        // Blending is the pipeline's, whatever the swap chain presents with; no copy
        // between video and system memory through StretchRect.
        Caps3: D3DCAPS3_ALPHA_FULLSCREEN_FLIP_OR_DISCARD,
        PresentationIntervals: PRESENTATION_INTERVALS,
        CursorCaps: D3DCURSORCAPS_COLOR | D3DCURSORCAPS_LOWRES,
        DevCaps: D3DDEVCAPS_EXECUTESYSTEMMEMORY | D3DDEVCAPS_EXECUTEVIDEOMEMORY
            | D3DDEVCAPS_TLVERTEXSYSTEMMEMORY | D3DDEVCAPS_TLVERTEXVIDEOMEMORY
            | D3DDEVCAPS_TEXTURESYSTEMMEMORY | D3DDEVCAPS_TEXTUREVIDEOMEMORY
            | D3DDEVCAPS_DRAWPRIMTLVERTEX | D3DDEVCAPS_CANRENDERAFTERFLIP
            | D3DDEVCAPS_TEXTURENONLOCALVIDMEM | D3DDEVCAPS_DRAWPRIMITIVES2
            | D3DDEVCAPS_DRAWPRIMITIVES2EX | D3DDEVCAPS_HWTRANSFORMANDLIGHT
            | D3DDEVCAPS_CANBLTSYSTONONLOCAL | D3DDEVCAPS_HWRASTERIZATION
            | D3DDEVCAPS_PUREDEVICE,
        // The stages' temporary register and constants are the generated
        // cascade's own.
        // Pre-transformed vertices are clipped as the rest are, under D3DRS_CLIPPING.
        PrimitiveMiscCaps: D3DPMISCCAPS_MASKZ | D3DPMISCCAPS_CULLNONE | D3DPMISCCAPS_CULLCW
            | D3DPMISCCAPS_CULLCCW | D3DPMISCCAPS_COLORWRITEENABLE | D3DPMISCCAPS_BLENDOP
            | D3DPMISCCAPS_SEPARATEALPHABLEND | D3DPMISCCAPS_TSSARGTEMP
            | D3DPMISCCAPS_PERSTAGECONSTANT | D3DPMISCCAPS_CLIPTLVERTS
            // Several targets at once: each its own format and write mask,
            // all blended as the first (a pass's colour attachments).
            | D3DPMISCCAPS_INDEPENDENTWRITEMASKS | D3DPMISCCAPS_MRTINDEPENDENTBITDEPTHS
            | D3DPMISCCAPS_MRTPOSTPIXELSHADERBLENDING,
        // Depth bias and anisotropy are the pipeline's and the sampler's; the
        // level bias, which no WebGPU sampler takes, is the shader's.
        RasterCaps: D3DPRASTERCAPS_DITHER | D3DPRASTERCAPS_ZTEST | D3DPRASTERCAPS_FOGVERTEX
            | D3DPRASTERCAPS_FOGTABLE | D3DPRASTERCAPS_FOGRANGE | D3DPRASTERCAPS_WFOG
            | D3DPRASTERCAPS_ZFOG | D3DPRASTERCAPS_SCISSORTEST | D3DPRASTERCAPS_ANISOTROPY
            | D3DPRASTERCAPS_DEPTHBIAS | D3DPRASTERCAPS_SLOPESCALEDEPTHBIAS
            | D3DPRASTERCAPS_MIPMAPLODBIAS,
        ZCmpCaps: ALL_COMPARE_CAPS,
        SrcBlendCaps: BLEND_CAPS,
        DestBlendCaps: BLEND_CAPS,
        AlphaCmpCaps: ALL_COMPARE_CAPS,
        ShadeCaps: D3DPSHADECAPS_COLORGOURAUDRGB | D3DPSHADECAPS_SPECULARGOURAUDRGB
            | D3DPSHADECAPS_ALPHAGOURAUDBLEND | D3DPSHADECAPS_FOGGOURAUD,
        TextureCaps: D3DPTEXTURECAPS_PERSPECTIVE | D3DPTEXTURECAPS_ALPHA | D3DPTEXTURECAPS_MIPMAP
            | D3DPTEXTURECAPS_CUBEMAP | D3DPTEXTURECAPS_MIPCUBEMAP
            // Neither POW2 nor NONPOW2CONDITIONAL: a texture of any size is whole,
            // wrapped and mipmapped as any other, as a card of Direct3D 10 says it
            // under Direct3D 9. NONPOW2CONDITIONAL alone is a pair no card gave
            // (Wine's d3d9 conditional_np2_repeat_test asks for POW2 beside it).
            | D3DPTEXTURECAPS_VOLUMEMAP | D3DPTEXTURECAPS_MIPVOLUMEMAP,
        TextureFilterCaps: FILTER_CAPS,
        CubeTextureFilterCaps: FILTER_CAPS,
        VolumeTextureFilterCaps: FILTER_CAPS,
        TextureAddressCaps: ADDRESS_CAPS,
        VolumeTextureAddressCaps: ADDRESS_CAPS,
        LineCaps: D3DLINECAPS_TEXTURE | D3DLINECAPS_ZTEST | D3DLINECAPS_BLEND
            | D3DLINECAPS_ALPHACMP | D3DLINECAPS_FOG,
        MaxTextureWidth: caps.maxTextureWidth,
        MaxTextureHeight: caps.maxTextureHeight,
        MaxVolumeExtent: caps.maxVolumeExtent,
        MaxTextureRepeat: 8192,
        MaxTextureAspectRatio: caps.maxTextureWidth,
        MaxAnisotropy: caps.maxAnisotropy,
        MaxVertexW: caps.maxVertexW,
        GuardBandLeft: -1e9,
        GuardBandTop: -1e9,
        GuardBandRight: 1e9,
        GuardBandBottom: 1e9,
        ExtentsAdjust: 0,
        StencilCaps: STENCIL_CAPS,
        FVFCaps: D3DFVFCAPS_PSIZE | 8,
        TextureOpCaps: TEXTURE_OP_CAPS,
        MaxTextureBlendStages: caps.maxTextureBlendStages,
        MaxSimultaneousTextures: caps.maxSimultaneousTextures,
        VertexProcessingCaps: D3DVTXPCAPS_TEXGEN | D3DVTXPCAPS_MATERIALSOURCE7
            | D3DVTXPCAPS_DIRECTIONALLIGHTS | D3DVTXPCAPS_POSITIONALLIGHTS
            | D3DVTXPCAPS_LOCALVIEWER | D3DVTXPCAPS_TWEENING,
        MaxActiveLights: caps.maxActiveLights,
        MaxUserClipPlanes: caps.maxUserClipPlanes,
        MaxVertexBlendMatrices: caps.maxVertexBlendMatrices,
        MaxVertexBlendMatrixIndex: caps.maxVertexBlendMatrixIndex,
        MaxPointSize: caps.maxPointSize,
        MaxPrimitiveCount: caps.maxPrimitiveCount,
        MaxVertexIndex: caps.maxVertexIndex,
        MaxStreams: 16,
        MaxStreamStride: caps.maxStreamStride,
        VertexShaderVersion: shaderVersion(D3DVS_VERSION_MARK, vs),
        MaxVertexShaderConst: runsVertexShaders ? 256 : 0,
        PixelShaderVersion: shaderVersion(D3DPS_VERSION_MARK, ps),
        PixelShader1xMaxValue: runsPixelShaders ? 1.0 : 0,
        // A stream reads from the offset SetStreamSource gives it.
        // A render-target texture's level is a StretchRect source as a target surface is,
        // drawn on the GPU; a program that finds no such stretch refuses to run at all.
        DevCaps2: D3DDEVCAPS2_STREAMOFFSET | D3DDEVCAPS2_CAN_STRETCHRECT_FROM_TEXTURES,
        MaxNpatchTessellationLevel: 0,
        Reserved5: 0,
        MasterAdapterOrdinal: 0,
        AdapterOrdinalInGroup: 0,
        NumberOfAdaptersInGroup: 1,
        // The declaration types beyond a flexible vertex format's own that the
        // programmable path reads as WebGPU vertex formats: UBYTE4 through
        // USHORT4N and both FLOAT16s. Not UDEC3 or DEC3N, the packed ten-bit
        // triples, which have no WebGPU format.
        DeclTypes: D3DDTCAPS_UBYTE4 | D3DDTCAPS_UBYTE4N | D3DDTCAPS_SHORT2N | D3DDTCAPS_SHORT4N
            | D3DDTCAPS_USHORT2N | D3DDTCAPS_USHORT4N | D3DDTCAPS_FLOAT16_2
            | D3DDTCAPS_FLOAT16_4,
        NumSimultaneousRTs: SIMULTANEOUS_TARGETS,
        // StretchRect stretches on the GPU, point or linear: D3DPTFILTERCAPS_MINFPOINT,
        // MINFLINEAR, MAGFPOINT and MAGFLINEAR.
        StretchRectFilterCaps: 0x00000100 | 0x00000200 | 0x01000000 | 0x02000000,
        // Model 3's floor, which the translator meets whole: predication,
        // dynamic flow 24 deep and static flow 4, arbitrary swizzles,
        // gradients and no limit on dependent reads or texture instructions.
        // Model 2's is the floor of its own (D3DVS20_MIN_NUMTEMPS 12,
        // D3DVS20_MIN_STATICFLOWCONTROLDEPTH 1, D3DPS20_MIN_NUMTEMPS 12), what
        // the cards of the time reported: a compiler of the time sizes its
        // registers by these, and Cg 1.1 given 32 temporaries for vs_2_x
        // fails programs that compile under 12 (error C6009, measured with its
        // own cgc on a 2004 title's vertex programs).
        VS20Caps_Caps: vs.major >= 3 ? D3DVS20CAPS_PREDICATION : 0,
        VS20Caps_DynamicFlowControlDepth: vs.major >= 3 ? 24 : 0,
        VS20Caps_NumTemps: vs.major >= 3 ? 32 : vs.major >= 2 ? 12 : 0,
        VS20Caps_StaticFlowControlDepth: vs.major >= 3 ? 4 : vs.major >= 2 ? 1 : 0,
        PS20Caps_Caps: ps.major >= 3 ? PS20_MODEL_3_CAPS : 0,
        PS20Caps_DynamicFlowControlDepth: ps.major >= 3 ? 24 : 0,
        PS20Caps_NumTemps: ps.major >= 3 ? 32 : ps.major >= 2 ? 12 : 0,
        PS20Caps_StaticFlowControlDepth: ps.major >= 3 ? 4 : 0,
        PS20Caps_NumInstructionSlots: ps.major >= 3 ? 512 : ps.major >= 2 ? 96 : 0,
        // A vertex texture is read through the sampler its states make,
        // point or linear.
        VertexTextureFilterCaps: vs.major >= 3
            ? D3DPTFILTERCAPS_MINFPOINT | D3DPTFILTERCAPS_MINFLINEAR
                | D3DPTFILTERCAPS_MAGFPOINT | D3DPTFILTERCAPS_MAGFLINEAR
            : 0,
        MaxVShaderInstructionsExecuted: vs.major >= 2 ? 65535 : 0,
        MaxPShaderInstructionsExecuted: ps.major >= 2 ? 65535 : 0,
        MaxVertexShader30InstructionSlots: vs.major >= 3 ? 512 : 0,
        MaxPixelShader30InstructionSlots: ps.major >= 3 ? 512 : 0,
    };
}
