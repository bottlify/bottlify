/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * A poll of a completion port with nothing in it, answered in the guest. A port's handle word
 * (`sync-guest.js` `HANDLE_WORDS`) is the address of its row and `PORT_TAG`. The row's first word
 * is as a semaphore's: how many packets are queued, above a bit of the host's. The host alone
 * writes it (`iocp.js`), as it alone queues and takes.
 */

/** @typedef {import('../msvcrt/guest-code.js').Guest} Guest */
/** @typedef {import('../msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../msvcrt/guest-code.js').ptr} ptr */

/** The kernel's table of handle words and how many it has, as `sync-guest.js` has them. */
export const HANDLE_WORDS = new Uint32Array(1);
export const HANDLE_SLOTS = 0x4000;
/** Past the two bits of a kind: a row's address is a multiple of 8, a file's too. */
export const PORT_TAG = 4;
const TAG_BITS = 7;
/** The first count that is not zero, by the row's word. */
export const ONE_PACKET = 2;
const WAIT_TIMEOUT = 0x102;

/**
 * BOOL GetQueuedCompletionStatus(HANDLE, LPDWORD, PULONG_PTR, LPOVERLAPPED *, DWORD): with a
 * time to wait, a packet to take or no such port it is the host's.
 *
 * @guestCode stdcall
 * @faults host
 * @param {Guest} guest @param {u32} handle @param {ptr} bytes @param {ptr} key
 * @param {ptr} overlapped @param {u32} timeout
 * @returns {u32}
 */
export function GetQueuedCompletionStatus({ u32, setU32, teb, host, pointerBytes }, handle, bytes,
    key, overlapped, timeout)
{
    const index = handle >>> 2;
    if (timeout !== 0 || index >= HANDLE_SLOTS)
    {
        return host();
    }
    const word = u32(HANDLE_WORDS[0] + index * 4);
    if ((word & TAG_BITS) !== PORT_TAG || u32((word - PORT_TAG) >>> 0) >= ONE_PACKET)
    {
        return host();
    }
    if (bytes !== 0)
    {
        setU32(bytes, 0);
    }
    if (key !== 0)
    {
        setU32(key, 0);
        if (pointerBytes === 8)
        {
            setU32(key + 4, 0);
        }
    }
    if (overlapped !== 0)
    {
        setU32(overlapped, 0);
        if (pointerBytes === 8)
        {
            setU32(overlapped + 4, 0);
        }
    }
    setU32(teb() + (pointerBytes === 8 ? 0x68 : 0x34), WAIT_TIMEOUT);
    return 0;
}
