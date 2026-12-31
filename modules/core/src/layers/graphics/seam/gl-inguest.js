/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * What glDrawArrays' routine (`routines/command.js`) leaves where an array is the program's
 * memory (`@guestCode`, compiled into `gl-inguest.x86.js`): the same record with the vertices
 * themselves, which are the program's to write again once the call returns. They are copied as
 * one run that holds every array's, a page at most: it touches two pages, each with a vertex of
 * the draw's in it. Anything else is the host's. The test holds the offsets to `block.js`.
 */

/**
 * @typedef {import('../../win32/msvcrt/guest-code.js').GuestMemory
 *     & Pick<import('../../win32/msvcrt/guest-code.js').Guest, 'pointerBytes' | 'teb'>} Guest
 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').u32} u32 */

/** `GL_BLOCK.ARRAYS` and `CLIENT_ARRAYS`. */
const ARRAYS = 44;
const CLIENT_ARRAYS = 48;
/** `SHADOW.COMMANDS`, `COMMAND_BYTES` and `COMMAND_HEAD`. */
const COMMANDS = 4;
const COMMAND_BYTES = 8;
const COMMAND_HEAD = 12;
/** `GL_DOUBT.CALL`, `GL_BLOCK.PRIMITIVE` and `GL_NO_ERROR_KEPT`. */
const DOUBT = 16;
const PRIMITIVE = 64;
const NO_ERROR_KEPT = 92;
/** `GL_POINTERS.AT`, the bytes of an array's words, and where in them its buffer is. */
const POINTERS = 1240;
const POINTER_BYTES = 32;
const POINTER_BUFFER = 28;
/** `GL_POINTERS.KIND`. */
const KIND_NORMAL = 2;
const KIND_GENERIC = 5;
/** The arrays a generic attribute may name: one past them is the host's. */
const GENERICS = 16;
/** The call's place in the command table (`GL_COMMANDS.commandSlot`). */
const SLOT = 47;
/** A record's head and its five arguments (`COMMAND`). */
const HEADER = 28;
/** The most a run of vertices takes: two pages, each with a vertex in it. */
const MOST = 4096;
/** `TEB_GL_CONTEXT` and `TEB64_GL_CONTEXT`. */
const TEB_CONTEXT = 3056;
const TEB64_CONTEXT = 4680;

/**
 * void glDrawArrays(GLenum mode, GLint first, GLsizei count)
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} mode @param {u32} first @param {u32} count
 * @returns {void | number}
 */
export function glDrawArrays({ u8, u32, setU32, copyUp, compareExchange, teb, host,
    pointerBytes }, mode, first, count)
{
    const context = u32(teb() + (pointerBytes === 8 ? TEB64_CONTEXT : TEB_CONTEXT));
    if (context === 0)
    {
        return host();
    }
    const arrays = u32(context + ARRAYS);
    const client = (arrays & u32(context + CLIENT_ARRAYS)) >>> 0;
    if (client === 0)
    {
        return host();
    }
    // With an array of a buffer object among them every one is read from its first vertex.
    if ((arrays & 1) === 0 || client >>> GENERICS !== 0 || (first !== 0 && client !== arrays)
        || first > 0xffff || count === 0 || count > MOST)
    {
        return host();
    }
    /** @type {u32} */
    let from = 0xffffffff;
    /** @type {u32} */
    let end = 0;
    for (let array = 0; array < GENERICS; array++)
    {
        if ((client >>> array & 1) !== 0)
        {
            const words = (context + POINTERS + array * POINTER_BYTES) >>> 0;
            const kind = u32(words);
            if (kind === 0 || u32(words + POINTER_BUFFER) !== 0)
            {
                return host();
            }
            // Where its type is among the call's arguments; the stride and the address are
            // its last two.
            let type = (words + 8) >>> 0;
            /** @type {u32} */
            let size = 3;
            if (kind === KIND_NORMAL)
            {
                type = (words + 4) >>> 0;
            }
            else
            {
                if (kind === KIND_GENERIC)
                {
                    type = (words + 12) >>> 0;
                }
                size = u32(type - 4);
            }
            const last = (type + (kind === KIND_GENERIC ? 8 : 4)) >>> 0;
            let stride = u32(last);
            const address = u32(last + 4);
            if (stride === 0)
            {
                // Together: as wide as what it holds.
                const of = u32(type);
                if (size > 4)
                {
                    return host();
                }
                if (of === 0x1406 || of === 0x1404 || of === 0x1405)
                {
                    stride = size << 2 >>> 0;
                }
                else if (of === 0x1400 || of === 0x1401)
                {
                    stride = size;
                }
                else if (of === 0x1402 || of === 0x1403)
                {
                    stride = size << 1 >>> 0;
                }
                else
                {
                    return host();
                }
            }
            if (address === 0 || stride > MOST || Math.imul(count, stride) >>> 0 > MOST)
            {
                return host();
            }
            const start = (address + Math.imul(first, stride)) >>> 0;
            const stop = (start + Math.imul(count, stride)) >>> 0;
            // The last stride may end past the last vertex: in its page, or not here.
            if (start < address || stop < start
                || ((stop - stride) ^ (stop - 1)) >>> 12 !== 0)
            {
                return host();
            }
            if (start < from)
            {
                from = start;
            }
            if (stop > end)
            {
                end = stop;
            }
        }
    }
    const bytes = (end - from) >>> 0;
    // A byte of each page before a record is begun: one half made hides all after it.
    if (bytes > MOST || (u8(from) + u8(end - 1)) >>> 0 > 0x1ff)
    {
        return host();
    }
    const length = ((HEADER + bytes + 3) & -4) >>> 0;
    const head = u32(context + COMMAND_HEAD);
    if ((head + length) >>> 0 > u32(context + COMMAND_BYTES)
        || compareExchange(context + COMMAND_HEAD, head, (head + length) >>> 0) !== head)
    {
        return host();
    }
    const record = (u32(context + COMMANDS) + head) >>> 0;
    setU32(record, SLOT);
    setU32(record + 8, mode);
    setU32(record + 12, first);
    setU32(record + 16, count);
    setU32(record + 20, from);
    setU32(record + 24, bytes);
    copyUp(record + HEADER, from, bytes);
    // The length last, by a locked instruction: a host that finds it finds the record whole.
    compareExchange(record + 4, 0, length);
}

/**
 * GLenum glGetError(): none where the host said none is kept and no call since may be one. Doom 3
 * asks thirty times a second, and was answered by the host after all that waited in the ring.
 *
 * @guestCode stdcall
 * @param {Guest} guest
 * @returns {u32}
 */
export function glGetError({ u32, teb, host, pointerBytes }){
    const context = u32(teb() + (pointerBytes === 8 ? TEB64_CONTEXT : TEB_CONTEXT));
    if (context === 0)
    {
        return host();
    }
    if (u32(context + NO_ERROR_KEPT) !== 1 || u32(context + DOUBT) !== 0
        || u32(context + PRIMITIVE) !== 0)
    {
        return host();
    }
    return 0;
}
