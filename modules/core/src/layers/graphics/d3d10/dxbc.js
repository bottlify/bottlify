/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

import { GuestSpan, byteOf } from '../../../system/byte-source.js';

/** @typedef {import('../../../system/byte-source.js').ByteSource} Source */

/**
 * The DXBC container a compiled Shader Model 4 program arrives in.
 *
 * A program hands `CreateVertexShader` a blob and a length, and what is in the
 * blob is a small archive: a header, a table of chunk offsets, and chunks named
 * by four-character codes. Three of them matter here. `ISGN` and `OSGN` are the
 * input and output signatures -- which semantic lands in which register, and
 * how many of its components the program reads -- and `SHDR` is the instruction
 * stream. Everything else (the reflection chunk, the statistics chunk) is for
 * tools and is skipped by name.
 *
 * The signatures are not optional decoration. They are how the input layout
 * is matched to the vertex shader and how a vertex shader's outputs reach a
 * pixel shader: by semantic name and index, never by register number. Two
 * shaders compiled separately agree on nothing but those names.
 *
 * A blob that is not a container at all -- an older shader model's tokens, or
 * random bytes -- is answered with null, which the device turns into
 * `E_INVALIDARG`, the code the real runtime gives a Shader Model 2 blob.
 */

/** "DXBC", read as a little-endian dword. */
const MAGIC = 0x43425844;

/** The shader kinds a `SHDR` chunk's version dword can name. */
export const SHADER_KIND = Object.freeze({
    PIXEL: 0,
    VERTEX: 1,
    GEOMETRY: 2,
    HULL: 3,
    DOMAIN: 4,
    COMPUTE: 5,
});

/** The component types a signature element declares. */
export const COMPONENT_TYPE = Object.freeze({
    UNKNOWN: 0,
    UINT: 1,
    SINT: 2,
    FLOAT: 3,
});

/** System values a signature element may be bound to (D3D_NAME). */
export const SYSTEM_VALUE = Object.freeze({
    UNDEFINED: 0,
    POSITION: 1,
    CLIP_DISTANCE: 2,
    CULL_DISTANCE: 3,
    RENDER_TARGET_ARRAY_INDEX: 4,
    VIEWPORT_ARRAY_INDEX: 5,
    VERTEX_ID: 6,
    PRIMITIVE_ID: 7,
    INSTANCE_ID: 8,
    IS_FRONT_FACE: 9,
    SAMPLE_INDEX: 10,
    // A hull shader's patch constants the tessellator reads.
    QUAD_EDGE_TESSFACTOR: 11,
    QUAD_INSIDE_TESSFACTOR: 12,
    TRI_EDGE_TESSFACTOR: 13,
    TRI_INSIDE_TESSFACTOR: 14,
    LINE_DETAIL_TESSFACTOR: 15,
    LINE_DENSITY_TESSFACTOR: 16,
    TARGET: 64,
    DEPTH: 65,
    COVERAGE: 66,
    DEPTH_GREATER_EQUAL: 67,
    DEPTH_LESS_EQUAL: 68,
});

/**
 * @typedef {Object} SignatureElement
 * @property {string} name          The semantic name, as written in the HLSL.
 * @property {number} index         The semantic index: `TEXCOORD3` is 3.
 * @property {number} systemValue   A SYSTEM_VALUE.
 * @property {number} componentType A COMPONENT_TYPE.
 * @property {number} register
 * @property {number} mask          Which components the element occupies.
 * @property {number} readWriteMask Which of them the program reads (inputs) or
 *                                  leaves unwritten (outputs).
 * @property {number} [stream]      The vertex stream a geometry shader's output is
 *                                  on (OSG5, OSG1); 0 where the signature has none.
 */

/**
 * @typedef {Object} ShaderProgram
 * @property {number} kind          A SHADER_KIND.
 * @property {number} major
 * @property {number} minor
 * @property {Uint32Array} tokens   The instruction stream after the two header dwords.
 */

/**
 * @typedef {Omit<SourceContainer, 'chunks'> & {chunks: Map<string, Uint8Array>}} DxbcContainer
 */

/**
 * @typedef {Object} SourceContainer
 * @property {Map<string, Source>} chunks
 * @property {SignatureElement[]} inputs
 * @property {SignatureElement[]} outputs
 * @property {ShaderProgram | null} shader
 * @property {Uint8Array} [bytes]  The container itself, which another reader of it takes.
 */

/**
 * A truncated signature may end in the middle of a word. Read the
 * available low bytes as before and never borrow from the next chunk.
 * @param {Source} bytes @param {number} at
 */
export function dwordIn(bytes, at){
    if (bytes instanceof GuestSpan)
    {
        if (at + 4 <= bytes.length)
        {
            return bytes.guest.u32(bytes.address + at);
        }
        let value = 0;
        for (let i = at; i < bytes.length; i++)
        {
            value |= byteOf(bytes, i) << ((i - at) * 8);
        }
        return value >>> 0;
    }
    return (bytes[at] | (bytes[at + 1] << 8) | (bytes[at + 2] << 16) | (bytes[at + 3] << 24)) >>> 0;
}

/** @param {Source} bytes @param {number} at */
export function cString(bytes, at){
    let text = '';
    for (let i = at; i < bytes.length; i++)
    {
        const byte = byteOf(bytes, i);
        if (!byte)
        {
            break;
        }
        text += String.fromCharCode(byte);
    }
    return text;
}

/**
 * A signature chunk: a count, a header size, then one 24-byte row per
 * element with the name stored as an offset into the chunk.
 *
 * @param {Source} chunk
 * @param {boolean} [streamed]  each row starts with its stream
 * @param {number} [size]  bytes a row
 * @returns {SignatureElement[]}
 */
function parseSignature(chunk, streamed = false, size = 24){
    const count = dwordIn(chunk, 0);
    const rows = dwordIn(chunk, 4);
    /** @type {SignatureElement[]} */
    const elements = [];
    for (let index = 0; index < count; index++)
    {
        const start = rows + index * size;
        if (start + size > chunk.length)
        {
            break;
        }
        // A streamed row begins with its stream; the rest is laid out as ever.
        const at = streamed ? start + 4 : start;
        const masks = dwordIn(chunk, at + 20);
        elements.push({
            name: cString(chunk, dwordIn(chunk, at)),
            index: dwordIn(chunk, at + 4),
            systemValue: dwordIn(chunk, at + 8),
            componentType: dwordIn(chunk, at + 12),
            register: dwordIn(chunk, at + 16),
            mask: masks & 0xff,
            readWriteMask: (masks >>> 8) & 0xff,
            ...(streamed ? { stream: dwordIn(chunk, start) } : {}),
        });
    }
    return elements;
}

/**
 * A shader's outputs from whichever signature chunk it has: OSGN, or a
 * geometry shader's OSG5 or OSG1, whose rows name a stream.
 *
 * @param {Map<string, Source>} chunks
 * @returns {SignatureElement[]}
 */
function outputsOf(chunks){
    const plain = chunks.get('OSGN');
    if (plain)
    {
        return parseSignature(plain);
    }
    const five = chunks.get('OSG5');
    if (five)
    {
        return parseSignature(five, true, 28);
    }
    const one = chunks.get('OSG1');
    return one ? parseSignature(one, true, 32) : [];
}

/**
 * A hull or domain shader's patch constants: its PCSG, or the PSG1 of a
 * compiler that writes each row's stream and minimum precision.
 *
 * @param {Map<string, Source>} chunks
 * @returns {SignatureElement[]}
 */
export function patchConstantsOf(chunks){
    const plain = chunks.get('PCSG');
    if (plain)
    {
        return parseSignature(plain);
    }
    const one = chunks.get('PSG1');
    return one ? parseSignature(one, true, 32) : [];
}

/**
 * @param {Source} chunk
 * @returns {ShaderProgram | null}
 */
function parseShader(chunk){
    if (chunk.length < 8)
    {
        return null;
    }
    const version = dwordIn(chunk, 0);
    const length = dwordIn(chunk, 4);
    // The length counts dwords including the two of the header; a stream that
    // claims more than the chunk holds is not one that can be decoded.
    if (length < 2 || length * 4 > chunk.length)
    {
        return null;
    }
    return {
        kind: version >>> 16,
        major: (version >>> 4) & 0xf,
        minor: version & 0xf,
        // Read as asked for and not kept: a copy of the bytecode beside the bytecode.
        get tokens(){
            const words = new Uint32Array(length - 2);
            for (let index = 0; index < words.length; index++)
            {
                words[index] = dwordIn(chunk, 8 + index * 4);
            }
            return words;
        },
    };
}

/**
 * @param {Uint8Array} bytes
 * @returns {DxbcContainer | null}
 */
export function parseDxbc(bytes){
    // A subarray of an owned byte array is always another byte array.
    const container = /** @type {DxbcContainer | null} */ (readDxbc(bytes));
    if (container)
    {
        container.bytes = bytes;
    }
    return container;
}

/**
 * Guest chunks are borrowed for this call. Signature and blob consumers
 * can skip the instruction stream altogether.
 * @param {Source} bytes @param {boolean} [program]
 * @returns {SourceContainer | null}
 */
export function readDxbc(bytes, program = true){
    if (!bytes || bytes.length < 32 || dwordIn(bytes, 0) !== MAGIC)
    {
        return null;
    }
    const total = dwordIn(bytes, 24);
    const chunkCount = dwordIn(bytes, 28);
    if (total > bytes.length || 32 + chunkCount * 4 > bytes.length)
    {
        return null;
    }
    /** @type {Map<string, Source>} */
    const chunks = new Map();
    for (let index = 0; index < chunkCount; index++)
    {
        const at = dwordIn(bytes, 32 + index * 4);
        if (at + 8 > bytes.length)
        {
            return null;
        }
        const tag = dwordIn(bytes, at);
        const name = String.fromCharCode(tag & 255, tag >>> 8 & 255, tag >>> 16 & 255, tag >>> 24);
        const size = dwordIn(bytes, at + 4);
        if (at + 8 + size > bytes.length)
        {
            return null;
        }
        chunks.set(name, bytes.subarray(at + 8, at + 8 + size));
    }
    const shaderChunk = chunks.get('SHDR') ?? chunks.get('SHEX') ?? null;
    return {
        chunks,
        inputs: chunks.has('ISGN') ? parseSignature(/** @type {Source} */ (chunks.get('ISGN'))) : [],
        outputs: outputsOf(chunks),
        shader: program && shaderChunk ? parseShader(shaderChunk) : null,
    };
}

/**
 * The container a shader create accepts: one whose program is of the kind the
 * create makes. A pixel shader handed to `CreateVertexShader` is refused the
 * same way a blob that is no container at all is.
 *
 * @param {Uint8Array} bytes
 * @param {number} kind  A SHADER_KIND.
 * @param {number} [most]  The newest shader model the device takes, as 0xMm: 0x40 is
 *     4.0, the default, and 0x50 is 5.0.
 * @returns {DxbcContainer | null}
 */
export function parseShaderOfKind(bytes, kind, most = 0x40){
    const container = parseDxbc(bytes);
    const shader = container?.shader;
    if (!container || !shader || shader.kind !== kind || shader.major < 4
        || ((shader.major << 4) | shader.minor) > most)
    {
        return null;
    }
    return container;
}

/** The opcodes that declare views of raw and structured memory, and UAVs. */
const FIRST_BUFFER_DECLARATION = 156; // dcl_uav_typed
const LAST_BUFFER_DECLARATION = 162; // dcl_resource_structured
const CUSTOMDATA = 53;

/**
 * Whether a program declares an unordered-access view, or a raw or structured
 * resource or group memory. Shader model 4 has these only on hardware that
 * reports compute through shader model 4, which no device here does: a
 * feature level 10 device refuses such a program as Windows does there
 * (test_unaligned_raw_buffer_access).
 *
 * @param {ShaderProgram} shader
 */
export function declaresBufferViews(shader){
    const tokens = shader.tokens;
    let at = 0;
    while (at < tokens.length)
    {
        const token = tokens[at];
        const opcode = token & 0x7ff;
        if (opcode >= FIRST_BUFFER_DECLARATION && opcode <= LAST_BUFFER_DECLARATION)
        {
            return true;
        }
        const length = opcode === CUSTOMDATA ? tokens[at + 1] : (token >>> 24) & 0x7f;
        if (!length)
        {
            return false;
        }
        at += length;
    }
    return false;
}
