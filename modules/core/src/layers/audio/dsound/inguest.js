/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * IDirectSoundBuffer's calls a sound engine makes round and round, answered in
 * the guest from the row the host keeps for the buffer (`buffer-rows.js`),
 * whose address is the word after the interface's table. What the row does not
 * say goes to the host as the call was made, before anything is written, and so
 * does a pointer that is not into the calling thread's own stack, all of which
 * is committed: a bad one is the host's to answer.
 */

/**
 * @typedef {import('../../win32/msvcrt/guest-code.js').GuestMemory
 *     & Pick<import('../../win32/msvcrt/guest-code.js').Guest, 'pointerBytes'>} Guest
 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').u32} u32 */
/** @typedef {import('../../win32/msvcrt/guest-code.js').ptr} ptr */

/** Where each word lies in the row (`buffer-rows.js`'s ROW). */
const TURN = 0;
const ANSWERS = 4;
const ASKED = 8;
const AT = 12;
const PLAY = 16;
const WRITE = 20;
const FLOOR = 24;
const CARRIED = 28;
const CEILING = 32;
const RATE = 36;
const BYTES = 40;
const FRAME = 44;
const ADDRESS = 48;
const STATE = 56;
const OFFSET = 60;
const LENGTH = 64;
const GIVEN = 68;
const TAKEN = 72;
const RING = 76;
/** Ranges the ring has room for. */
const RANGES = 8;
/** What `ANSWERS` says the row answers. */
const CURSORS = 1;
const LOCKS = 2;
/** `STATE` with a range handed out, and as a thread is about to change it: its low bits. */
const HELD = 3;
const LOCKING = 1;
const UNLOCKING = 2;
/** DSBLOCK_ENTIREBUFFER. */
const ENTIRE = 2;
/** Counts past which a row is too old to answer from: 10 ms at 3000 a microsecond. */
const STALE = 30000000;

/**
 * HRESULT GetCurrentPosition(LPDWORD pdwCurrentPlayCursor, LPDWORD pdwCurrentWriteCursor)
 *
 * The play cursor is the device's last report; the write cursor goes on with the clock from it,
 * never past a burst of the device's. What is carried on is counted in frames, the rest in bytes.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} play @param {ptr} write
 * @returns {u32}
 */
export function GetCurrentPosition(
    { u32, setU32, ptr, teb, pointerBytes, compareExchange, tscLow, host }, self, play, write)
{
    /** @type {ptr} */
    const row = ptr(self + pointerBytes);
    if (row === 0 || (u32(row + ANSWERS) & CURSORS) === 0)
    {
        return host();
    }
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (play !== 0 && (play < limit || play >= top || play + 3 >= top))
    {
        return host();
    }
    if (write !== 0 && (write < limit || write >= top || write + 3 >= top))
    {
        return host();
    }
    const turn = u32(row + TURN);
    const elapsed = (tscLow() - u32(row + AT)) >>> 0;
    if ((turn & 1) !== 0 || elapsed > STALE
        || compareExchange(row + TURN, turn, turn) !== turn)
    {
        return host();
    }
    const at = u32(row + PLAY);
    const bytes = u32(row + BYTES);
    const ceiling = u32(row + CEILING);
    const floor = u32(row + FLOOR);
    let ahead = (u32(row + CARRIED)
        + (Math.imul(elapsed >>> 12, u32(row + RATE)) >>> 16)) >>> 0;
    if (ahead > ceiling)
    {
        ahead = ceiling;
    }
    if (ahead < floor)
    {
        ahead = floor;
    }
    let ready = (u32(row + WRITE) + Math.imul(ahead, u32(row + FRAME))) >>> 0;
    while (ready >= bytes)
    {
        ready = (ready - bytes) >>> 0;
    }
    if (compareExchange(row + TURN, turn, turn) !== turn)
    {
        return host();
    }
    setU32(row + ASKED, 1);
    if (play !== 0)
    {
        setU32(play, at);
    }
    if (write !== 0)
    {
        setU32(write, ready);
    }
    return 0;
}

// Lock(dwOffset, dwBytes, ppvAudioPtr1, pdwAudioBytes1, ppvAudioPtr2, pdwAudioBytes2, dwFlags).
// One range at a time: a second lock while one is out is the host's, which takes the first over.
// The state is claimed by a value of the call's own and made HELD by an exchange that fails where
// the host took it meanwhile, so the host waits for no thread, stopped or ended, in the middle.
/**
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} offset @param {u32} length
 * @param {ptr} first @param {ptr} firstBytes @param {ptr} second @param {ptr} secondBytes
 * @param {u32} flags
 * @returns {u32}
 */
export function Lock(
    { u32, setU32, ptr, setPtr, teb, pointerBytes, compareExchange, tscLow, host },
    self, offset, length, first, firstBytes, second, secondBytes, flags)
{
    /** @type {ptr} */
    const row = ptr(self + pointerBytes);
    if (row === 0 || first === 0 || firstBytes === 0 || (flags & ~ENTIRE) !== 0
        || (u32(row + ANSWERS) & LOCKS) === 0)
    {
        return host();
    }
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    const past = pointerBytes - 1;
    if (first < limit || first >= top || first + past >= top
        || firstBytes < limit || firstBytes >= top || firstBytes + 3 >= top)
    {
        return host();
    }
    if (second !== 0 && (second < limit || second >= top || second + past >= top))
    {
        return host();
    }
    if (secondBytes !== 0
        && (secondBytes < limit || secondBytes >= top || secondBytes + 3 >= top))
    {
        return host();
    }
    const bytes = u32(row + BYTES);
    let wanted = length;
    if (flags !== 0)
    {
        wanted = bytes;
    }
    if (wanted === 0 || wanted > bytes || offset >= bytes)
    {
        return host();
    }
    const claim = (tscLow() << 3 | LOCKING) >>> 0;
    if (compareExchange(row + STATE, 0, claim) !== 0)
    {
        return host();
    }
    setU32(row + OFFSET, offset);
    setU32(row + LENGTH, wanted);
    if (compareExchange(row + STATE, claim, HELD) !== claim)
    {
        return host();
    }
    let before = (bytes - offset) >>> 0;
    if (before > wanted)
    {
        before = wanted;
    }
    const after = (wanted - before) >>> 0;
    setPtr(first, ptr(row + ADDRESS) + offset);
    setU32(firstBytes, before);
    if (second !== 0)
    {
        setPtr(second, after !== 0 ? ptr(row + ADDRESS) : 0);
    }
    if (secondBytes !== 0)
    {
        setU32(secondBytes, after);
    }
    return 0;
}

// Unlock(pvAudioPtr1, dwAudioBytes1, pvAudioPtr2, dwAudioBytes2). The range goes into the ring,
// its count moved by an exchange, so that whoever sees the count sees the range and the samples
// written before it. An exchange of the state that fails says the host took the lock over, and
// the host's Unlock gives it back.
/**
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} first @param {u32} _firstBytes
 * @param {ptr} second @param {u32} _secondBytes
 * @returns {u32}
 */
export function Unlock({ u32, setU32, ptr, pointerBytes, compareExchange, tscLow, host },
    // The sizes are not looked at: a range is named by its pointer.
    // eslint-disable-next-line no-unused-vars
    self, first, _firstBytes, second, _secondBytes)
{
    /** @type {ptr} */
    const row = ptr(self + pointerBytes);
    if (row === 0 || (u32(row + ANSWERS) & LOCKS) === 0)
    {
        return host();
    }
    const claim = (tscLow() << 3 | UNLOCKING) >>> 0;
    if (compareExchange(row + STATE, HELD, claim) !== HELD)
    {
        return host();
    }
    /** @type {ptr} */
    const address = ptr(row + ADDRESS);
    /** @type {ptr} */
    const start = address + u32(row + OFFSET);
    const end = (u32(row + OFFSET) + u32(row + LENGTH)) >>> 0;
    const given = u32(row + GIVEN);
    let known = 0;
    if (first === start && ((given - u32(row + TAKEN)) >>> 0) < RANGES)
    {
        if (end > u32(row + BYTES))
        {
            if (second === address)
            {
                known = 1;
            }
        }
        else if (second === 0)
        {
            known = 1;
        }
    }
    // Left as it was, whoever has the state by now: the host's to answer.
    if (known === 0 && compareExchange(row + STATE, claim, HELD) !== HELD)
    {
        return host();
    }
    /** @type {ptr} */
    const slot = row + RING + ((given & (RANGES - 1)) << 3);
    setU32(slot, u32(row + OFFSET));
    setU32(slot + 4, u32(row + LENGTH));
    if (compareExchange(row + GIVEN, given, given + 1) !== given
        || compareExchange(row + STATE, claim, 0) !== claim)
    {
        return host();
    }
    return 0;
}
