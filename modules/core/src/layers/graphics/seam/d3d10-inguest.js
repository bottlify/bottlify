/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * Direct3D 10's per-draw device calls as code the guest runs (`@guestCode`,
 * compiled into `d3d10-inguest.x86.js`): each writes the call into the
 * device's command ring and returns, and the host makes the ring's calls, in
 * order, on its way into any method of its own (`d3d10-ring.js`).
 *
 * Direct3D 11's immediate context is the same device under another
 * interface, its block one word past each of its pointers too: a call of
 * the two versions that means the same is the same routine and the same
 * record. Where 11's differs -- a shader set with class instances, a
 * viewport of floats, a map through the context -- a routine of its own
 * writes the record 10's would, or one of its own past the device's slots.
 *
 * This version's setters and draws are `void`: a rejected argument is the
 * debug layer's to report, and the program is told nothing. So a routine
 * answers for every call it can carry, with no state to check first; what
 * it leaves to the host is a ring with no room, a device with no ring, the
 * host's flag raised, an array past what a record holds, and a pointer to
 * an array that is not there.
 *
 * A record is the method's slot, its length in bytes, its arguments, and the
 * arrays it names copied after them (`commands.js` reads it). The device's
 * lock (`SHADOW.HELD`) is taken for the record as Direct3D 8's and 9's
 * routines take it, and the length is written last, with a locked
 * instruction, so a host on another executor reading the ring finds the
 * record whole.
 *
 * The offsets are the device block's (`shadow.js`); the test holds them to it.
 */

/**
 * The guest's memory: none of these touches the x87. An interface's block is
 * the word after its method table's, `self + 4` in a 32-bit process and
 * `self + 8` in a 64-bit one (`pointerBytes`), whose arrays of interfaces step
 * by eight as well.
 *
 * @typedef {import('../../win32/msvcrt/guest-code.js').GuestMemory
 *     & Pick<import('../../win32/msvcrt/guest-code.js').Guest, 'pointerBytes'>} Guest
 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').f32bits} f32bits */
/** @typedef {import('../../win32/msvcrt/guest-code.js').ptr} ptr */

/** `SHADOW.FLAGS`, `COMMANDS`, `COMMAND_BYTES`, `COMMAND_HEAD` and `HELD`. */
const COMMANDS = 4;
const COMMAND_BYTES = 8;
const COMMAND_HEAD = 12;
const HELD = 5488;
/** `SHADOW.LEFT_HELD`, `LEFT_HOST` and `HELD_WAITED`: how a lock found taken ended. */
const LEFT_HELD = 5524;
const LEFT_HOST = 5944;
const HELD_WAITED = 5948;
/** `FLAG_SLOW_PATH`, `HELD_GUEST`, `HELD_HOST` and `HELD_TRIES`. */
const FLAG_SLOW_PATH = 1;
const HELD_GUEST = 1;
const HELD_HOST = 2;
const HELD_TRIES = 1000;
/** Where a record's arguments begin. */
const ARGS = 8;

/** The slots of ID3D10Device's methods the routines carry, counted from QueryInterface's 0. */
const VS_SET_CONSTANT_BUFFERS = 3;
const PS_SET_SHADER_RESOURCES = 4;
const PS_SET_SHADER = 5;
const PS_SET_SAMPLERS = 6;
const VS_SET_SHADER = 7;
const DRAW_INDEXED = 8;
const DRAW = 9;
const PS_SET_CONSTANT_BUFFERS = 10;
const IA_SET_INPUT_LAYOUT = 11;
const IA_SET_VERTEX_BUFFERS = 12;
const IA_SET_INDEX_BUFFER = 13;
const DRAW_INDEXED_INSTANCED = 14;
const DRAW_INSTANCED = 15;
const GS_SET_CONSTANT_BUFFERS = 16;
const GS_SET_SHADER = 17;
const IA_SET_PRIMITIVE_TOPOLOGY = 18;
const VS_SET_SHADER_RESOURCES = 19;
const VS_SET_SAMPLERS = 20;
const GS_SET_SHADER_RESOURCES = 22;
const GS_SET_SAMPLERS = 23;
const OM_SET_RENDER_TARGETS = 24;
const OM_SET_BLEND_STATE = 25;
const OM_SET_DEPTH_STENCIL_STATE = 26;
const RS_SET_STATE = 29;
const RS_SET_VIEWPORTS = 30;
const RS_SET_SCISSOR_RECTS = 31;
const CLEAR_RENDER_TARGET_VIEW = 35;
const CLEAR_DEPTH_STENCIL_VIEW = 36;
const COPY_SUBRESOURCE_REGION = 32;
const COPY_RESOURCE = 33;
const UPDATE_SUBRESOURCE = 34;
/** The ring's record of a buffer's unmap, numbered past the device's slots (`commands.js`). */
const BUFFER_UNMAP = 98;
/** Direct3D 11's viewports, six floats each: the record after the buffer's unmap. */
const RS_SET_VIEWPORTS11 = 99;
/** A query's begin and end, which the host makes between two runs (`d3d10-ring.js`). */
const QUERY_BEGIN = 100;
const QUERY_END = 101;

/** `BUFFER10`'s offsets (`d3d10-ring.js`): a dynamic buffer's block. */
const B_FLAGS = 0;
const B_DEVICE = 4;
const B_CURRENT = 8;
const B_LENGTH = 12;
const B_MAPPED = 16;
const B_COUNT = 20;
const B_STRIDE = 24;
const B_AT = 28;
const B_MOVES = 32;
const B_PLAYED = 36;
const B_WANTED = 40;
const B_CHUNKS = 44;
/** D3D10_MAP_WRITE_DISCARD and _WRITE_NO_OVERWRITE. */
const WRITE_DISCARD = 4;
const WRITE_NO_OVERWRITE = 5;

/**
 * `BOUND10`'s (`d3d10-bound.js`): what the device has bound, kept by the routines that bind it and
 * handed out by the getters here. An entry is a word - the pointer the program gave, a count, a
 * topology - and the turn it was written in: of another turn, it is the host's to say.
 */
const TURN = 6144;
const OWED = 6148;
const ENTRIES = 6160;
const STREAM_WORDS = 10264;
const INDEX_WORDS = 10392;
const BLEND_WORDS = 10400;
const STENCIL_WORD = 10420;
const VIEWPORT_WORDS = 10424;
const SCISSOR_WORDS = 10808;
const OWED_LIST = 11064;
/** What a view has beside its pointer where nothing but shaders can bind its resource. */
const PLAIN_VIEW = 1;
/** The entries: a stage's, from its own on, then the others'. */
const VS = 0;
const PS = 160;
const GS = 320;
const CONSTANTS = 1;
const SAMPLERS = 16;
const RESOURCES = 32;
const LAYOUT = 480;
const TOPOLOGY = 481;
const INDICES = 482;
const RASTERIZER = 483;
const BLEND = 484;
const DEPTH_STATE = 485;
const VIEWPORTS = 486;
const SCISSORS = 487;
const STREAMS = 488;
const TARGETS = 504;
const DEPTH_VIEW = 512;
/** What a stage has places for (D3D10_COMMONSHADER_*_SLOT_COUNT). */
const CONSTANT_SLOTS = 14;
const SAMPLER_SLOTS = 16;
/** Whose viewports an entry counts, over the count: integers of Direct3D 10's, floats of 11's. */
const WHOLE_VIEWPORTS = 0x100;
const FLOAT_VIEWPORTS = 0x200;

/**
 * The most elements of an array a record copies: a call past it is the
 * host's. Sixteen is every input slot, sampler and viewport there is, and
 * the shader resources a program binds at once.
 */
const MOST = 16;

/**
 * The most shader resources a record copies: every input resource slot of a
 * stage (D3D10_COMMONSHADER_INPUT_RESOURCE_SLOT_COUNT). A program binds
 * twenty at once, past the sixteen of the other arrays.
 */
const MOST_RESOURCES = 128;

/**
 * The most bytes a buffer's update copies into the ring: constant buffers,
 * which programs update whole every draw, are a few hundred bytes; a larger
 * update is rarer and would crowd the ring.
 */
const MOST_UPDATE = 4096;

/**
 * The program's array a record copies, `bytes` of it and at most a page, read at both its ends
 * before `reserve`: a pointer that faults does so here, the program's fault as on Windows, where
 * one met in the copy left the device's lock held and a record half written, which hides every
 * one after it. 0 whatever is there.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32'>} guest @param {ptr} array @param {u32} bytes
 * @returns {u32}
 */
export function touch({ u32 }, array, bytes){
    if (bytes === 0)
    {
        return 0;
    }
    const first = u32(array);
    return ((first | u32(array + bytes - 4)) & 0) >>> 0;
}

/**
 * Takes the device's lock: 1, or 0 where the host holds it, at once, or a routine on another
 * executor still does after `HELD_TRIES` looks, as `takeHeld` of Direct3D 8 and 9 does
 * (`routines/assemble.js`). Read before it is exchanged again, so that who waits does not write
 * over the word of who holds it.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'compareExchange'>} guest @param {u32} device
 * @returns {u32}
 */
export function take({ u32, compareExchange }, device){
    let held = compareExchange(device + HELD, 0, HELD_GUEST);
    if (held === 0)
    {
        return 1;
    }
    for (let tries = HELD_TRIES; tries > 0 && held !== HELD_HOST; tries--)
    {
        held = u32(device + HELD);
        if (held === 0)
        {
            held = compareExchange(device + HELD, 0, HELD_GUEST);
            if (held === 0)
            {
                return tally({ u32, compareExchange }, (device + HELD_WAITED) >>> 0);
            }
        }
    }
    const word = (device + (held === HELD_HOST ? LEFT_HOST : LEFT_HELD)) >>> 0;
    const seen = tally({ u32, compareExchange }, word);
    return (seen - 1) >>> 0;
}

/**
 * One more in a word that routines on other executors count in too: 1.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'compareExchange'>} guest @param {u32} word
 * @returns {u32}
 */
export function tally({ u32, compareExchange }, word){
    let was = u32(word);
    let seen = compareExchange(word, was, (was + 1) >>> 0);
    while (seen !== was)
    {
        was = seen;
        seen = compareExchange(word, was, (was + 1) >>> 0);
    }
    return 1;
}

/**
 * Room for a record of `length` bytes in the ring of the device whose block
 * is `block`, with the device's lock taken: its address, or 0 -- no block,
 * no ring, the host's flag, the lock held for long, no room -- and then
 * nothing was taken.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'compareExchange'>} guest @param {u32} block @param {u32} length
 * @returns {u32}
 */
export function reserve({ u32, compareExchange }, block, length){
    if (block === 0 || (u32(block) & FLAG_SLOW_PATH) !== 0 || u32(block + COMMANDS) === 0)
    {
        return 0;
    }
    if (take({ u32, compareExchange }, block) === 0)
    {
        return 0;
    }
    const head = u32(block + COMMAND_HEAD);
    if (((head + length) >>> 0) > u32(block + COMMAND_BYTES)
        || compareExchange(block + COMMAND_HEAD, head, (head + length) >>> 0) !== head)
    {
        // The lock let go: 0 whatever the word held.
        return (compareExchange(block + HELD, HELD_GUEST, 0) & 0) >>> 0;
    }
    return (u32(block + COMMANDS) + head) >>> 0;
}

/**
 * A record finished: its slot, then its length with a locked instruction,
 * and the device's lock let go the same way.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'setU32' | 'compareExchange'>} guest
 * @param {u32} block @param {u32} record @param {u32} slot
 * @param {u32} length
 * @returns {u32}
 */
export function publish({ setU32, compareExchange }, block, record, slot, length){
    setU32(record, slot);
    const was = compareExchange(record + 4, 0, length);
    // 0 whatever the words held: a record's length is only ever written over zero.
    return ((compareExchange(block + HELD, HELD_GUEST, 0) | was) & 0) >>> 0;
}

/**
 * What a place has bound, kept for its getter: under the device's lock, as its record is written.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32'>} guest @param {u32} block @param {u32} entry
 * @param {u32} value
 * @returns {u32}
 */
export function keep({ u32, setU32 }, block, entry, value){
    setU32(block + ENTRIES + entry * 8, value);
    setU32(block + ENTRIES + entry * 8 + 4, u32(block + TURN));
    return 0;
}

/**
 * A record of one argument: a shader, a layout, a state, a topology.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} slot @param {u32} value @param {u32} entry  what it is bound as
 * @returns {u32}
 */
export function one({ u32, setU32, compareExchange, pointerBytes }, self, slot, value,
    entry)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 4);
    if (record === 0)
    {
        return 1;
    }
    setU32(record + ARGS, value);
    keep({ u32, setU32 }, u32(self + pointerBytes), entry, value);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record, slot, ARGS + 4);
}

/**
 * A stage's slots: the first, how many, and the objects, copied.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} slot @param {u32} start
 * @param {u32} count @param {ptr} objects @param {u32} most  the most a record copies
 * @param {u32} entry  its first place's @param {u32} places  a call past them binds nothing
 * @returns {u32}
 */
export function slots({ u32, setU32, compareExchange, pointerBytes }, self, slot, start, count,
    objects, most, entry, places)
{
    if (count > most || (objects === 0 && count !== 0)
        || touch({ u32 }, objects, Math.imul(count, pointerBytes) >>> 0) !== 0)
    {
        return 1;
    }
    const length = (ARGS + 8 + count * 4) >>> 0;
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), length);
    if (record === 0)
    {
        return 1;
    }
    setU32(record + ARGS, start);
    setU32(record + ARGS + 4, count);
    const block = u32(self + pointerBytes);
    const turn = u32(block + TURN);
    const kept = (block + ENTRIES + ((entry + start) >>> 0) * 8) >>> 0;
    const within = start <= places && count <= ((places - start) >>> 0) ? 1 : 0;
    for (let index = 0; index < (count | 0); index++)
    {
        const object = u32(objects + index * pointerBytes);
        setU32(record + ARGS + 8 + index * 4, object);
        if (within !== 0)
        {
            setU32(kept + index * 8, object);
            setU32(kept + index * 8 + 4, turn);
        }
    }
    return publish({ setU32, compareExchange }, block, record, slot, length);
}

/**
 * void VSSetShader(this, ID3D10VertexShader*)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} shader
 * @returns {u32}
 */
export function VSSetShader({ u32, setU32, compareExchange, host, pointerBytes }, self, shader){
    if (one({ u32, setU32, compareExchange, pointerBytes }, self, VS_SET_SHADER, shader,
        VS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSSetShader(this, ID3D10PixelShader*)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} shader
 * @returns {u32}
 */
export function PSSetShader({ u32, setU32, compareExchange, host, pointerBytes }, self, shader){
    if (one({ u32, setU32, compareExchange, pointerBytes }, self, PS_SET_SHADER, shader,
        PS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSSetShader(this, ID3D10GeometryShader*)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} shader
 * @returns {u32}
 */
export function GSSetShader({ u32, setU32, compareExchange, host, pointerBytes }, self, shader){
    if (one({ u32, setU32, compareExchange, pointerBytes }, self, GS_SET_SHADER, shader,
        GS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::VSSetShader(this, ID3D11VertexShader*,
 * ID3D11ClassInstance *const *, UINT count): 10's record where no class
 * instance is named.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} shader @param {u32} instances
 * @param {u32} count
 * @returns {u32}
 */
export function ContextVSSetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    shader,
    instances, count)
{
    if (count !== 0 || one({ u32, setU32, compareExchange, pointerBytes }, self, VS_SET_SHADER,
        shader, VS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::PSSetShader(this, ID3D11PixelShader*,
 * ID3D11ClassInstance *const *, UINT count)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} shader @param {u32} instances
 * @param {u32} count
 * @returns {u32}
 */
export function ContextPSSetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    shader,
    instances, count)
{
    if (count !== 0 || one({ u32, setU32, compareExchange, pointerBytes }, self, PS_SET_SHADER,
        shader, PS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::GSSetShader(this, ID3D11GeometryShader*,
 * ID3D11ClassInstance *const *, UINT count)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} shader @param {u32} instances
 * @param {u32} count
 * @returns {u32}
 */
export function ContextGSSetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    shader,
    instances, count)
{
    if (count !== 0 || one({ u32, setU32, compareExchange, pointerBytes }, self, GS_SET_SHADER,
        shader, GS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void IASetInputLayout(this, ID3D10InputLayout*)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} layout
 * @returns {u32}
 */
export function IASetInputLayout({ u32, setU32, compareExchange, host, pointerBytes }, self,
    layout)
{
    if (one({ u32, setU32, compareExchange, pointerBytes }, self, IA_SET_INPUT_LAYOUT,
        layout, LAYOUT) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void IASetPrimitiveTopology(this, D3D10_PRIMITIVE_TOPOLOGY)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} topology
 * @returns {u32}
 */
export function IASetPrimitiveTopology({ u32, setU32, compareExchange, host, pointerBytes },
    self, topology)
{
    if (one({ u32, setU32, compareExchange, pointerBytes }, self, IA_SET_PRIMITIVE_TOPOLOGY,
        topology, TOPOLOGY) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void RSSetState(this, ID3D10RasterizerState*)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} state
 * @returns {u32}
 */
export function RSSetState({ u32, setU32, compareExchange, host, pointerBytes }, self, state){
    if (one({ u32, setU32, compareExchange, pointerBytes }, self, RS_SET_STATE, state,
        RASTERIZER) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void VSSetConstantBuffers(this, UINT start, UINT count, ID3D10Buffer *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} buffers
 * @returns {u32}
 */
export function VSSetConstantBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    buffers)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, VS_SET_CONSTANT_BUFFERS,
        start, count,
        buffers, MOST, VS + CONSTANTS, CONSTANT_SLOTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSSetConstantBuffers(this, UINT start, UINT count, ID3D10Buffer *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} buffers
 * @returns {u32}
 */
export function PSSetConstantBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    buffers)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, PS_SET_CONSTANT_BUFFERS,
        start, count,
        buffers, MOST, PS + CONSTANTS, CONSTANT_SLOTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSSetConstantBuffers(this, UINT start, UINT count, ID3D10Buffer *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} buffers
 * @returns {u32}
 */
export function GSSetConstantBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    buffers)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, GS_SET_CONSTANT_BUFFERS,
        start, count,
        buffers, MOST, GS + CONSTANTS, CONSTANT_SLOTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void VSSetShaderResources(this, UINT start, UINT count,
 *                           ID3D10ShaderResourceView *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} views
 * @returns {u32}
 */
export function VSSetShaderResources({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    views)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, VS_SET_SHADER_RESOURCES,
        start, count,
        views, MOST_RESOURCES, VS + RESOURCES, MOST_RESOURCES) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSSetShaderResources(this, UINT start, UINT count,
 *                           ID3D10ShaderResourceView *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} views
 * @returns {u32}
 */
export function PSSetShaderResources({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    views)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, PS_SET_SHADER_RESOURCES,
        start, count,
        views, MOST_RESOURCES, PS + RESOURCES, MOST_RESOURCES) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSSetShaderResources(this, UINT start, UINT count,
 *                           ID3D10ShaderResourceView *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} views
 * @returns {u32}
 */
export function GSSetShaderResources({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    views)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, GS_SET_SHADER_RESOURCES,
        start, count,
        views, MOST_RESOURCES, GS + RESOURCES, MOST_RESOURCES) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void VSSetSamplers(this, UINT start, UINT count, ID3D10SamplerState *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} samplers
 * @returns {u32}
 */
export function VSSetSamplers({ u32, setU32, compareExchange, host, pointerBytes }, self, start,
    count,
    samplers)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, VS_SET_SAMPLERS, start, count,
        samplers, MOST, VS + SAMPLERS, SAMPLER_SLOTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSSetSamplers(this, UINT start, UINT count, ID3D10SamplerState *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} samplers
 * @returns {u32}
 */
export function PSSetSamplers({ u32, setU32, compareExchange, host, pointerBytes }, self, start,
    count,
    samplers)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, PS_SET_SAMPLERS, start, count,
        samplers, MOST, PS + SAMPLERS, SAMPLER_SLOTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSSetSamplers(this, UINT start, UINT count, ID3D10SamplerState *const *)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} samplers
 * @returns {u32}
 */
export function GSSetSamplers({ u32, setU32, compareExchange, host, pointerBytes }, self, start,
    count,
    samplers)
{
    if (slots({ u32, setU32, compareExchange, pointerBytes }, self, GS_SET_SAMPLERS, start, count,
        samplers, MOST, GS + SAMPLERS, SAMPLER_SLOTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void IASetVertexBuffers(this, UINT start, UINT count, ID3D10Buffer *const *,
 *                         const UINT *strides, const UINT *offsets)
 *
 * The record: the first slot, how many, then the buffers, the strides and
 * the offsets, each `count` words.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count
 * @param {ptr} buffers @param {ptr} strides @param {ptr} offsets
 * @returns {u32}
 */
export function IASetVertexBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count,
    buffers, strides, offsets)
{
    if (count > MOST || (count !== 0 && (buffers === 0 || strides === 0 || offsets === 0))
        || touch({ u32 }, buffers, Math.imul(count, pointerBytes) >>> 0) !== 0
        || touch({ u32 }, strides, (count * 4) >>> 0) !== 0
        || touch({ u32 }, offsets, (count * 4) >>> 0) !== 0)
    {
        return host();
    }
    const length = (ARGS + 8 + count * 12) >>> 0;
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), length);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, start);
    setU32(record + ARGS + 4, count);
    const stridesAt = (record + ARGS + 8 + count * 4) >>> 0;
    const offsetsAt = (stridesAt + count * 4) >>> 0;
    const block = u32(self + pointerBytes);
    const turn = u32(block + TURN);
    for (let index = 0; index < (count | 0); index++)
    {
        const buffer = u32(buffers + index * pointerBytes);
        const stride = u32(strides + index * 4);
        const offset = u32(offsets + index * 4);
        setU32(record + ARGS + 8 + index * 4, buffer);
        setU32(stridesAt + index * 4, stride);
        setU32(offsetsAt + index * 4, offset);
        // One past the sixteen kept is the host's to hand out.
        const place = (start + index) >>> 0;
        if (start < MOST && place < MOST)
        {
            setU32(block + ENTRIES + ((STREAMS + place) >>> 0) * 8, buffer);
            setU32(block + ENTRIES + ((STREAMS + place) >>> 0) * 8 + 4, turn);
            setU32(block + STREAM_WORDS + place * 8, stride);
            setU32(block + STREAM_WORDS + place * 8 + 4, offset);
        }
    }
    return publish({ setU32, compareExchange }, block, record, IA_SET_VERTEX_BUFFERS, length);
}

/**
 * void IASetIndexBuffer(this, ID3D10Buffer*, DXGI_FORMAT, UINT offset)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} buffer @param {u32} format
 * @param {u32} offset
 * @returns {u32}
 */
export function IASetIndexBuffer({ u32, setU32, compareExchange, host, pointerBytes }, self,
    buffer, format,
    offset)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 12);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, buffer);
    setU32(record + ARGS + 4, format);
    setU32(record + ARGS + 8, offset);
    const block = u32(self + pointerBytes);
    keep({ u32, setU32 }, block, INDICES, buffer);
    setU32(block + INDEX_WORDS, format);
    setU32(block + INDEX_WORDS + 4, offset);
    return publish({ setU32, compareExchange }, block, record, IA_SET_INDEX_BUFFER, ARGS + 12);
}

/**
 * void OMSetRenderTargets(this, UINT count, ID3D10RenderTargetView *const *,
 *                         ID3D10DepthStencilView*)
 *
 * The record: how many, the depth view, then the targets.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {ptr} views
 * @param {u32} depth
 * @returns {u32}
 */
export function OMSetRenderTargets({ u32, setU32, compareExchange, host, pointerBytes }, self,
    count, views,
    depth)
{
    if (count > 8 || (views === 0 && count !== 0)
        || touch({ u32 }, views, Math.imul(count, pointerBytes) >>> 0) !== 0)
    {
        return host();
    }
    const length = (ARGS + 8 + count * 4) >>> 0;
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), length);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, count);
    setU32(record + ARGS + 4, depth);
    const block = u32(self + pointerBytes);
    const turn = u32(block + TURN);
    const targets = (block + ENTRIES + TARGETS * 8) >>> 0;
    for (let index = 0; index < 8; index++)
    {
        const view = index < (count | 0) ? u32(views + index * pointerBytes) : 0;
        setU32(targets + index * 8, view);
        setU32(targets + index * 8 + 4, turn);
        if (index < (count | 0))
        {
            setU32(record + ARGS + 8 + index * 4, view);
        }
    }
    keep({ u32, setU32 }, block, DEPTH_VIEW, depth);
    return publish({ setU32, compareExchange }, block, record, OM_SET_RENDER_TARGETS, length);
}

/**
 * void OMSetBlendState(this, ID3D10BlendState*, const FLOAT factor[4], UINT mask)
 *
 * The record: the state, the mask, whether there is a factor, and the
 * factor's four floats as bits (zero without one).
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} state @param {ptr} factor
 * @param {u32} mask
 * @returns {u32}
 */
export function OMSetBlendState({ u32, setU32, compareExchange, host, pointerBytes }, self,
    state, factor,
    mask)
{
    if (factor !== 0 && touch({ u32 }, factor, 16) !== 0)
    {
        return host();
    }
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 28);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, state);
    setU32(record + ARGS + 4, mask);
    setU32(record + ARGS + 8, factor === 0 ? 0 : 1);
    const block = u32(self + pointerBytes);
    for (let index = 0; index < 4; index++)
    {
        const value = factor === 0 ? 0 : u32(factor + index * 4);
        setU32(record + ARGS + 12 + index * 4, value);
        // No factor is one of ones.
        setU32(block + BLEND_WORDS + index * 4, factor === 0 ? 0x3f800000 : value);
    }
    setU32(block + BLEND_WORDS + 16, mask);
    keep({ u32, setU32 }, block, BLEND, state);
    return publish({ setU32, compareExchange }, block, record, OM_SET_BLEND_STATE, ARGS + 28);
}

/**
 * void OMSetDepthStencilState(this, ID3D10DepthStencilState*, UINT stencilRef)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} state @param {u32} reference
 * @returns {u32}
 */
export function OMSetDepthStencilState({ u32, setU32, compareExchange, host, pointerBytes },
    self, state,
    reference)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 8);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, state);
    setU32(record + ARGS + 4, reference);
    const block = u32(self + pointerBytes);
    setU32(block + STENCIL_WORD, reference);
    keep({ u32, setU32 }, block, DEPTH_STATE, state);
    return publish({ setU32, compareExchange }, block, record, OM_SET_DEPTH_STENCIL_STATE,
        ARGS + 8);
}

/**
 * void RSSetViewports(this, UINT count, const D3D10_VIEWPORT*): six words each.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {ptr} viewports
 * @returns {u32}
 */
export function RSSetViewports({ u32, setU32, compareExchange, host, pointerBytes }, self, count,
    viewports)
{
    if (counted({ u32, setU32, compareExchange, pointerBytes }, self, RS_SET_VIEWPORTS, count,
        viewports, 6, VIEWPORTS, VIEWPORT_WORDS, WHOLE_VIEWPORTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::RSSetViewports(this, UINT count, const D3D11_VIEWPORT*):
 * six floats each, in a record of their own.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {ptr} viewports
 * @returns {u32}
 */
export function ContextRSSetViewports({ u32, setU32, compareExchange, host, pointerBytes }, self,
    count,
    viewports)
{
    if (counted({ u32, setU32, compareExchange, pointerBytes }, self, RS_SET_VIEWPORTS11, count,
        viewports, 6, VIEWPORTS, VIEWPORT_WORDS, FLOAT_VIEWPORTS) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * A record of how many items, then the items, `words` dwords each, copied: 0 once written, 1 where
 * the host has to make the call. Kept in the block at `kept`, `kind` over their count.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} slot @param {u32} count @param {ptr} items @param {u32} words
 * @param {u32} entry @param {u32} kept @param {u32} kind @returns {u32}
 */
export function counted({ u32, setU32, compareExchange, pointerBytes }, self, slot, count, items,
    words, entry, kept, kind)
{
    const copied = Math.imul(count, words);
    if (count > MOST || (items === 0 && count !== 0)
        || touch({ u32 }, items, (copied * 4) >>> 0) !== 0)
    {
        return 1;
    }
    const length = (ARGS + 4 + copied * 4) >>> 0;
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), length);
    if (record === 0)
    {
        return 1;
    }
    setU32(record + ARGS, count);
    const block = u32(self + pointerBytes);
    for (let index = 0; index < (copied | 0); index++)
    {
        const word = u32(items + index * 4);
        setU32(record + ARGS + 4 + index * 4, word);
        setU32(block + kept + index * 4, word);
    }
    keep({ u32, setU32 }, block, entry, (kind | count) >>> 0);
    return publish({ setU32, compareExchange }, block, record, slot, length);
}

/**
 * void RSSetScissorRects(this, UINT count, const D3D10_RECT*): four words each.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {ptr} rects
 * @returns {u32}
 */
export function RSSetScissorRects({ u32, setU32, compareExchange, host, pointerBytes }, self,
    count, rects)
{
    if (counted({ u32, setU32, compareExchange, pointerBytes }, self, RS_SET_SCISSOR_RECTS, count,
        rects, 4, SCISSORS, SCISSOR_WORDS, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void Draw(this, UINT vertexCount, UINT startVertex)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {u32} start
 * @returns {u32}
 */
export function Draw({ u32, setU32, compareExchange, host, pointerBytes }, self, count, start){
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 8);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, count);
    setU32(record + ARGS + 4, start);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record, DRAW, ARGS + 8);
}

/**
 * void DrawIndexed(this, UINT indexCount, UINT startIndex, INT baseVertex)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {u32} start
 * @param {u32} base
 * @returns {u32}
 */
export function DrawIndexed({ u32, setU32, compareExchange, host, pointerBytes }, self, count,
    start, base)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 12);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, count);
    setU32(record + ARGS + 4, start);
    setU32(record + ARGS + 8, base);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record, DRAW_INDEXED,
        ARGS + 12);
}

/**
 * void DrawInstanced(this, UINT vertexCount, UINT instanceCount, UINT startVertex,
 *                    UINT startInstance)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {u32} instances
 * @param {u32} start @param {u32} first
 * @returns {u32}
 */
export function DrawInstanced({ u32, setU32, compareExchange, host, pointerBytes }, self, count,
    instances,
    start, first)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 16);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, count);
    setU32(record + ARGS + 4, instances);
    setU32(record + ARGS + 8, start);
    setU32(record + ARGS + 12, first);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record, DRAW_INSTANCED,
        ARGS + 16);
}

/**
 * void DrawIndexedInstanced(this, UINT indexCount, UINT instanceCount, UINT startIndex,
 *                           INT baseVertex, UINT startInstance)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {u32} instances
 * @param {u32} start @param {u32} base @param {u32} first
 * @returns {u32}
 */
export function DrawIndexedInstanced({ u32, setU32, compareExchange, host, pointerBytes }, self,
    count,
    instances, start, base, first)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 20);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, count);
    setU32(record + ARGS + 4, instances);
    setU32(record + ARGS + 8, start);
    setU32(record + ARGS + 12, base);
    setU32(record + ARGS + 16, first);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record,
        DRAW_INDEXED_INSTANCED,
        ARGS + 20);
}

/**
 * void ClearRenderTargetView(this, ID3D10RenderTargetView*, const FLOAT colour[4])
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} view @param {ptr} colour
 * @returns {u32}
 */
export function ClearRenderTargetView({ u32, setU32, compareExchange, host, pointerBytes }, self,
    view,
    colour)
{
    if (colour === 0 || touch({ u32 }, colour, 16) !== 0)
    {
        return host();
    }
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 20);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, view);
    for (let index = 0; index < 4; index++)
    {
        setU32(record + ARGS + 4 + index * 4, u32(colour + index * 4));
    }
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record,
        CLEAR_RENDER_TARGET_VIEW,
        ARGS + 20);
}

/**
 * void ClearDepthStencilView(this, ID3D10DepthStencilView*, UINT flags, FLOAT depth,
 *                            UINT8 stencil): the depth as its bits.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} view @param {u32} flags
 * @param {f32bits} depth @param {u32} stencil
 * @returns {u32}
 */
export function ClearDepthStencilView({ u32, setU32, compareExchange, host, pointerBytes }, self,
    view, flags,
    depth, stencil)
{
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 16);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, view);
    setU32(record + ARGS + 4, flags);
    setU32(record + ARGS + 8, depth);
    setU32(record + ARGS + 12, stencil & 0xff);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record,
        CLEAR_DEPTH_STENCIL_VIEW,
        ARGS + 16);
}

/**
 * void CopyResource(this, ID3D10Resource *to, ID3D10Resource *from).
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} to @param {u32} from
 * @returns {u32}
 */
export function CopyResource({ u32, setU32, compareExchange, host, pointerBytes }, self, to, from){
    const record = reserve({ u32, compareExchange }, u32(self + pointerBytes), ARGS + 8);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, to);
    setU32(record + ARGS + 4, from);
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record, COPY_RESOURCE,
        ARGS + 8);
}

/**
 * void CopySubresourceRegion(this, ID3D10Resource *to, UINT into, UINT x, UINT y, UINT z,
 *     ID3D10Resource *from, UINT of, const D3D10_BOX *box): whether there is a box, and its six
 * words after the arguments.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} to @param {u32} into @param {u32} x
 * @param {u32} y @param {u32} z @param {u32} from @param {u32} of @param {ptr} box
 * @returns {u32}
 */
export function CopySubresourceRegion({ u32, setU32, compareExchange, host, pointerBytes }, self,
    to, into, x, y, z, from, of, box)
{
    const boxed = box !== 0 ? 24 : 0;
    const record = touch({ u32 }, box, boxed) !== 0 ? 0
        : reserve({ u32, compareExchange }, u32(self + pointerBytes), (ARGS + 32 + boxed) >>> 0);
    if (record === 0)
    {
        return host();
    }
    setU32(record + ARGS, to);
    setU32(record + ARGS + 4, into);
    setU32(record + ARGS + 8, x);
    setU32(record + ARGS + 12, y);
    setU32(record + ARGS + 16, z);
    setU32(record + ARGS + 20, from);
    setU32(record + ARGS + 24, of);
    setU32(record + ARGS + 28, boxed);
    for (let at = 0; at < boxed; at += 4)
    {
        setU32(record + ARGS + 32 + at, u32(box + at));
    }
    return publish({ setU32, compareExchange }, u32(self + pointerBytes), record,
        COPY_SUBRESOURCE_REGION, (ARGS + 32 + boxed) >>> 0);
}

/**
 * HRESULT ID3D10Buffer::Map(this, D3D10_MAP, UINT flags, void **data), for a
 * dynamic buffer whose bytes live in guest memory: NO_OVERWRITE hands out the
 * storage the buffer is on; DISCARD moves it onto the next of its storages,
 * which go round, where no unmap in the ring still names it. Every
 * other map, a buffer mapped already, and a DISCARD with no storage free are
 * the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} type @param {u32} flags
 * @param {ptr} out
 * @returns {u32}
 */
export function BufferMap({ u32, setU32, compareExchange, host, pointerBytes }, self, type,
    flags, out)
{
    const storage = out === 0 ? 0 : mapStorage({ u32, setU32, compareExchange, pointerBytes },
        self, type);
    if (storage === 0)
    {
        return host();
    }
    setU32(out, storage);
    if (pointerBytes === 8)
    {
        setU32(out + 4, 0);
    }
    return 0;
}

/**
 * HRESULT ID3D11DeviceContext::Map(this, ID3D11Resource*, UINT subresource,
 * D3D11_MAP, UINT flags, D3D11_MAPPED_SUBRESOURCE*): a dynamic buffer's map
 * as `BufferMap`, its pitches the buffer's length as the host answers them.
 * A deferred context has no ring (the word past its pointer is zero): its
 * maps are the host's, kept apart for its command list.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} resource @param {u32} subresource
 * @param {u32} type @param {u32} flags @param {ptr} out
 * @returns {u32}
 */
export function ContextMap({ u32, setU32, compareExchange, host, pointerBytes }, self, resource,
    subresource, type, flags, out)
{
    const storage = out === 0 || resource === 0 || subresource !== 0
        || u32(self + pointerBytes) === 0 ? 0
        : mapStorage({ u32, setU32, compareExchange, pointerBytes }, resource, type);
    if (storage === 0)
    {
        return host();
    }
    const length = u32(u32(resource + pointerBytes) + B_LENGTH);
    setU32(out, storage);
    if (pointerBytes === 8)
    {
        setU32(out + 4, 0);
    }
    setU32(out + pointerBytes, length);
    setU32(out + pointerBytes + 4, length);
    return 0;
}

/**
 * A dynamic buffer mapped in the guest: the storage it is now on, or 0 where
 * the host has to make the map. The device's lock is let go before the
 * answer, so the program's pointer is written through with it free.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} buffer @param {u32} type
 * @returns {u32}
 */
export function mapStorage({ u32, setU32, compareExchange, pointerBytes }, buffer, type){
    const block = u32(buffer + pointerBytes);
    // A buffer with no storage (`B_CURRENT` 0) has a block for its updates
    // alone: its bytes live on the host.
    if (block === 0 || (u32(block + B_FLAGS) & FLAG_SLOW_PATH) !== 0
        || u32(block + B_CURRENT) === 0 || u32(block + B_MAPPED) !== 0
        || (type !== WRITE_DISCARD && type !== WRITE_NO_OVERWRITE))
    {
        return 0;
    }
    const device = u32(block + B_DEVICE);
    if (device === 0 || (u32(device) & FLAG_SLOW_PATH) !== 0
        || take({ u32, compareExchange }, device) === 0)
    {
        return 0;
    }
    const moves = u32(block + B_MOVES);
    const count = u32(block + B_COUNT);
    // The storages left and not played yet are the ones behind: all but the one it is on, and
    // the next is the oldest of them.
    if (type === WRITE_DISCARD && ((moves - u32(block + B_PLAYED) + 1) >>> 0) >= count
        && (tally({ u32, compareExchange }, (block + B_WANTED) >>> 0)
            & letGo({ compareExchange }, device)) !== 0)
    {
        return 0;
    }
    if (type === WRITE_DISCARD)
    {
        let at = (u32(block + B_AT) + 1) >>> 0;
        if (at >= count)
        {
            at = 0;
        }
        let next = (u32(block + B_CURRENT) + u32(block + B_STRIDE)) >>> 0;
        if ((at & (at - 1)) === 0)
        {
            // The first of a chunk: of the n-th, from 1 on, number 2^(n-1).
            let chunk = 0;
            while ((at >>> chunk) !== 0)
            {
                chunk++;
            }
            next = u32(block + B_CHUNKS + chunk * 4);
        }
        setU32(block + B_AT, at);
        setU32(block + B_CURRENT, next);
        setU32(block + B_MOVES, (moves + 1) >>> 0);
    }
    setU32(block + B_MAPPED, type);
    const storage = u32(block + B_CURRENT);
    if (letGo({ compareExchange }, device) === 0)
    {
        return 0;
    }
    return storage;
}

/**
 * The device's lock let go with a locked instruction: 1, whatever the word held.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'compareExchange'>} guest @param {u32} device
 * @returns {u32}
 */
export function letGo({ compareExchange }, device){
    return ((compareExchange(device + HELD, HELD_GUEST, 0) & 0) + 1) >>> 0;
}

/**
 * void ID3D10Buffer::Unmap(this), of a map the guest made: the unmap goes into
 * the device's ring, naming the storage the buffer is on and how it was
 * mapped, and the host takes what the program wrote there in its turn. An
 * unmap of a map the host made is the host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self
 * @returns {u32}
 */
export function BufferUnmap({ u32, setU32, compareExchange, host, pointerBytes }, self){
    if (unmapStorage({ u32, setU32, compareExchange, pointerBytes }, self) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::Unmap(this, ID3D11Resource*, UINT subresource):
 * a dynamic buffer's unmap of a map the guest made, as `BufferUnmap`.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} resource @param {u32} subresource
 * @returns {u32}
 */
export function ContextUnmap({ u32, setU32, compareExchange, host, pointerBytes }, self, resource,
    subresource)
{
    if (resource === 0 || subresource !== 0 || u32(self + pointerBytes) === 0
        || unmapStorage({ u32, setU32, compareExchange, pointerBytes }, resource) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * The unmap of a map the guest made, into the ring: 0 once written, 1 where
 * the host has to make it.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} buffer
 * @returns {u32}
 */
export function unmapStorage({ u32, setU32, compareExchange, pointerBytes }, buffer){
    const block = u32(buffer + pointerBytes);
    if (block === 0 || (u32(block + B_FLAGS) & FLAG_SLOW_PATH) !== 0
        || u32(block + B_MAPPED) === 0)
    {
        return 1;
    }
    const device = u32(block + B_DEVICE);
    const record = reserve({ u32, compareExchange }, device, ARGS + 12);
    if (record === 0)
    {
        return 1;
    }
    setU32(record + ARGS, buffer >>> 0);
    setU32(record + ARGS + 4, u32(block + B_CURRENT));
    setU32(record + ARGS + 8, u32(block + B_MAPPED));
    setU32(block + B_MAPPED, 0);
    return publish({ setU32, compareExchange }, device, record, BUFFER_UNMAP, ARGS + 12);
}

/**
 * void UpdateSubresource(this, ID3D10Resource*, UINT subresource,
 * const D3D10_BOX*, const void *data, UINT rowPitch, UINT depthPitch): a
 * buffer of this device updated whole, with no box, goes into the ring with
 * its bytes copied after the arguments -- the call copies them as it is
 * made, and the program may write its source again at once. A texture, a
 * box, a buffer past `MOST_UPDATE` or of a length not whole words are the
 * host's.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} resource @param {u32} subresource
 * @param {ptr} box @param {ptr} data @param {u32} rowPitch @param {u32} depthPitch
 * @returns {u32}
 */
export function UpdateSubresource({ u32, setU32, compareExchange, host, pointerBytes }, self,
    resource, subresource, box, data, rowPitch, depthPitch)
{
    if (updateBuffer({ u32, setU32, compareExchange, pointerBytes }, self, resource, subresource,
        box, data, rowPitch, depthPitch) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * A buffer's whole update into the ring: 0 once written, 1 where the host
 * has to make it. The buffer's block names its device, so a buffer of
 * another device, or a resource with no block (a texture), is the host's.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} resource @param {u32} subresource @param {ptr} box
 * @param {ptr} data @param {u32} rowPitch @param {u32} depthPitch
 * @returns {u32}
 */
export function updateBuffer({ u32, setU32, compareExchange, pointerBytes }, self, resource,
    subresource, box, data, rowPitch, depthPitch)
{
    if (resource === 0 || subresource !== 0 || box !== 0 || data === 0)
    {
        return 1;
    }
    const device = u32(self + pointerBytes);
    const block = u32(resource + pointerBytes);
    if (device === 0 || block === 0 || u32(block + B_DEVICE) !== device
        || (u32(block + B_FLAGS) & FLAG_SLOW_PATH) !== 0)
    {
        return 1;
    }
    const bytes = u32(block + B_LENGTH);
    if (bytes > MOST_UPDATE || (bytes & 3) !== 0 || touch({ u32 }, data, bytes) !== 0)
    {
        return 1;
    }
    const length = (ARGS + 16 + bytes) >>> 0;
    const record = reserve({ u32, compareExchange }, device, length);
    if (record === 0)
    {
        return 1;
    }
    setU32(record + ARGS, resource);
    setU32(record + ARGS + 4, rowPitch);
    setU32(record + ARGS + 8, depthPitch);
    setU32(record + ARGS + 12, bytes);
    for (let at = 0; at < (bytes | 0); at += 4)
    {
        setU32(record + ARGS + 16 + at, u32(data + at));
    }
    return publish({ setU32, compareExchange }, device, record, UPDATE_SUBRESOURCE, length);
}

/**
 * Whether a place says what is bound there now: the host left every routine its way, and the
 * entry is of this turn.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32'>} guest @param {u32} block @param {u32} entry
 * @returns {u32}
 */
export function told({ u32 }, block, entry){
    return block !== 0 && (u32(block) & FLAG_SLOW_PATH) === 0
        && u32(block + ENTRIES + entry * 8 + 4) === u32(block + TURN) ? 1 : 0;
}

/**
 * Whether the guest may hand an object out: somebody has a reference of it still, and a view of a
 * shader's (`views`) is one no other binding undoes.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'pointerBytes'>} guest @param {u32} object @param {u32} views
 * @returns {u32}
 */
export function handable({ u32, pointerBytes }, object, views){
    const count = u32(object + pointerBytes * 2);
    return count !== 0 && u32(count) !== 0
        && (views === 0 || u32(object + pointerBytes) === PLAIN_VIEW) ? 1 : 0;
}

/**
 * One reference more on what a place holds: 1, or 0 where nobody has one left, which is the host's
 * to hand out. A place with nothing is 1.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'compareExchange' | 'pointerBytes'>} guest @param {u32} object
 * @returns {u32}
 */
export function refer({ u32, compareExchange, pointerBytes }, object){
    if (object === 0)
    {
        return 1;
    }
    const count = u32(object + pointerBytes * 2);
    let was = count === 0 ? 0 : u32(count);
    while (was !== 0)
    {
        const seen = compareExchange(count, was, (was + 1) >>> 0);
        if (seen === was)
        {
            return 1;
        }
        was = seen;
    }
    return 0;
}

/**
 * An interface written to an out-parameter, as wide as the process's pointers are.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'setU32' | 'pointerBytes'>} guest @param {ptr} out @param {u32} object
 * @returns {u32}
 */
export function hand({ setU32, pointerBytes }, out, object){
    setU32(out, object);
    if (pointerBytes === 8)
    {
        setU32(out + 4, 0);
    }
    return 0;
}

/**
 * What `count` places from `entry` on hold, and `second` where `secondOut` is given, each with a
 * reference: 0, or 1 where the host has to. Of `views` only those nothing else unbinds.
 *
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} entry @param {u32} count @param {ptr} out
 * @param {u32} second @param {ptr} secondOut @param {u32} views
 * @returns {u32}
 */
export function handOut({ u32, setU32, compareExchange, pointerBytes }, self, entry, count, out,
    second, secondOut, views)
{
    const block = u32(self + pointerBytes);
    if (block === 0 || (u32(block) & FLAG_SLOW_PATH) !== 0)
    {
        return 1;
    }
    // Written as it was: an array the program may not write faults here, and not with the lock.
    if (count !== 0)
    {
        setU32(out, u32(out));
        const last = (Math.imul(count, pointerBytes) - 4) >>> 0;
        setU32(out + last, u32(out + last));
    }
    if (secondOut !== 0)
    {
        setU32(secondOut, u32(secondOut));
        setU32(secondOut + pointerBytes - 4, u32(secondOut + pointerBytes - 4));
    }
    if (take({ u32, compareExchange }, block) === 0)
    {
        return 1;
    }
    // Held until all are referred to, so no other thread unbinds one between. Where one has no
    // reference left by then, those before it are owed back: the host gives them (`OWED`).
    const all = (count + (secondOut === 0 ? 0 : 1)) >>> 0;
    let good = u32(block + OWED) === 0 ? 1 : 0;
    let done = 0;
    for (let index = 0; index < (all | 0) && good !== 0; index++)
    {
        const place = index < (count | 0) ? (entry + index) >>> 0 : second;
        const object = u32(block + ENTRIES + place * 8);
        if (told({ u32 }, block, place) === 0 || (object !== 0
            && handable({ u32, pointerBytes }, object, views) === 0))
        {
            good = 0;
        }
    }
    for (let index = 0; index < (all | 0) && good !== 0; index++)
    {
        const place = index < (count | 0) ? (entry + index) >>> 0 : second;
        const object = u32(block + ENTRIES + place * 8);
        if (refer({ u32, compareExchange, pointerBytes }, object) === 0)
        {
            good = 0;
        }
        else
        {
            done++;
        }
    }
    for (let index = 0; index < done; index++)
    {
        const place = index < (count | 0) ? (entry + index) >>> 0 : second;
        const object = u32(block + ENTRIES + place * 8);
        if (good === 0)
        {
            setU32(block + OWED_LIST + index * 4, object);
        }
        else if (index < (count | 0))
        {
            hand({ setU32, pointerBytes }, out + index * pointerBytes, object);
        }
        else
        {
            hand({ setU32, pointerBytes }, secondOut, object);
        }
    }
    if (good === 0 && done !== 0)
    {
        setU32(block + OWED, done);
    }
    letGo({ compareExchange }, block);
    return good === 0 ? 1 : 0;
}

/**
 * `words` dwords of the block for a getter, where it asks for them.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32'>} guest @param {u32} from @param {ptr} out
 * @param {u32} words
 * @returns {u32}
 */
export function handWords({ u32, setU32 }, from, out, words){
    if (out !== 0)
    {
        for (let index = 0; index < (words | 0); index++)
        {
            setU32(out + index * 4, u32(from + index * 4));
        }
    }
    return 0;
}

/**
 * A getter of a run of a stage's places: 0, or 1 where the host has to make it.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} entry @param {u32} places @param {u32} start @param {u32} count
 * @param {ptr} out @param {u32} views
 * @returns {u32}
 */
export function handRun({ u32, setU32, compareExchange, pointerBytes }, self, entry, places, start,
    count, out, views)
{
    if (out === 0 || start > places || count > ((places - start) >>> 0))
    {
        return 1;
    }
    return handOut({ u32, setU32, compareExchange, pointerBytes }, self, (entry + start) >>> 0,
        count, out, 0, 0, views);
}

/**
 * What was copied in `counted`: how many into `countAt` where there is no `out`; else as many as it
 * has room for, zeros after them, and how many those were. 0, or 1 for the host's.
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'pointerBytes'>} guest
 * @param {ptr} self @param {u32} entry @param {u32} kept @param {u32} words @param {u32} kind
 * @param {ptr} countAt @param {ptr} out
 * @returns {u32}
 */
export function handCounted({ u32, setU32, pointerBytes }, self, entry, kept, words, kind, countAt,
    out)
{
    const block = u32(self + pointerBytes);
    if (countAt === 0 || told({ u32 }, block, entry) === 0)
    {
        return 1;
    }
    const value = u32(block + ENTRIES + entry * 8);
    const bound = (value & 0xff) >>> 0;
    if (((value - bound) >>> 0) !== (kind >>> 0))
    {
        return 1;
    }
    if (out === 0)
    {
        setU32(countAt, bound);
        return 0;
    }
    const room = u32(countAt) > MOST ? MOST : u32(countAt);
    const given = room < bound ? room : bound;
    for (let index = 0; index < (Math.imul(room, words) | 0); index++)
    {
        setU32(out + index * 4, index < (Math.imul(given, words) | 0)
            ? u32(block + kept + index * 4) : 0);
    }
    setU32(countAt, given);
    return 0;
}

/**
 * void VSGetShader(this, ID3D10VertexShader **shader)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out
 * @returns {u32}
 */
export function VSGetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, VS, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::VSGetShader(this, ID3D11VertexShader **shader,
 * ID3D11ClassInstance **instances, UINT *count): no instance is ever bound.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out @param {ptr} instances
 * @param {ptr} countAt
 * @returns {u32}
 */
export function ContextVSGetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out, instances, countAt)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, VS, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    if (countAt !== 0)
    {
        setU32(countAt, 0);
    }
    return 0;
}

/**
 * void VSGetConstantBuffers(this, UINT start, UINT count, ID3D10Buffer **buffers)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function VSGetConstantBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, VS + CONSTANTS,
        CONSTANT_SLOTS, start, count, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void VSGetShaderResources(this, UINT start, UINT count, ID3D10ShaderResourceView **views)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function VSGetShaderResources({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, VS + RESOURCES,
        MOST_RESOURCES, start, count, out, 1) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void VSGetSamplers(this, UINT start, UINT count, ID3D10SamplerState **samplers)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function VSGetSamplers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, VS + SAMPLERS,
        SAMPLER_SLOTS, start, count, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSGetShader(this, ID3D10PixelShader **shader)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out
 * @returns {u32}
 */
export function PSGetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, PS, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::PSGetShader(this, ID3D11PixelShader **shader,
 * ID3D11ClassInstance **instances, UINT *count): no instance is ever bound.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out @param {ptr} instances
 * @param {ptr} countAt
 * @returns {u32}
 */
export function ContextPSGetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out, instances, countAt)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, PS, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    if (countAt !== 0)
    {
        setU32(countAt, 0);
    }
    return 0;
}

/**
 * void PSGetConstantBuffers(this, UINT start, UINT count, ID3D10Buffer **buffers)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function PSGetConstantBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, PS + CONSTANTS,
        CONSTANT_SLOTS, start, count, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSGetShaderResources(this, UINT start, UINT count, ID3D10ShaderResourceView **views)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function PSGetShaderResources({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, PS + RESOURCES,
        MOST_RESOURCES, start, count, out, 1) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void PSGetSamplers(this, UINT start, UINT count, ID3D10SamplerState **samplers)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function PSGetSamplers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, PS + SAMPLERS,
        SAMPLER_SLOTS, start, count, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSGetShader(this, ID3D10GeometryShader **shader)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out
 * @returns {u32}
 */
export function GSGetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, GS, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::GSGetShader(this, ID3D11GeometryShader **shader,
 * ID3D11ClassInstance **instances, UINT *count): no instance is ever bound.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out @param {ptr} instances
 * @param {ptr} countAt
 * @returns {u32}
 */
export function ContextGSGetShader({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out, instances, countAt)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, GS, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    if (countAt !== 0)
    {
        setU32(countAt, 0);
    }
    return 0;
}

/**
 * void GSGetConstantBuffers(this, UINT start, UINT count, ID3D10Buffer **buffers)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function GSGetConstantBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, GS + CONSTANTS,
        CONSTANT_SLOTS, start, count, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSGetShaderResources(this, UINT start, UINT count, ID3D10ShaderResourceView **views)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function GSGetShaderResources({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, GS + RESOURCES,
        MOST_RESOURCES, start, count, out, 1) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void GSGetSamplers(this, UINT start, UINT count, ID3D10SamplerState **samplers)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @returns {u32}
 */
export function GSGetSamplers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, GS + SAMPLERS,
        SAMPLER_SLOTS, start, count, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void IAGetInputLayout(this, ID3D10InputLayout **layout)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out
 * @returns {u32}
 */
export function IAGetInputLayout({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, LAYOUT, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void RSGetState(this, ID3D10RasterizerState **state)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out
 * @returns {u32}
 */
export function RSGetState({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, RASTERIZER, 1, 0,
        1, out, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void IAGetPrimitiveTopology(this, D3D10_PRIMITIVE_TOPOLOGY *topology)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out
 * @returns {u32}
 */
export function IAGetPrimitiveTopology({ u32, setU32, host, pointerBytes }, self,
    out)
{
    if (out === 0 || (told({ u32 }, u32(self + pointerBytes), TOPOLOGY) === 0 ? 1 : 0) !== 0)
    {
        return host();
    }
    setU32(out, u32(u32(self + pointerBytes) + ENTRIES + TOPOLOGY * 8));
    return 0;
}

/**
 * void IAGetVertexBuffers(this, UINT start, UINT count, ID3D10Buffer **buffers,
 *                         UINT *strides, UINT *offsets)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} start @param {u32} count @param {ptr} out
 * @param {ptr} strides @param {ptr} offsets
 * @returns {u32}
 */
export function IAGetVertexBuffers({ u32, setU32, compareExchange, host, pointerBytes }, self,
    start, count, out, strides, offsets)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, STREAMS, MOST, start,
        count, out, 0) !== 0)
    {
        return host();
    }
    const words = (u32(self + pointerBytes) + STREAM_WORDS + start * 8) >>> 0;
    for (let index = 0; index < (count | 0); index++)
    {
        if (strides !== 0)
        {
            setU32(strides + index * 4, u32(words + index * 8));
        }
        if (offsets !== 0)
        {
            setU32(offsets + index * 4, u32(words + index * 8 + 4));
        }
    }
    return 0;
}

/**
 * void IAGetIndexBuffer(this, ID3D10Buffer **buffer, DXGI_FORMAT *format, UINT *offset)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out @param {ptr} format @param {ptr} offset
 * @returns {u32}
 */
export function IAGetIndexBuffer({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out, format, offset)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, INDICES, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    const words = (u32(self + pointerBytes) + INDEX_WORDS) >>> 0;
    handWords({ u32, setU32 }, words, format, 1);
    handWords({ u32, setU32 }, (words + 4) >>> 0, offset, 1);
    return 0;
}

/**
 * void OMGetRenderTargets(this, UINT count, ID3D10RenderTargetView **views,
 *                         ID3D10DepthStencilView **depth)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} count @param {ptr} views @param {ptr} depth
 * @returns {u32}
 */
export function OMGetRenderTargets({ u32, setU32, compareExchange, host, pointerBytes }, self,
    count, views, depth)
{
    if (count > 8 || handOut({ u32, setU32, compareExchange, pointerBytes }, self, TARGETS,
        views === 0 ? 0 : count, views, DEPTH_VIEW, depth, 0) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void OMGetBlendState(this, ID3D10BlendState **state, FLOAT factor[4], UINT *mask)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out @param {ptr} factor @param {ptr} mask
 * @returns {u32}
 */
export function OMGetBlendState({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out, factor, mask)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, BLEND, 1, 0, 1,
        out, 0) !== 0)
    {
        return host();
    }
    const words = (u32(self + pointerBytes) + BLEND_WORDS) >>> 0;
    handWords({ u32, setU32 }, words, factor, 4);
    handWords({ u32, setU32 }, (words + 16) >>> 0, mask, 1);
    return 0;
}

/**
 * void OMGetDepthStencilState(this, ID3D10DepthStencilState **state, UINT *reference)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} out @param {ptr} reference
 * @returns {u32}
 */
export function OMGetDepthStencilState({ u32, setU32, compareExchange, host, pointerBytes }, self,
    out, reference)
{
    if (handRun({ u32, setU32, compareExchange, pointerBytes }, self, DEPTH_STATE, 1,
        0, 1, out, 0) !== 0)
    {
        return host();
    }
    handWords({ u32, setU32 }, (u32(self + pointerBytes) + STENCIL_WORD) >>> 0, reference, 1);
    return 0;
}

/**
 * void RSGetViewports(this, UINT *count, D3D10_VIEWPORT *viewports)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} countAt @param {ptr} out
 * @returns {u32}
 */
export function RSGetViewports({ u32, setU32, host, pointerBytes }, self,
    countAt, out)
{
    if (handCounted({ u32, setU32, pointerBytes }, self, VIEWPORTS, VIEWPORT_WORDS, 6,
        WHOLE_VIEWPORTS, countAt, out) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::RSGetViewports(this, UINT *count, D3D11_VIEWPORT *viewports)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} countAt @param {ptr} out
 * @returns {u32}
 */
export function ContextRSGetViewports({ u32, setU32, host, pointerBytes }, self,
    countAt, out)
{
    if (handCounted({ u32, setU32, pointerBytes }, self, VIEWPORTS, VIEWPORT_WORDS, 6,
        FLOAT_VIEWPORTS, countAt, out) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void RSGetScissorRects(this, UINT *count, D3D10_RECT *rects)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} countAt @param {ptr} out
 * @returns {u32}
 */
export function RSGetScissorRects({ u32, setU32, host, pointerBytes }, self,
    countAt, out)
{
    if (handCounted({ u32, setU32, pointerBytes }, self, SCISSORS, SCISSOR_WORDS, 4,
        0, countAt, out) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * A query's record: 0 once written, 1 for the host's. The query's word is its device's block, or
 * zero where the moment of the call is what it asks (a timestamp's).
 *
 * @guestCode stdcall
 * @param {Pick<Guest, 'u32' | 'setU32' | 'compareExchange' | 'pointerBytes'>} guest
 * @param {u32} block @param {u32} query @param {u32} slot
 * @returns {u32}
 */
export function asked({ u32, setU32, compareExchange, pointerBytes }, block, query, slot){
    if (query === 0 || block === 0 || u32(query + pointerBytes) !== block)
    {
        return 1;
    }
    const record = reserve({ u32, compareExchange }, block, ARGS + 4);
    if (record === 0)
    {
        return 1;
    }
    setU32(record + ARGS, query);
    return publish({ setU32, compareExchange }, block, record, slot, ARGS + 4);
}

/**
 * void ID3D10Asynchronous::Begin(this)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self
 * @returns {u32}
 */
export function QueryBegin({ u32, setU32, compareExchange, host, pointerBytes }, self){
    if (asked({ u32, setU32, compareExchange, pointerBytes }, u32(self + pointerBytes), self >>> 0,
        QUERY_BEGIN) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::Begin(this, ID3D11Asynchronous *query): a deferred context has no ring.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} query
 * @returns {u32}
 */
export function ContextBegin({ u32, setU32, compareExchange, host, pointerBytes }, self, query){
    if (asked({ u32, setU32, compareExchange, pointerBytes }, u32(self + pointerBytes), query,
        QUERY_BEGIN) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D10Asynchronous::End(this)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self
 * @returns {u32}
 */
export function QueryEnd({ u32, setU32, compareExchange, host, pointerBytes }, self){
    if (asked({ u32, setU32, compareExchange, pointerBytes }, u32(self + pointerBytes), self >>> 0,
        QUERY_END) !== 0)
    {
        return host();
    }
    return 0;
}

/**
 * void ID3D11DeviceContext::End(this, ID3D11Asynchronous *query): a deferred context has no ring.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} query
 * @returns {u32}
 */
export function ContextEnd({ u32, setU32, compareExchange, host, pointerBytes }, self, query){
    if (asked({ u32, setU32, compareExchange, pointerBytes }, u32(self + pointerBytes), query,
        QUERY_END) !== 0)
    {
        return host();
    }
    return 0;
}
