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
const PLACES = 60;
const STATUS = 156;
const POLLED = 160;
/** The places a lock's range is kept in, 12 bytes each: who has it, the offset, the length. */
const PLACE_COUNT = 8;
const PLACE_SIZE = 12;
const PLACE_OFFSET = 4;
const PLACE_LENGTH = 8;
/** What `ANSWERS` says the row answers. */
const CURSORS = 1;
const LOCKS = 2;
const STEADY = 4;
const LIVE = 8;
/** The low bits of `STATE`: no lock out, one the guest gave, the locks the host's. */
const KIND = 7;
const FREE = 0;
const HELD = 1;
/** Above them the lock's place, and a count of the locks given, so that no state comes twice. */
const PLACE_SHIFT = 3;
const NEXT_LOCK = 64;
/** A place taken by a thread, before its lock is published and after its unlock is: no state of a
 * lock given, whose low bits are `HELD`, over the end of its count too. */
const TAKEN = 2;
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
    // An exchange, so that a thread stopped here puts no old count back.
    const asked = u32(row + ASKED);
    if (compareExchange(row + ASKED, asked, (asked + 1) >>> 0) !== asked)
    {
        return host();
    }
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

/**
 * HRESULT GetStatus(LPDWORD pdwStatus)
 *
 * A sound stopped or going round is so until a call changes it, which the host answers; one that
 * plays once is ended by the device, and is told of from a row as fresh as the cursors' alone.
 *
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} status
 * @returns {u32}
 */
export function GetStatus(
    { u32, setU32, ptr, teb, pointerBytes, compareExchange, tscLow, host }, self, status)
{
    /** @type {ptr} */
    const row = ptr(self + pointerBytes);
    if (row === 0 || status === 0)
    {
        return host();
    }
    const block = teb();
    const top = ptr(block + pointerBytes);
    const limit = ptr(block + pointerBytes * 2);
    if (status < limit || status >= top || status + 3 >= top)
    {
        return host();
    }
    const turn = u32(row + TURN);
    const answers = u32(row + ANSWERS);
    const said = u32(row + STATUS);
    if ((turn & 1) !== 0 || (answers & (STEADY | LIVE)) === 0)
    {
        return host();
    }
    if ((answers & STEADY) === 0 && ((tscLow() - u32(row + AT)) >>> 0) > STALE)
    {
        return host();
    }
    if (compareExchange(row + TURN, turn, turn) !== turn)
    {
        return host();
    }
    const polled = u32(row + POLLED);
    if (compareExchange(row + POLLED, polled, (polled + 1) >>> 0) !== polled)
    {
        return host();
    }
    setU32(status, said);
    return 0;
}

// Lock(dwOffset, dwBytes, ppvAudioPtr1, pdwAudioBytes1, ppvAudioPtr2, pdwAudioBytes2, dwFlags).
// One range at a time: a second lock while one is out is the host's, which takes the first over.
// A thread writes its range into a place it has to itself and publishes it by one exchange of the
// state, so wherever it is stopped or ended it spoils nobody's lock: an ended one costs its place.
/**
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {u32} offset @param {u32} length
 * @param {ptr} first @param {ptr} firstBytes @param {ptr} second @param {ptr} secondBytes
 * @param {u32} flags
 * @returns {u32}
 */
export function Lock(
    { u32, setU32, ptr, setPtr, teb, pointerBytes, compareExchange, host },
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
    const state = u32(row + STATE);
    if ((state & KIND) !== FREE)
    {
        return host();
    }
    let place = 0;
    while (place < PLACE_COUNT
        && compareExchange(row + PLACES + Math.imul(place, PLACE_SIZE), 0, TAKEN) !== 0)
    {
        place = (place + 1) | 0;
    }
    if (place === PLACE_COUNT)
    {
        return host();
    }
    const kept = row + PLACES + Math.imul(place, PLACE_SIZE);
    setU32(kept + PLACE_OFFSET, offset);
    setU32(kept + PLACE_LENGTH, wanted);
    const held = (((state & -NEXT_LOCK) + NEXT_LOCK) | place << PLACE_SHIFT | HELD) >>> 0;
    if (compareExchange(row + STATE, state, held) !== state)
    {
        // By an exchange, so that the next to take the place sees no store of these after its own.
        compareExchange(kept, TAKEN, 0);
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

// Unlock(pvAudioPtr1, dwAudioBytes1, pvAudioPtr2, dwAudioBytes2). What it reads of the lock holds
// if the exchange of the state succeeds, for no state comes twice; the place is this thread's
// then, and it leaves it to the host with the state the lock had, which is never 0 or TAKEN.
/**
 * @guestCode stdcall
 * @param {Guest} guest @param {ptr} self @param {ptr} first @param {u32} _firstBytes
 * @param {ptr} second @param {u32} _secondBytes
 * @returns {u32}
 */
export function Unlock({ u32, ptr, pointerBytes, compareExchange, host },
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
    const state = u32(row + STATE);
    if ((state & KIND) !== HELD)
    {
        return host();
    }
    const kept = row + PLACES
        + Math.imul((state >>> PLACE_SHIFT) & (PLACE_COUNT - 1), PLACE_SIZE);
    /** @type {ptr} */
    const address = ptr(row + ADDRESS);
    const offset = u32(kept + PLACE_OFFSET);
    /** @type {ptr} */
    const start = address + offset;
    if (first !== start)
    {
        return host();
    }
    const end = (offset + u32(kept + PLACE_LENGTH)) >>> 0;
    if (end > u32(row + BYTES))
    {
        if (second !== address)
        {
            return host();
        }
    }
    else if (second !== 0)
    {
        return host();
    }
    if (compareExchange(row + STATE, state, (state & -NEXT_LOCK) >>> 0) !== state)
    {
        return host();
    }
    // An exchange for its order alone, the samples before it: the place is nobody else's.
    if (compareExchange(kept, TAKEN, state) !== TAKEN)
    {
        return host();
    }
    return 0;
}
