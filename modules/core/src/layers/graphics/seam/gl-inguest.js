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
/** @typedef {import('../../win32/msvcrt/guest-code.js').ptr} ptr */

/** `GL_BLOCK.ARRAYS` and `CLIENT_ARRAYS`. */
const ARRAYS = 44;
const CLIENT_ARRAYS = 48;
/** `GL_BLOCK.ELEMENT_BUFFER`. */
const ELEMENT_BUFFER = 36;
/** `SHADOW.COMMANDS`, `COMMAND_BYTES` and `COMMAND_HEAD`. */
const COMMANDS = 4;
const COMMAND_BYTES = 8;
const COMMAND_HEAD = 12;
/** `GL_DOUBT.CALL`, `GL_BLOCK.PRIMITIVE` and `GL_NO_ERROR_KEPT`. */
const DOUBT = 16;
const PRIMITIVE = 64;
const NO_ERROR_KEPT = 92;
/** `GL_POINTERS.AT`, the bytes of an array's words, and where in them its buffer is. */
const POINTERS = 1256;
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
/** The same of glDrawElementsCopied, and where its indices begin. */
const COPIED_SLOT = 49;
const LIST = 24;
/** And of glTexSubImage2D, the words of `GL_BOUND` it reads, and the widest it takes. */
const IMAGE_SLOT = 58;
const IMAGE_HEADER = 44;
const UNPACK_ALIGNMENT = 156;
const UNPACK_ROW = 160;
const UNPACK_OTHER = 164;
const MOST_EDGE = 1024;
/** The most it takes of each: a record's limit is the ring's own (`GL_RECORD_BYTES`). */
const MOST_INDICES = 8192;
const MOST_BYTES = 73728;
/** An array's reach from its first vertex, far under where the sums would wrap. */
const MOST_SPAN = 0x1000000;
/** Arrays so near are one run. */
const NEAR = 64;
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
 * void glDrawElements(GLenum mode, GLsizei count, GLenum type, const void *indices): indices and
 * vertices both the program's, copied at the call, for it writes them again for the next draw:
 * its indices, then the runs of memory their vertices lie in (`glDrawElementsCopied`).
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} mode @param {u32} count @param {u32} type
 * @param {ptr} indices
 * @returns {void | number}
 */
export function glDrawElements({ u8, u16, u32, setU32, copyUp, compareExchange, teb, host,
    pointerBytes }, mode, count, type, indices)
{
    const context = u32(teb() + (pointerBytes === 8 ? TEB64_CONTEXT : TEB_CONTEXT));
    if (context === 0)
    {
        return host();
    }
    const client = (u32(context + ARRAYS) & u32(context + CLIENT_ARRAYS)) >>> 0;
    if (client === 0 || (u32(context + ARRAYS) & 1) === 0 || client >>> GENERICS !== 0
        || u32(context + ELEMENT_BUFFER) !== 0 || indices === 0 || count === 0
        || count > MOST_INDICES)
    {
        return host();
    }
    /** @type {u32} */
    let least = 0xffffffff;
    /** @type {u32} */
    let most = 0;
    /** @type {u32} */
    let listed = count;
    /** @type {u32} */
    let at = 0;
    if (type === 0x1403)
    {
        listed = count << 1 >>> 0;
        for (; at < listed; at = (at + 2) >>> 0)
        {
            const index = u16(indices + at) >>> 0;
            if (index < least)
            {
                least = index;
            }
            if (index > most)
            {
                most = index;
            }
        }
    }
    else if (type === 0x1405)
    {
        listed = count << 2 >>> 0;
        for (; at < listed; at = (at + 4) >>> 0)
        {
            const index = u32(indices + at);
            if (index < least)
            {
                least = index;
            }
            if (index > most)
            {
                most = index;
            }
        }
    }
    else if (type === 0x1401)
    {
        for (; at < listed; at = (at + 1) >>> 0)
        {
            const index = u8(indices + at) >>> 0;
            if (index < least)
            {
                least = index;
            }
            if (index > most)
            {
                most = index;
            }
        }
    }
    else
    {
        return host();
    }
    if (most > 0xffff)
    {
        return host();
    }
    const list = ((listed + 3) & -4) >>> 0;
    /** @type {u32} */
    let runs = 0;
    /** @type {u32} */
    let bytes = 0;
    /** @type {u32} */
    let touched = 0;
    /** @type {u32} */
    let entry = 0;
    /** @type {u32} */
    let into = 0;
    // Once to measure and to touch every page, before a record is begun; once to copy.
    for (let pass = 0; pass < 2; pass++)
    {
        if (pass === 1)
        {
            const length = (LIST + list + 4 + (runs << 3) + bytes) >>> 0;
            const head = u32(context + COMMAND_HEAD);
            if (touched === 0xffffffff || length > MOST_BYTES
                || (head + length) >>> 0 > u32(context + COMMAND_BYTES)
                || compareExchange(context + COMMAND_HEAD, head, (head + length) >>> 0) !== head)
            {
                return host();
            }
            const record = (u32(context + COMMANDS) + head) >>> 0;
            setU32(record, COPIED_SLOT);
            setU32(record + 8, mode);
            setU32(record + 12, count);
            setU32(record + 16, type);
            setU32(record + 20, list);
            copyUp(record + LIST, indices, listed);
            entry = (record + LIST + list) >>> 0;
            setU32(entry, runs);
            into = (entry + 4 + (runs << 3)) >>> 0;
            entry = (entry + 4) >>> 0;
        }
        /** @type {u32} */
        let from = 0;
        /** @type {u32} */
        let end = 0;
        /** @type {u32} */
        let safe = 0;
        for (let array = 0; array <= GENERICS; array++)
        {
            /** @type {u32} */
            let start = 0;
            /** @type {u32} */
            let stop = 0;
            /** @type {u32} */
            let read = 0;
            if (array < GENERICS && (client >>> array & 1) !== 0)
            {
                const words = (context + POINTERS + array * POINTER_BYTES) >>> 0;
                const kind = u32(words);
                if (kind === 0 || u32(words + POINTER_BUFFER) !== 0)
                {
                    return host();
                }
                let typed = (words + 8) >>> 0;
                /** @type {u32} */
                let size = 3;
                if (kind === KIND_NORMAL)
                {
                    typed = (words + 4) >>> 0;
                }
                else
                {
                    if (kind === KIND_GENERIC)
                    {
                        typed = (words + 12) >>> 0;
                    }
                    size = u32(typed - 4);
                }
                const of = u32(typed);
                if (size > 4)
                {
                    return host();
                }
                if (of === 0x1406 || of === 0x1404 || of === 0x1405)
                {
                    size = size << 2 >>> 0;
                }
                else if (of === 0x1402 || of === 0x1403)
                {
                    size = size << 1 >>> 0;
                }
                else if (of !== 0x1400 && of !== 0x1401)
                {
                    return host();
                }
                const last = (typed + (kind === KIND_GENERIC ? 8 : 4)) >>> 0;
                let stride = u32(last);
                const address = u32(last + 4);
                if (stride === 0)
                {
                    stride = size;
                }
                if (address === 0 || stride > MOST
                    || Math.imul(most + 1, stride) >>> 0 > MOST_SPAN)
                {
                    return host();
                }
                start = (address + Math.imul(least, stride)) >>> 0;
                read = (address + Math.imul(most, stride) + size) >>> 0;
                stop = (address + Math.imul(most + 1, stride)) >>> 0;
                if (stop < address || read < address)
                {
                    return host();
                }
                if (stop < read)
                {
                    stop = read;
                }
                // What is past the last vertex may lie in a page that is not there.
                if (((stop - 1) ^ (read - 1)) >>> 12 === 0)
                {
                    read = stop;
                }
            }
            if (stop !== 0 && end !== 0 && start <= (end + NEAR) >>> 0
                && from <= (stop + NEAR) >>> 0)
            {
                if (start < from)
                {
                    from = start;
                }
                if (stop > end)
                {
                    end = stop;
                }
                if (read > safe)
                {
                    safe = read;
                }
            }
            else if (stop !== 0 || array === GENERICS)
            {
                if (end !== 0)
                {
                    if (pass === 0)
                    {
                        // Before a page of it is touched: an index that restarts a primitive
                        // names a vertex far past them all.
                        if ((end - from) >>> 0 > MOST_BYTES)
                        {
                            return host();
                        }
                        for (let page = from; page < safe; page = (page + 4096) >>> 0)
                        {
                            touched = (touched + u8(page)) >>> 0;
                        }
                        touched = (touched + u8(safe - 1)) >>> 0;
                        runs = (runs + 1) >>> 0;
                        bytes = (bytes + ((end - from + 3) & -4)) >>> 0;
                    }
                    else
                    {
                        setU32(entry, from);
                        setU32(entry + 4, (end - from) >>> 0);
                        copyUp(into, from, (safe - from) >>> 0);
                        entry = (entry + 8) >>> 0;
                        into = (into + ((end - from + 3) & -4)) >>> 0;
                    }
                }
                from = start;
                end = stop;
                safe = read;
            }
        }
    }
    const length = (LIST + list + 4 + (runs << 3) + bytes) >>> 0;
    // The record's length last, as above: what was copied ends where it does.
    compareExchange(into - length + 4, 0, length);
}

/**
 * void glTexSubImage2D(GLenum target, GLint level, GLint x, GLint y, GLsizei width, GLsizei height,
 *     GLenum format, GLenum type, const void *pixels): a small image of the program's, copied
 * into the record as its rows lie there, where the host would play the ring first.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {u32} target @param {u32} level @param {u32} x @param {u32} y
 * @param {u32} width @param {u32} height @param {u32} format @param {u32} type @param {ptr} pixels
 * @returns {void | number}
 */
export function glTexSubImage2D({ u8, u32, setU32, copyUp, compareExchange, teb, host,
    pointerBytes }, target, level, x, y, width, height, format, type, pixels)
{
    const context = u32(teb() + (pointerBytes === 8 ? TEB64_CONTEXT : TEB_CONTEXT));
    if (context === 0)
    {
        return host();
    }
    if (target !== 0x0de1 || pixels === 0 || width === 0 || height === 0 || width > MOST_EDGE
        || height > MOST_EDGE || u32(context + UNPACK_OTHER) !== 0
        || u32(context + PRIMITIVE) !== 0)
    {
        return host();
    }
    /** @type {u32} */
    let wide = 0;
    if (type === 0x1401)
    {
        if (format === 0x1908 || format === 0x80e1)
        {
            wide = 4;
        }
        else if (format === 0x1907 || format === 0x80e0)
        {
            wide = 3;
        }
        else if (format === 0x190a)
        {
            wide = 2;
        }
        else if (format === 0x1906 || format === 0x1909)
        {
            wide = 1;
        }
    }
    else if (type === 0x8035 || type === 0x8367)
    {
        wide = 4;
    }
    else if (type === 0x8033 || type === 0x8034 || type === 0x8363 || type === 0x8365
        || type === 0x8366)
    {
        wide = 2;
    }
    const align = u32(context + UNPACK_ALIGNMENT);
    let row = u32(context + UNPACK_ROW);
    if (wide === 0 || (align !== 1 && align !== 2 && align !== 4 && align !== 8)
        || row > MOST_EDGE)
    {
        return host();
    }
    if (row === 0)
    {
        row = width;
    }
    const stride = ((Math.imul(row, wide) + align - 1) & -align) >>> 0;
    const bytes = (Math.imul(stride, height - 1) + Math.imul(width, wide)) >>> 0;
    const length = (IMAGE_HEADER + ((bytes + 3) & -4)) >>> 0;
    if (length > MOST_BYTES)
    {
        return host();
    }
    // Every page before a record is begun, which a fault would leave open.
    /** @type {u32} */
    let touched = u8(pixels + bytes - 1);
    /** @type {u32} */
    let at = 0;
    for (; at < bytes; at = (at + 4096) >>> 0)
    {
        touched = (touched + u8(pixels + at)) >>> 0;
    }
    const head = u32(context + COMMAND_HEAD);
    if (touched === 0xffffffff || (head + length) >>> 0 > u32(context + COMMAND_BYTES)
        || compareExchange(context + COMMAND_HEAD, head, (head + length) >>> 0) !== head)
    {
        return host();
    }
    const record = (u32(context + COMMANDS) + head) >>> 0;
    setU32(record, IMAGE_SLOT);
    setU32(record + 8, target);
    setU32(record + 12, level);
    setU32(record + 16, x);
    setU32(record + 20, y);
    setU32(record + 24, width);
    setU32(record + 28, height);
    setU32(record + 32, format);
    setU32(record + 36, type);
    setU32(record + 40, bytes);
    copyUp(record + IMAGE_HEADER, pixels, bytes);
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
