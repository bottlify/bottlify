/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

/**
 * The threads' message queues.
 *
 * It is its own thing rather than a field of the window table because it is the
 * seam the outside world posts through: a keystroke and a mouse move come from
 * the input layer, not from a window operation, and both arrive here as
 * ordinary posts.
 *
 * Every thread has a queue of its own, as on Windows: a message posted to a
 * window waits for the thread that created the window, one posted to a thread
 * for that thread, and a retrieval sees its own thread's alone. They are kept
 * as one list, each entry naming its thread, because the order messages were
 * posted in is what a retrieval walks, and the input layer's posts name no
 * window until they are routed.
 *
 * WM_QUIT is deliberately not a queued message. PostQuitMessage sets a flag,
 * and the flag only becomes a message once the queue has nothing else to give,
 * which is what lets a program finish the work it already had before it exits.
 */
import { wholeAddress } from '../common/pointers.js';
import { createDeadlines } from '../../../system/deadlines.js';
import { dueAfter } from '../../../system/guest-time.js';

/** The message that ends a message loop. */
export const WM_PAINT = 0x000f;
export const WM_QUIT = 0x0012;

/**
 * Pointer motion, which is not queued the way everything else is.
 *
 * Windows keeps the cursor's position in the queue's own state and builds one
 * WM_MOUSEMOVE from it when the program asks, so however fast the hardware
 * reports, at most one move is ever waiting. Queuing each one instead makes a
 * backlog no program can drain: a browser reports motion at the display's rate,
 * and a guest that pumps its loop slower than that falls further behind with
 * every frame, working through positions the pointer left long ago. From the
 * outside the game stops responding to the mouse entirely.
 */
const WM_MOUSEMOVE = 0x0200;

/** A filter that accepts messages for any window, and thread messages besides. */
export const ANY_WINDOW = null;

/**
 * The identifier of a thread the bridge named, or null for one that carries
 * none: a build with no scheduler, whose one caller is then every thread.
 *
 * @param {unknown} thread
 * @returns {number | null}
 */
export const threadIdOf = thread=>{
    const id = /** @type {{ id?: unknown } | null | undefined} */ (thread)?.id;
    return typeof id === 'number' ? id >>> 0 : null;
};

/**
 * A key as GetKeyState answers it, for all that handles a message: as of the last input message
 * its thread took, and as it is now until the thread took one. A person's key may be up again
 * long before a slow program comes to the click it was held for. What wants the keys as they
 * are at this moment asks GetAsyncKeyState's source (`host.asyncKeyState`).
 *
 * @param {{ queue?: any, keyState?: (vk: number) => number, callerThread?: () => unknown }} host
 * @param {number} vk @param {unknown} [thread]  the one handling it, named past an await
 * @returns {number} 0x8000 while down, 1 for its toggle
 */
export const keyStateOf = (host, vk, thread = host.callerThread?.())=>
    host.queue?.syncedKeyState?.(vk, thread === undefined ? undefined : threadIdOf(thread))
        ?? host.keyState?.(vk) ?? 0;

/**
 * @typedef {Object} PostedMessage
 * @property {number} hwnd        Zero for a message that belongs to the thread.
 * @property {number} message
 * @property {number} wParam
 * @property {number} lParam
 * @property {number} [time]      Tick count at the moment it was posted.
 * @property {number} [x]         Cursor position, for messages that carry one.
 * @property {number} [y]
 * @property {boolean} [unicode]  Posted by a wide caller, so a character is a UTF-16 unit.
 * @property {number} [side]     The input layer's left or right key of a shift, control
 *     or alt, which the wParam names as one.
 * @property {import('../common/pointers.js').WideParams} [wide]  The WPARAM and LPARAM a
 *     64-bit poster passed, where the dwords do not say them.
 * @property {number | null} [thread]  The thread whose queue it goes to, for a
 *     message with no window; null for whichever thread looks first. Left out,
 *     a window's message goes to the thread that created the window.
 */

/**
 * What a retrieval takes: `hwnd`, a window's or ANY_WINDOW; `first` to `last`, both 0 for all;
 * `thread`, whose queue, null for every thread's and absent for the one running; `program`, a
 * program's own call, given a quit whatever else it filters by, where a loop of ours is not.
 *
 * @typedef {{ hwnd: number | null, first: number, last: number, remove: boolean,
 *     thread?: number | null, program?: boolean }} MessageFilter
 */

/** WM_TIMER, which is synthesised rather than queued -- see `timers` below. */
export const WM_TIMER = 0x0113;

/**
 * The classes GetQueueStatus answers about.
 *
 * QS_ALLPOSTMESSAGE is the same news as QS_POSTMESSAGE with the message range
 * of a waiting PeekMessage ignored, so anything that sets one sets both.
 */
export const QS_KEY = 0x0001;
export const QS_MOUSEMOVE = 0x0002;
export const QS_MOUSEBUTTON = 0x0004;
export const QS_POSTMESSAGE = 0x0008;
export const QS_TIMER = 0x0010;
export const QS_PAINT = 0x0020;
const QS_SENDMESSAGE = 0x0040;
const QS_HOTKEY = 0x0080;
const QS_ALLPOSTMESSAGE = 0x0100;
const QS_RAWINPUT = 0x0400;

/** Raw input's one message, a class of its own. */
const WM_INPUT = 0x00ff;

/** The ends of the two input ranges, and the one message of its own class. */
const WM_KEYFIRST = 0x0100;
const WM_KEYLAST = 0x0108;
const WM_MOUSELAST = 0x020d;
const WM_HOTKEY = 0x0312;

/** The two presses a hot key can be registered on; a release never fires one. */
const WM_KEYDOWN = 0x0100;
const WM_SYSKEYDOWN = 0x0104;

/** RegisterHotKey's modifier bits. */
const MOD_ALT = 0x0001;
const MOD_CONTROL = 0x0002;
const MOD_SHIFT = 0x0004;
const MOD_WIN = 0x0008;
/** Not a modifier held with the key but a rule about repeats, hence masked
 *  out of the combination when two registrations are compared. */
const MOD_NOREPEAT = 0x4000;
/** The bits that *are* the combination: the keys held while it fires. */
const MOD_HELD = MOD_ALT | MOD_CONTROL | MOD_SHIFT | MOD_WIN;

/** The virtual keys the held-modifier state is read from. */
const VK_SHIFT = 0x10;
/** The key of a character no key made (SendInput's KEYEVENTF_UNICODE). */
const VK_PACKET = 0xe7;
const VK_CONTROL = 0x11;
const VK_MENU = 0x12;
const VK_LWIN = 0x5b;
const VK_RWIN = 0x5c;

/** The key-up/previous-state bit of a key message's lParam. */
const PREVIOUS_KEY_STATE = 0x40000000;

/**
 * Which class a message belongs to, by its number.
 *
 * Windows decides this by where a message came from rather than what it is: a
 * click the hardware reported sets QS_MOUSEBUTTON, the same click a program
 * posted to itself sets QS_POSTMESSAGE. One queue here holds both and cannot
 * always tell them apart, so the number decides -- and that is the direction
 * to be wrong in. A loop watching QS_INPUT for the keypress that skips a
 * cinematic is the reason this call exists, and reporting real input as a mere
 * post would leave it watching for something that never comes; reporting a
 * program's own posted click as input at worst makes it look once too often.
 *
 * @param {number} message
 */
const classOf = message=>{
    if (message === WM_PAINT)
    {
        return QS_PAINT;
    }
    if (message === WM_TIMER)
    {
        return QS_TIMER;
    }
    if (message === WM_HOTKEY)
    {
        return QS_HOTKEY;
    }
    if (message === WM_INPUT)
    {
        return QS_RAWINPUT;
    }
    if (message >= WM_KEYFIRST && message <= WM_KEYLAST)
    {
        return QS_KEY;
    }
    if (message === WM_MOUSEMOVE)
    {
        return QS_MOUSEMOVE;
    }
    if (message > WM_MOUSEMOVE && message <= WM_MOUSELAST)
    {
        return QS_MOUSEBUTTON;
    }
    return QS_POSTMESSAGE | QS_ALLPOSTMESSAGE;
};

/** The virtual keys of the mouse buttons. */
const VK_LBUTTON = 0x01;
const VK_RBUTTON = 0x02;
const VK_MBUTTON = 0x04;
const VK_XBUTTON1 = 0x05;
const VK_XBUTTON2 = 0x06;

/** Each modifier's left and right keys, by the virtual key both share. */
const MODIFIER_SIDES = new Map([[0x10, [0xa0, 0xa1]], [0x11, [0xa2, 0xa3]], [0x12, [0xa4, 0xa5]]]);
/** The right shift's scan code: the one shift a key message tells apart by it. */
const RIGHT_SHIFT_SCAN = 0x36;
/** A key message's lParam bit for a key with the E0 prefix. */
const EXTENDED_KEY = 1 << 24;
/** VK_CAPITAL, VK_NUMLOCK and VK_SCROLL: the keys whose toggle the keyboard keeps. */
const LOCK_KEYS = new Set([0x14, 0x90, 0x91]);
/** VK_XBUTTON2, the last of the virtual keys that are buttons. */
const LAST_BUTTON = 0x06;

/** Beside a key's number: the message presses it. */
const PRESSES = 0x100;

/**
 * What an input message changes in the synchronous key state: the key it presses (with
 * `PRESSES`) or lets go, or 0 for a message that is no key or button. A button's client and
 * non-client messages alike; a double click is a press. A number, as GetKeyState asks it of
 * every message that waits.
 *
 * @param {number} message @param {number} wParam
 */
function inputChange(message, wParam){
    // WM_LBUTTONDOWN and WM_NCLBUTTONDOWN on, each button's down, up and
    // double click; WM_XBUTTON* name their button in the high word.
    switch (message){
        // WM_KEYDOWN, WM_SYSKEYDOWN, WM_KEYUP, WM_SYSKEYUP.
        case 0x100: case 0x104: return wParam & 0xff | PRESSES;
        case 0x101: case 0x105: return wParam & 0xff;
        case 0x201: case 0x203: case 0xa1: case 0xa3: return VK_LBUTTON | PRESSES;
        case 0x202: case 0xa2: return VK_LBUTTON;
        case 0x204: case 0x206: case 0xa4: case 0xa6: return VK_RBUTTON | PRESSES;
        case 0x205: case 0xa5: return VK_RBUTTON;
        case 0x207: case 0x209: case 0xa7: case 0xa9: return VK_MBUTTON | PRESSES;
        case 0x208: case 0xa8: return VK_MBUTTON;
        case 0x20b: case 0x20d: case 0xab: case 0xad:
            return ((wParam >>> 16 & 0xffff) === 2 ? VK_XBUTTON2 : VK_XBUTTON1) | PRESSES;
        case 0x20c: case 0xac: return (wParam >>> 16 & 0xffff) === 2 ? VK_XBUTTON2 : VK_XBUTTON1;
        default: return 0;
    }
}

/**
 * The left or right key a shift's, control's or alt's message is of, by the input layer's word
 * or the message's scan code and extended bit; null for any other key.
 *
 * @param {number} vk @param {{ lParam?: number, side?: number }} message
 */
function sideOf(vk, { lParam = 0, side }){
    const sides = MODIFIER_SIDES.get(vk);
    if (!sides)
    {
        return null;
    }
    const right = side !== undefined ? side === sides[1]
        : vk === VK_SHIFT ? (lParam >>> 16 & 0xff) === RIGHT_SHIFT_SCAN
            : (lParam & EXTENDED_KEY) !== 0;
    return right ? sides[1] : sides[0];
}

/** How late ticks were: how many, by how much on average and at worst. */
function lateness(){
    let ticks = 0;
    /** All of them together, and the worst. */
    const ms = new Float64Array(2);
    return { // cold: twice a process
        /** @param {number} late */
        add(late){
            ticks++;
            ms[0] += late;
            ms[1] = Math.max(ms[1], late);
        },
        // cold: a report
        told: ()=>({ ticks, averageMs: ticks === 0 ? 0 : Math.round(ms[0] / ticks),
            worstMs: Math.round(ms[1]) }),
    };
}

/**
 * @param {Object} [options]
 * @param {() => number} [options.timeNow]  `now` brought up to the host's clock: what a
 *        timer's due time is counted from.
 * @param {() => number} [options.now]
 *        The guest's clock, in milliseconds. A timer is due against the clock
 *        the program itself reads, never the host's.
 * @param {(key: number) => number} [options.keyState]
 *        Which keys are down, in GetKeyState's form. A hot key is registered
 *        with a combination and fires on the key alone, so the modifiers have
 *        to be read at the moment the press arrives -- from the input layer,
 *        which is above this one and is handed down as a thunk.
 * @param {(listener: (thread: any) => void) => void} [options.onThreadEnd]
 * @param {() => any} [options.currentThread]
 *        The thread asking. A timer set with no window belongs to the thread
 *        that set it: only that thread's pump is handed its ticks, and when the
 *        thread is gone the timer is too.
 */
export function createMessageQueue(options = {}){
    const { now = ()=>0, timeNow = now, currentThread = ()=>null } = options;
    const keyState = options.keyState ?? (()=>0);
    /** @type {(import('./structs.js').MessageFields & { unicode?: boolean })[]} */
    const pending = [];
    /**
     * The thread each queued message waits for, kept beside the message so a
     * retrieval hands back only what was posted.
     *
     * @type {WeakMap<object, number | null>}
     */
    const threadOf = new WeakMap();
    /**
     * PostQuitMessage's code, by the thread that posted it: WM_QUIT ends that
     * thread's loop and no other.
     *
     * @type {Map<number | null, number>}
     */
    const quits = new Map();
    let posted = 0;
    let retrieved = 0;
    /**
     * PeekMessage's looks that reached the host, by what the guest could not
     * answer: something `found`; nothing, to a look that `filtered`, as a
     * timer or a delayed post came due (`timed`), or the first since the queue
     * was stirred (`emptied`), after which the guest answers.
     */
    const looksHere = { found: 0, filtered: 0, timed: 0, emptied: 0 };
    /** @type {((thread: number | null, classes: number) => void)[]} */
    const newsListeners = [];
    /**
     * Each thread's synchronous key state, GetKeyState's and
     * GetKeyboardState's: the down bit (0x80) and the toggle bit (0x01) of
     * every virtual key as of the last input message the thread took, the
     * mouse buttons with the keys. Made from the keys as they are when the
     * thread takes its first input message; before that it answers as they
     * are. A slow loop that reads the left button while handling the
     * WM_LBUTTONDOWN it took sees it down, however long ago it was let go.
     *
     * `known` is the keyboard as far as the thread has it: down as of its messages, the
     * toggle as last read. A key that is otherwise by now moved elsewhere (`catchUp`).
     * `packet` is the lParam of the last VK_PACKET press it took.
     *
     * @type {Map<any, { table: Uint8Array, known: Uint8Array,
     *     packet: number | undefined }>}
     */
    const synced = new Map();
    /** A key as it is now, in the table's bits. @param {number} vk */
    const liveKey = vk=>{
        const state = keyState(vk);
        return ((state & 0x8000) !== 0 ? 0x80 : 0) | (state & 0x01);
    };
    /**
     * The keyboard as it stood before the input that waits for a thread, which has moved it
     * already: each message undone, the last first.
     *
     * @param {any} thread
     */
    const keysBefore = thread=>{
        const table = Uint8Array.from({ length: 256 }, (_, vk)=>(vk === 0 ? 0 : liveKey(vk)));
        for (let at = pending.length - 1; at >= 0 && options.keyState; at--)
        {
            const entry = pending[at];
            const change = input.has(entry) && belongs(entry, thread)
                ? inputChange(entry.message, entry.wParam) : 0;
            if (change === 0)
            {
                continue;
            }
            const vk = change & 0xff;
            const wasDown = (change & PRESSES) === 0 || (vk > LAST_BUTTON
                && (entry.lParam & PREVIOUS_KEY_STATE) !== 0);
            const side = sideOf(vk, entry);
            for (const key of side === null ? [vk] : [vk, side])
            {
                table[key] = (wasDown ? 0x80 : 0)
                    | (table[key] ^ (LOCK_KEYS.has(key) && !wasDown ? 1 : 0)) & 0x01;
            }
        }
        return table;
    };
    /** @param {any} thread */
    const syncedOf = thread=>{
        let state = synced.get(thread);
        if (!state)
        {
            state = { table: keysBefore(thread), known: keysBefore(thread),
                packet: undefined };
            synced.set(thread, state);
        }
        return state;
    };
    /** Whether input that moves a key waits for a thread. @param {any} thread @param {number} vk */
    const movesYet = (thread, vk)=>{
        // A program asks for keys hundreds of times a frame: nothing is made here.
        for (let at = 0; at < pending.length; at++)
        {
            const entry = pending[at];
            const key = input.has(entry) && belongs(entry, thread)
                ? inputChange(entry.message, entry.wParam) & 0xff : 0;
            if (key !== 0 && (key === vk || MODIFIER_SIDES.get(key)?.includes(vk)))
            {
                return true;
            }
        }
        return false;
    };
    /**
     * A key that moved with no message of it for this thread - it went to another's window, or
     * was dropped with its own - is as it is now; one whose message still waits is not, and
     * what SetKeyboardState made of a key stands until the key moves (Wine's input.c,
     * test_GetKeyState).
     *
     * @param {any} thread @param {number} vk
     */
    const catchUp = (thread, vk)=>{
        const state = synced.get(thread);
        if (!state || !options.keyState)
        {
            return;
        }
        const live = liveKey(vk);
        const knew = state.known[vk];
        if (live === knew || movesYet(thread, vk))
        {
            return;
        }
        const pressed = (live & ~knew & 0x80) !== 0;
        const toggle = ((live ^ knew) & 0x01) !== 0 ? live & 0x01
            : state.table[vk] & 0x01 ^ (pressed ? 1 : 0);
        state.table[vk] = live & 0x80 | toggle;
        state.known[vk] = live;
    };
    /**
     * An input message taken: its key's or button's transition, in the
     * taking thread's state. A press of a key that was up flips its toggle.
     *
     * @param {any} thread
     * @param {{ message: number, wParam: number, lParam?: number, side?: number }} entry
     */
    const takeInput = (thread, entry)=>{
        if ((entry.wParam & 0xffff) === VK_PACKET
            && (entry.message === WM_KEYDOWN || entry.message === WM_SYSKEYDOWN))
        {
            syncedOf(thread).packet = (entry.lParam ?? 0) >>> 0;
        }
        const change = inputChange(entry.message, entry.wParam);
        if (change === 0)
        {
            return;
        }
        const vk = change & 0xff;
        const down = (change & PRESSES) !== 0;
        const { table, known } = syncedOf(thread);
        /** @param {number} key @param {boolean} held */
        const set = (key, held)=>{
            if (held && (table[key] & 0x80) === 0)
            {
                table[key] ^= 0x01;
            }
            table[key] = (table[key] & 0x01) | (held ? 0x80 : 0);
            known[key] = (liveKey(key) & 0x01) | (held ? 0x80 : 0);
        };
        // A shift, control or alt is two keys under one name: the side
        // the message's scan code or extended bit names goes with it, and
        // the name is down while either side is.
        const sides = MODIFIER_SIDES.get(vk);
        if (sides)
        {
            set(/** @type {number} */ (sideOf(vk, entry)), down);
        }
        set(vk, sides ? ((table[sides[0]] | table[sides[1]]) & 0x80) !== 0 : down);
        for (let key = 1; key < 256; key++)
        {
            catchUp(thread, key);
        }
    };

    /**
     * What a thread's last look at its queue saw.
     *
     * `changed` is the classes that arrived since, the half of GetQueueStatus
     * that says what is *new*: cleared by every look -- GetQueueStatus's own,
     * and any retrieval -- because that is the window the documentation
     * defines it over. `synthetic` is the paint and the timer as the last
     * status call saw them: neither is a queued message, so neither has an
     * arrival to record, and a condition that was absent and is now present is
     * the news -- without it a window left dirty for a hundred frames would
     * report itself as news in every one of them. `at` is when, on the guest
     * clock: a timer that came due after it is news to a wait, one already due
     * then is not.
     *
     * @typedef {{ changed: number, synthetic: number, at: number, slept: boolean }} Look
     * @type {Map<number | null, Look>}
     */
    const looks = new Map();
    /** @param {number | null} thread @returns {Look} */
    const lookOf = thread=>{
        let look = looks.get(thread);
        if (!look)
        {
            look = { changed: 0, synthetic: 0, at: -Infinity, slept: false };
            looks.set(thread, look);
        }
        return look;
    };
    /**
     * Told that a queue found empty may be so no longer: the thread's, or every
     * one's for null. The guest answers a look at an empty queue by itself
     * until then (`user-words.js`).
     *
     * @type {((thread: number | null) => void) | null}
     */
    let stirred = null;
    /** @param {number | null} thread */
    const stir = thread=>stirred?.(thread);
    /**
     * News of a class for a thread. A message whichever thread looks first
     * may take is news to every thread.
     *
     * @param {number | null} thread @param {number} classes
     */
    const arrived = (thread, classes)=>{
        stir(thread);
        for (const listener of newsListeners)
        {
            listener(thread, classes);
        }
        if (thread === null)
        {
            lookOf(null).changed |= classes;
            for (const look of looks.values())
            {
                look.changed |= classes;
            }
            return;
        }
        lookOf(thread).changed |= classes;
    };

    /** The thread running, as a queue is keyed. */
    const running = ()=>threadIdOf(currentThread());
    /**
     * Whose queue a call means: the one it names, or the running thread's.
     *
     * @param {number | null | undefined} thread
     */
    const whose = thread=>(thread === undefined ? running() : thread);
    /**
     * Whether a message belongs to a thread's queue. One for no thread in
     * particular is anyone's, and a caller naming no thread sees them all.
     *
     * @param {object} entry @param {number | null} thread
     */
    const belongs = (entry, thread)=>{
        const waiter = threadOf.get(entry) ?? null;
        return waiter === null || thread === null || waiter === thread;
    };

    /**
     * The thread that created a window, when the window half has said how
     * to find it, or null for a window it does not know.
     *
     * @type {((hwnd: number) => number | null) | null}
     */
    let ownerOf = null;
    /**
     * Whether another thread has sent a thread something it has not taken,
     * when the window half has said: sent messages are the window half's,
     * and only their presence is a class of this queue's.
     *
     * @type {((thread: number) => boolean) | null}
     */
    let sentTo = null;
    /**
     * The message most recently taken off the queue, for GetMessageTime and
     * GetMessagePos: both answer about it, whichever window it was for.
     *
     * @type {import('./structs.js').MessageFields | null}
     */
    let last = null;

    /**
     * What a program actually pumps, by message.
     *
     * A count of messages says how busy a loop is; which messages says what it
     * is doing, and those are different questions. A loop that spends a third
     * of every frame waiting is waiting for one particular thing, and without
     * this the only way to find out is to read the guest's own code.
     *
     * @type {Map<number, number>}
     */
    const pumped = new Map();

    /**
     * Characters the host composed, waiting for the TranslateMessage that turns
     * one into a WM_CHAR.
     *
     * @type {{ character: number, lParam: number }[]}
     */
    const composed = [];
    const COMPOSED_LIMIT = 16;

    /**
     * Hot keys, keyed by the `hwnd:id` pair RegisterHotKey identifies a
     * registration by. They are matched on the way in rather than at
     * retrieval, because the point of a hot key is that the keystroke it
     * claims never reaches the window that would otherwise have received it.
     *
     * @type {Map<string, { hwnd: number, id: number, modifiers: number,
     *     vk: number }>}
     */
    const hotKeys = new Map();

    /**
     * Timers, which are not queued messages.
     *
     * Windows never puts WM_TIMER in the queue: it makes one up when a program
     * asks for a message, finds nothing else, and a timer is due. That is why a
     * slow handler does not build a backlog of ticks -- there is no backlog to
     * build, only a due time that has passed. Modelling it as a posted message
     * gets that wrong in the direction that hurts: a program whose frame takes
     * longer than its timer would find the queue full of stale ticks and never
     * reach anything else.
     *
     * Each is found by its name (`timerNamed`) and by its due time, kept in
     * `timerDeadlines` under its `slot`.
     *
     * @typedef {{ slot: number, hwnd: number, id: number, whole?: bigint,
     *     elapse: number, proc: number, thread: any }} Timer
     */
    const timerDeadlines = createDeadlines();
    /** @type {(Timer | undefined)[]} */
    const timerBySlot = [];

    /** Those set now. @returns {Timer[]} */
    const timersSet = ()=>/** @type {Timer[]} */ (timerBySlot.filter(Boolean));

    /** A timer gone. @param {Timer} timer */
    const dropTimer = timer=>{
        timerDeadlines.release(timer.slot);
        timerBySlot[timer.slot] = undefined;
    };

    /**
     * The timer of a window and an id, the id whole - two ids of a 64-bit
     * program that differ past the dword are two timers. Looked for among
     * them all: a program has a few.
     *
     * @param {number} hwnd @param {number | bigint} id
     */
    const timerNamed = (hwnd, id)=>{
        // The bridge hands a UINT_PTR as a number where that holds all of it.
        const whole = id >= 2 ** 32 ? BigInt(id) : undefined;
        const low = whole === undefined ? Number(id) : Number(whole & 0xffffffffn);
        for (let slot = 0; slot < timerBySlot.length; slot++)
        {
            const timer = timerBySlot[slot];
            if (timer !== undefined && timer.id === low && timer.hwnd === (hwnd >>> 0)
                && (timer.whole !== undefined && timer.whole >= 2n ** 32n ? timer.whole
                    : undefined) === whole)
            {
                return timer;
            }
        }
        return undefined;
    };

    /**
     * What a tick carries beside its dwords: an id or a TIMERPROC past 4 GiB.
     *
     * @param {{ whole?: bigint, proc: number }} timer
     * @returns {{ wide?: import('../common/pointers.js').WideParams }}
     */
    const timerWide = timer=>(timer.whole === undefined && timer.proc < 2 ** 32 ? {} : { wide: {
        ...timer.whole === undefined ? {} : { w: timer.whole },
        ...timer.proc < 2 ** 32 ? {} : { l: BigInt(timer.proc) },
    } });

    // No queue state may pass to another thread reusing the number.
    // Messages addressed to any pump still belong to the process.
    options.onThreadEnd?.(thread=>{
        const id = threadIdOf(thread);
        if (id === null)
        {
            return;
        }
        synced.delete(id);
        looks.delete(id);
        quits.delete(id);
        for (let at = pending.length - 1; at >= 0; at--)
        {
            if (threadOf.get(pending[at]) === id)
            {
                pending.splice(at, 1);
            }
        }
        for (const timer of timersSet())
        {
            if (threadIdOf(timer.thread) === id)
            {
                dropTimer(timer);
            }
        }
    });

    /**
     * Whether a thread's pump may be handed this timer's tick. A window's
     * timer goes to the thread that created the window; a thread's own goes
     * only to that thread. One whose thread has ended is dropped on sight:
     * nothing is left that could ever retrieve it, and Windows destroys it
     * with the thread.
     *
     * @param {Timer} timer
     * @param {number | null} asking  The thread looking, null for any.
     */
    const deliverable = (timer, asking)=>{
        if (timer.thread?.state === 'terminated')
        {
            dropTimer(timer);
            return false;
        }
        const owner = timer.hwnd !== 0 ? ownerOf?.(timer.hwnd) ?? null : threadIdOf(timer.thread);
        return asking === null || owner === null || owner === asking;
    };

    /** How well a timer's ticks are delivered against what it asked for. */
    let timerTicks = 0;
    const lateAsleep = lateness();
    const lateAway = lateness();

    /**
     * Where the windows that need painting are, when the window half has
     * said. WM_PAINT is made up at retrieval like WM_TIMER: Windows never
     * queues one, it hands one out when a program asks for a message, finds
     * nothing posted, and some window has an area still to paint. That is
     * why a hundred invalidations are one paint and why a program that only
     * ever peeks still repaints.
     *
     * @type {((filter: MessageFilter) => number) | null}
     */
    let dirtyWindow = null;
    /**
     * Told when a made-up WM_PAINT is taken off the queue: an internal paint
     * is handed out once.
     *
     * @type {((hwnd: number) => void) | null}
     */
    let paintTaken = null;

    /**
     * The entries the input layer posted -- the ones that name the pointer's
     * position -- as against a program's own posts of the same messages: the
     * system answers the mouse's own messages in ways it does not answer a
     * program's.
     *
     * @type {WeakSet<object>}
     */
    const input = new WeakSet();

    /**
     * Where a message posted from outside goes, when the window half has
     * said: the input layer names the pointer's position and no window, and
     * which window is under the pointer is the window half's to know.
     *
     * @type {((message: PostedMessage) => PostedMessage | null) | null}
     */
    let router = null;

    /**
     * Messages the window half asked to have posted once a moment has come,
     * by a key a second request replaces the first under. The message is made
     * at that moment, not when asked for: a hover reports where the pointer
     * is when it comes due, and a request whose reason has gone makes none.
     *
     * @type {Map<string, { key: string, slot: number, make: () => PostedMessage | null }>}
     */
    const later = new Map();
    const laterDeadlines = createDeadlines();
    /** @type {({ key: string, slot: number, make: () => PostedMessage | null } | undefined)[]} */
    const laterBySlot = [];

    /** @param {string} key */
    const cancelLater = key=>{
        const entry = later.get(key);
        if (!entry)
        {
            return false;
        }
        later.delete(key);
        laterDeadlines.release(entry.slot);
        laterBySlot[entry.slot] = undefined;
        return true;
    };

    /** A message asked for later whose moment has come, posted. @param {number} slot */
    const releaseOne = slot=>{
        const entry = /** @type {{ key: string, make: () => PostedMessage | null }} */ (
            laterBySlot[slot]);
        cancelLater(entry.key);
        const message = entry.make();
        if (message)
        {
            postLocal(message);
        }
    };

    let releasing = false;
    /**
     * Posts every message asked for later whose moment has come, soonest
     * first. A post that has someone look at the queue again, a news
     * listener or the message's own making, finds the release under way.
     */
    const releaseLater = ()=>{
        if (releasing)
        {
            return;
        }
        releasing = true;
        try
        {
            laterDeadlines.takeDue(now(), releaseOne);
        }
        finally
        {
            releasing = false;
        }
    };

    /**
     * When the soonest timer or message asked for later comes due, or null:
     * both are what a thread waiting on an empty queue can be woken by. A
     * timer whose thread has ended is dropped: a wait that woke for it would
     * wake for ever.
     */
    const soonestDue = ()=>{
        for (let slot = timerDeadlines.first(); slot >= 0; slot = timerDeadlines.first())
        {
            const timer = /** @type {Timer} */ (timerBySlot[slot]);
            if (timer.thread?.state !== 'terminated')
            {
                break;
            }
            dropTimer(timer);
        }
        const due = Math.min(timerDeadlines.soonest(), laterDeadlines.soonest());
        return due === Infinity ? null : due;
    };

    /**
     * The soonest of a kind past a moment, or `sooner` where that is before it.
     *
     * @param {ReturnType<typeof createDeadlines>} deadlines @param {number} slots
     * @param {number} after @param {number} sooner
     */
    const soonestAfter = (deadlines, slots, after, sooner)=>{
        for (let slot = 0; slot < slots; slot++)
        {
            const due = deadlines.due(slot);
            sooner = due > after && due < sooner ? due : sooner;
        }
        return sooner;
    };

    /**
     * What the visits of a look over the due timers read and answer, made
     * once: a look is asked hundreds of thousands of times a second.
     * `times` is [now, after]: a timer due after `after` only counts.
     */
    const scan = {
        /** @type {MessageFilter | null} */
        filter: null,
        /** @type {number | null} */
        asking: null,
        /** @type {any} */
        found: null,
        times: new Float64Array(2),
        /** Whether the thread that looks was just woken from its sleep for messages. */
        slept: false,
    };

    /**
     * Whether a timer due between the scan's times is deliverable to the
     * thread asking: it stops the look. Every timer looked at stays where it
     * was.
     *
     * @param {number} slot @param {number} due
     */
    const seeDue = (slot, due)=>{
        const timer = /** @type {Timer} */ (timerBySlot[slot]);
        const handed = deliverable(timer, scan.asking);
        keep(slot, timer, due);
        scan.found = handed && due > scan.times[1];
        return scan.found;
    };

    /**
     * A timer a look took out and did not hand over goes back as it was;
     * one `deliverable` dropped does not.
     *
     * @param {number} slot @param {Timer} timer @param {number} due
     */
    const keep = (slot, timer, due)=>{
        if (timerBySlot[slot] === timer)
        {
            timerDeadlines.move(slot, due);
        }
    };

    /**
     * Whether a timer due now, and after `after`, could be handed to `asking`.
     *
     * @param {number | null} asking @param {number} after
     */
    const timerDue = (asking, after)=>{
        const at = now();
        if (at < timerDeadlines.soonest())
        {
            return false;
        }
        scan.asking = asking;
        scan.times[1] = after;
        scan.found = false;
        timerDeadlines.takeDue(at, seeDue);
        const found = scan.found === true;
        scan.found = null;
        return found;
    };

    /** @param {MessageFilter} filter */
    const takePaint = filter=>{
        const hwnd = dirtyWindow ? dirtyWindow(filter) : 0;
        if (hwnd === 0)
        {
            return null;
        }
        const paint = { hwnd, message: WM_PAINT, wParam: 0, lParam: 0, time: now(), x: 0, y: 0 };
        return accepts(paint, filter) ? paint : null;
    };

    /**
     * The soonest due timer the scan's filter takes, as the message it
     * becomes (`takeTimer`): it stops the look.
     *
     * @param {number} slot @param {number} due
     */
    const takeDue = (slot, due)=>{
        const timer = /** @type {Timer} */ (timerBySlot[slot]);
        const filter = /** @type {MessageFilter} */ (scan.filter);
        if (!deliverable(timer, filter.thread ?? null))
        {
            keep(slot, timer, due);
            return false;
        }
        const at = scan.times[0];
        const message = {
            hwnd: timer.hwnd,
            message: WM_TIMER,
            wParam: timer.id,
            // A TIMERPROC travels in lParam, and DispatchMessage calls it
            // instead of the window procedure. That is the contract, not a
            // convenience: a timer with no window has nowhere else to go.
            lParam: timer.proc >>> 0,
            ...timerWide(timer),
            time: at >>> 0,
            x: 0,
            y: 0,
        };
        if (!accepts(message, filter))
        {
            timerDeadlines.move(slot, due);
            return false;
        }
        scan.found = message;
        // A look that does not remove leaves the tick exactly where it is.
        if (!filter.remove)
        {
            timerDeadlines.move(slot, due);
            return true;
        }
        // How late this tick was handed over. A program that paces itself
        // by a timer runs at the rate the timer is actually delivered at,
        // not the rate it asked for, and lateness here is a frame rate lost
        // somewhere nobody would think to look.
        const late = at - due;
        if (late >= 1)
        {
            // Asleep for messages as it came due, its thread was woken late; else it was at
            // something else and asked for none, as Windows would have it wait too.
            (scan.slept ? lateAsleep : lateAway).add(late);
        }
        timerTicks++;
        // Against the moment it came due rather than against now, so a
        // handler that runs long does not make the timer drift later and
        // later. Skipped forward when it has fallen a whole period behind,
        // because catching up on missed ticks is a backlog nobody wants.
        // At a whole millisecond, as it was set and as a wait ends: due between two, a
        // loop that sleeps half a period missed it and had it a sleep later.
        timerDeadlines.move(slot, dueAfter(Math.max(at, due), timer.elapse));
        return true;
    };

    /**
     * The timer that is due, as the message it becomes; of several, the one
     * due soonest, those due together in the order they were set.
     *
     * Its due time moves on only when the caller takes the message. A look that
     * does not remove leaves the tick where it is, because that is what Windows
     * does and because a pump written the ordinary way -- look first, retrieve
     * second -- otherwise loses every tick to its own look: the first call
     * consumes it, the second finds an empty queue, and the program settles
     * down to wait for a tick it has already been handed and thrown away.
     *
     * @param {MessageFilter} filter
     */
    const takeTimer = filter=>{
        const at = now();
        // A queue is looked at hundreds of thousands of times a second and a
        // timer comes due a few dozen: a look before the soonest due time
        // looks at no timer and makes no garbage.
        if (at < timerDeadlines.soonest())
        {
            return null;
        }
        scan.filter = filter;
        scan.times[0] = at;
        scan.found = null;
        timerDeadlines.takeDue(at, takeDue);
        const message = scan.found;
        scan.filter = null;
        scan.found = null;
        return message;
    };

    /**
     * @param {import('./structs.js').MessageFields} entry
     * @param {MessageFilter} filter
     */
    const accepts = (entry, filter)=>{
        if (filter.hwnd !== ANY_WINDOW && entry.hwnd !== filter.hwnd)
        {
            return false;
        }
        // A range of 0..0 is how a program says it wants everything; any other
        // pair is inclusive at both ends.
        if (filter.first === 0 && filter.last === 0)
        {
            return true;
        }
        return entry.message >= filter.first && entry.message <= filter.last;
    };

    /** Which modifiers are held right now, in RegisterHotKey's bits. */
    const heldModifiers = ()=>{
        /** @param {number} vk */
        const down = vk=>(keyState(vk) & 0x8000) !== 0;
        let bits = 0;
        if (down(VK_MENU))
        {
            bits |= MOD_ALT;
        }
        if (down(VK_CONTROL))
        {
            bits |= MOD_CONTROL;
        }
        if (down(VK_SHIFT))
        {
            bits |= MOD_SHIFT;
        }
        if (down(VK_LWIN) || down(VK_RWIN))
        {
            bits |= MOD_WIN;
        }
        return bits;
    };

    /**
     * The registration that claims this keystroke, or null.
     *
     * Only presses the input layer reports are claimable: a WM_KEYDOWN a
     * program posted to itself names no position -- the same test the router
     * uses to tell its own traffic from the hardware's -- and firing a hot
     * key for a key nobody pressed would have the window act on input that
     * never happened.
     *
     * @param {PostedMessage} message
     */
    const hotKeyFor = message=>{
        const kind = message.message >>> 0;
        if ((kind !== WM_KEYDOWN && kind !== WM_SYSKEYDOWN) || message.x === undefined)
        {
            return null;
        }
        const vk = message.wParam >>> 0;
        const held = heldModifiers();
        for (const entry of hotKeys.values())
        {
            if (entry.vk === vk && (entry.modifiers & MOD_HELD) === held)
            {
                return entry;
            }
        }
        return null;
    };

    /**
     * The quit a thread's loop would be handed, and whose it is: its own, or
     * one posted where no thread was known.
     *
     * @param {number | null} thread
     * @returns {[number | null, number] | null}
     */
    const quitFor = thread=>{
        if (quits.size === 0)
        {
            return null;
        }
        const own = quits.get(thread);
        if (own !== undefined)
        {
            return [thread, own];
        }
        const anyone = quits.get(null);
        if (anyone !== undefined)
        {
            return [null, anyone];
        }
        const first = thread === null ? quits.entries().next() : null;
        return first && !first.done ? first.value : null;
    };

    /**
     * The look `waiting` asks the window half for a paint with, made once:
     * it is asked at every look.
     *
     * @type {MessageFilter}
     */
    const paintProbe = { hwnd: ANY_WINDOW, first: 0, last: 0, remove: false, thread: null };

    /** Written out at a call, `-Infinity` is a sum: a number made at each. */
    const EVER = -Infinity;

    /**
     * Every class waiting to be retrieved now, the synthesised ones included.
     *
     * @param {number | null} [thread]  Whose queue; the running thread's if left out.
     */
    const waiting = thread=>{
        const asking = whose(thread);
        releaseLater();
        let inQueue = 0;
        // By index: an iterator is garbage wherever the engine has not optimised it away.
        for (let at = 0; at < pending.length; at++)
        {
            const entry = pending[at];
            if (belongs(entry, asking))
            {
                inQueue |= classOf(entry.message);
            }
        }
        if (quitFor(asking))
        {
            inQueue |= QS_POSTMESSAGE | QS_ALLPOSTMESSAGE;
        }
        if (asking !== null && sentTo?.(asking))
        {
            inQueue |= QS_SENDMESSAGE;
        }
        paintProbe.thread = asking;
        if (dirtyWindow && dirtyWindow(paintProbe) !== 0)
        {
            inQueue |= QS_PAINT;
        }
        if (timerDue(asking, EVER))
        {
            inQueue |= QS_TIMER;
        }
        return inQueue;
    };

    /** The move of the mouse that waits for a window, if any, on its thread's queue.
     * @param {number} hwnd @param {number | null} thread */
    const moveWaiting = (hwnd, thread)=>{
        for (let at = 0; at < pending.length; at++)
        {
            const entry = pending[at];
            if (entry.message === WM_MOUSEMOVE && entry.hwnd === hwnd
                && (threadOf.get(entry) ?? null) === thread)
            {
                return entry;
            }
        }
        return null;
    };

    /**
     * The one path in: the input layer posts through here like everything
     * else, because a keystroke and a program's own post are the same
     * operation on a queue once the hot keys have had their claim.
     *
     * @param {PostedMessage} incoming
     */
    const postLocal = incoming=>{
        const claimed = hotKeyFor(incoming);
        if (claimed)
        {
            // The key is consumed either way -- the combination belongs to
            // the system, not to the window that would have had it -- but a
            // registration that asked for no repeats keeps silent while the
            // keyboard repeats the press on its own.
            const repeated = (incoming.lParam & PREVIOUS_KEY_STATE) !== 0;
            if (!repeated || (claimed.modifiers & MOD_NOREPEAT) === 0)
            {
                postLocal({
                    hwnd: claimed.hwnd,
                    message: WM_HOTKEY,
                    wParam: claimed.id >>> 0,
                    // MAKELONG(fsModifiers, vk), without the repeat rule a
                    // handler was not asked to know about.
                    lParam: ((claimed.vk & 0xffff) << 16
                        | (claimed.modifiers & MOD_HELD)) >>> 0,
                    time: now() >>> 0,
                });
            }
            return;
        }
        const message = router ? router(incoming) : incoming;
        if (!message)
        {
            return;
        }
        // A window's message waits for the thread that made the window. One
        // with no window is the thread's it names, or the poster's own; the
        // input layer's, when nothing claimed it, is whoever looks first.
        const hwnd = message.hwnd >>> 0;
        const thread = message.thread !== undefined ? message.thread
            : hwnd !== 0 ? ownerOf?.(hwnd) ?? null
                : message.x !== undefined ? null : running();
        arrived(thread, classOf(message.message >>> 0));
        if ((message.message >>> 0) === WM_MOUSEMOVE)
        {
            // Replaced in place rather than dropped and re-appended: a move
            // that overtook the keystroke before it would report the button
            // as pressed somewhere the pointer had already left.
            const held = moveWaiting(hwnd, thread);
            if (held)
            {
                held.wParam = message.wParam >>> 0;
                held.lParam = message.lParam >>> 0;
                held.time = (message.time ?? 0) >>> 0;
                held.x = (message.x ?? 0) | 0;
                held.y = (message.y ?? 0) | 0;
                if (message.x !== undefined)
                {
                    input.add(held);
                }
                posted++;
                return;
            }
        }
        /** @type {any} */
        const entry = { hwnd, message: message.message >>> 0, wParam: message.wParam >>> 0,
            lParam: message.lParam >>> 0, time: (message.time ?? 0) >>> 0,
            x: (message.x ?? 0) | 0, y: (message.y ?? 0) | 0 };
        if (message.unicode)
        {
            // Posted by a wide caller: a character in it is a UTF-16 unit.
            entry.unicode = true;
        }
        if (message.side !== undefined)
        {
            // The input layer's left or right modifier key, for the key state.
            entry.side = message.side;
        }
        if (message.wide)
        {
            // What a 64-bit poster passed that the dwords do not say.
            entry.wide = message.wide;
        }
        if (message.x !== undefined)
        {
            input.add(entry);
        }
        threadOf.set(entry, thread);
        pending.push(entry);
        // Again, now that it is there: a listener may have looked in between.
        stir(thread);
        posted++;
    };

    return {
        /**
         * A character the host's keyboard layout made out of a key press.
         *
         * Windows composes a character inside TranslateMessage, from the layout
         * and the state of the modifiers -- so a program that never calls
         * TranslateMessage never sees a WM_CHAR at all, and one that does sees
         * exactly one. Only the host knows the layout, so the host composes;
         * only TranslateMessage may deliver, or the program is told twice.
         *
         * Kept against the key press it came from, because a modifier goes
         * down without producing anything and would otherwise take the next
         * character in the queue as its own.
         *
         * @param {number} character  A UTF-16 code unit.
         * @param {number} lParam     The key press it was composed from.
         */
        compose(character, lParam){
            composed.push({ character: character & 0xffff, lParam: lParam >>> 0 });
            // A press whose TranslateMessage never came is not worth keeping:
            // a program that translates nothing would otherwise accumulate one
            // of these per keystroke for the length of the run.
            if (composed.length > COMPOSED_LIMIT)
            {
                composed.shift();
            }
        },

        /**
         * The character composed for this key press, if the host made one. A VK_PACKET's is the
         * one of the last such press the thread took, whatever lParam it is translated with:
         * PuTTY translates a MSG of its own making.
         *
         * @param {number} lParam @param {number} [vk]
         * @returns {number | null}
         */
        takeComposed(lParam, vk = 0){
            const press = vk === VK_PACKET ? synced.get(running())?.packet ?? lParam : lParam;
            const at = composed.findIndex(entry=>entry.lParam === (press >>> 0));
            if (at === -1)
            {
                return null;
            }
            // Everything before it belonged to a press nobody translated.
            const [taken] = composed.splice(at, 1);
            composed.splice(0, at);
            return taken.character;
        },

        /** @param {PostedMessage} incoming */
        post: postLocal,

        /**
         * The low-level hooks' look at device input before the input layer
         * posts it, filled in by the window manager, which owns the hooks:
         * `hooked(kind)` says whether a WH_MOUSE_LL or WH_KEYBOARD_LL hook is
         * installed, and `show(kind, message)` answers what it said -- other
         * than zero takes the input away -- or a promise of that while a
         * hook of another thread answers. Null until then, and device input
         * is posted unseen.
         *
         * @type {{ hooked: (kind: 'mouse' | 'keyboard') => boolean,
         *     show: (kind: 'mouse' | 'keyboard', message: PostedMessage)
         *         => number | Promise<number> } | null}
         */
        lowLevel: null,

        /**
         * Whether a message taken from the queue came from the input layer
         * rather than from a program's post.
         *
         * @param {object} entry
         */
        fromInput: entry=>input.has(entry),

        /**
         * Settle up to the first match. Stop before calling the guest,
         * which can change the queue.
         * @template T
         * @param {number | null} thread @param {MessageFilter} filter
         * @param {(entry: import('./structs.js').MessageFields,
         *     filter: MessageFilter, state: T) => boolean} needsGuest
         * @param {T} state
         */
        toPlace(thread, filter, needsGuest, state){
            const asking = whose(thread);
            for (let at = 0; at < pending.length; at++)
            {
                const entry = pending[at];
                if (!belongs(entry, asking))
                {
                    continue;
                }
                if (needsGuest(entry, filter, state))
                {
                    return entry;
                }
                if (accepts(entry, filter))
                {
                    break;
                }
            }
            return null;
        },

        /**
         * Registers a hot key, or replaces the registration this `hwnd` and
         * `id` already had.
         *
         * The combination -- the virtual key and the modifiers held with it --
         * may belong to one registration only: a second claim on it, even by
         * the same window under another id, is what Windows refuses, and with
         * the error the caller reads back. MOD_NOREPEAT is not part of the
         * combination, which is why two registrations differing only in it
         * collide rather than coexist.
         *
         * @param {number} hwnd  Zero for a hot key belonging to the thread.
         * @param {number} id
         * @param {number} modifiers
         * @param {number} vk
         * @returns {boolean} false when another registration holds the combination
         */
        registerHotKey(hwnd, id, modifiers, vk){
            const key = `${hwnd >>> 0}:${id | 0}`;
            for (const [other, entry] of hotKeys)
            {
                if (other !== key && entry.vk === (vk >>> 0)
                    && (entry.modifiers & MOD_HELD) === (modifiers & MOD_HELD))
                {
                    return false;
                }
            }
            hotKeys.set(key, {
                hwnd: hwnd >>> 0, id: id | 0,
                modifiers: modifiers >>> 0, vk: vk >>> 0,
            });
            return true;
        },

        /**
         * @param {number} hwnd @param {number} id
         * @returns {boolean} false when nothing carried that pair
         */
        unregisterHotKey(hwnd, id){
            return hotKeys.delete(`${hwnd >>> 0}:${id | 0}`);
        },

        /**
         * Drops every hot key a destroyed window registered. Left behind, one
         * would keep swallowing the keystroke for a window nobody can deliver
         * to, taking the key away from whatever is focused now.
         *
         * @param {number} hwnd
         */
        unregisterHotKeysFor(hwnd){
            for (const [key, entry] of hotKeys)
            {
                if (entry.hwnd === (hwnd >>> 0))
                {
                    hotKeys.delete(key);
                }
            }
        },

        /**
         * When the soonest timer comes due, in guest time, or null for none.
         *
         * A thread waiting on an empty queue is waiting for exactly two things:
         * something posted from outside, and a timer of its own -- or a
         * message the window half asked for later, which comes due the same
         * way. The first nobody can predict; the second is written down right
         * here, and without it whoever drives the machine has to keep looking
         * to find out -- on a timeout a browser clamps, several thousand times
         * a run.
         *
         * One already due when every caller parked here last looked (`looked`) is
         * nobody's to wait for: its thread does not read its messages now, and it
         * lies overdue until that thread does. Told as the next, it ended each
         * wait of a loading program before it began.
         *
         * @param {Readonly<Float64Array>} [looked]  when they last looked, in guest time
         * @returns {number | null}
         */
        nextTimerDue(looked){
            const due = soonestDue();
            if (due === null || looked === undefined || due > looked[0])
            {
                return due;
            }
            const next = soonestAfter(timerDeadlines, timerBySlot.length, looked[0],
                soonestAfter(laterDeadlines, laterBySlot.length, looked[0], Infinity));
            return next === Infinity ? null : next;
        },

        /**
         * @param {number} code  The value the thread's loop ends with.
         * @param {number | null} [thread]  Whose loop; the running thread's if left out.
         */
        postQuit(code, thread){
            const poster = whose(thread);
            quits.set(poster, code | 0);
            arrived(poster, QS_POSTMESSAGE | QS_ALLPOSTMESSAGE);
        },

        /**
         * What is waiting, by class, as GetQueueStatus reports it: `inQueue` is
         * everything there is, `changed` only what has arrived since the last
         * look. Both halves are needed because a program tests them for
         * different things -- "is there anything to pump" against "has anything
         * happened since I last asked".
         *
         * Looking counts as a look: the news of the classes asked about is
         * cleared here, the way a retrieval clears all of it; news of a class
         * not asked about is still news to the next look.
         *
         * @param {number | null} [thread]  Whose queue; the running thread's if left out.
         * @param {number} [asked]  The classes asked about; every one if left out.
         * @returns {{ inQueue: number, changed: number }}
         */
        status(thread, asked = ~0){
            const asking = whose(thread);
            const inQueue = waiting(asking);
            const synthetic = inQueue & (QS_PAINT | QS_TIMER);
            const look = lookOf(asking);
            // Only what is still there: the low word is defined as what arrived
            // *and has not been taken yet*, so a keystroke posted and retrieved
            // between two looks is no longer news.
            const news = (look.changed | (synthetic & ~look.synthetic)) & inQueue;
            look.changed &= ~asked;
            look.at = now();
            look.synthetic = (look.synthetic & ~asked) | (synthetic & asked);
            return { inQueue, changed: news };
        },

        /**
         * The classes waiting now, as GetQueueStatus's high word reports
         * them, without the look that clears the news.
         */
        waiting,

        /**
         * The classes that arrived since the queue was last looked at: what
         * MsgWaitForMultipleObjects wakes for. Asking is not a look -- a
         * wait that ends on news leaves it for the pump that follows -- and a
         * message a look has already seen is no longer news, whether or not
         * it was taken.
         *
         * @param {number | null} [thread]  Whose queue; the running thread's if left out.
         */
        news(thread){
            const asking = whose(thread);
            releaseLater();
            const look = lookOf(asking);
            let fresh = look.changed;
            if (timerDue(asking, look.at))
            {
                fresh |= QS_TIMER;
            }
            return fresh;
        },

        /**
         * A window has an area to paint where it had none: news of a paint,
         * for the thread that made it.
         *
         * @param {number | null} [thread]
         */
        dirtied(thread = null){
            arrived(thread, QS_PAINT);
        },

        /**
         * Starts or restarts a timer. Setting one that exists changes its
         * period rather than making a second, which is what a program relies on
         * when it retunes a timer it already owns.
         *
         * @param {number} hwnd
         * @param {number | bigint} id  A bigint where a 64-bit program's id is past
         *     a dword - a pointer of its own, commonly.
         * @param {number} elapse
         * @param {number} proc  A TIMERPROC, whole, or zero for a queued WM_TIMER.
         */
        setTimer(hwnd, id, elapse, proc){
            // Windows clamps to its own resolution rather than firing a zero
            // period continuously, and a program that asks for zero means "as
            // often as you can".
            const period = Math.max(10, elapse >>> 0);
            const was = timerNamed(hwnd, id);
            /** @type {Timer} */
            const timer = was ?? { slot: timerDeadlines.claim(), hwnd: hwnd >>> 0,
                id: id >= 2 ** 32 ? Number(BigInt(id) & 0xffffffffn) : Number(id),
                elapse: 0, proc: 0, ...id >= 2 ** 32 ? { whole: BigInt(id) } : {},
                thread: null };
            timer.elapse = period;
            timer.proc = wholeAddress(proc);
            timer.thread = timer.hwnd === 0 ? currentThread() : null;
            stir(null);
            timerBySlot[timer.slot] = timer;
            // Set again, it keeps its place among the timers due with it.
            if (was)
            {
                timerDeadlines.move(timer.slot, dueAfter(timeNow(), period));
            }
            else
            {
                timerDeadlines.add(dueAfter(timeNow(), period), timer.slot);
            }
        },

        /**
         * Whether a timer of this window and id is set -- for a thread
         * timer, one set by the thread asking.
         *
         * @param {number} hwnd @param {number | bigint} id
         */
        hasTimer(hwnd, id){
            const timer = timerNamed(hwnd, id);
            return timer !== undefined && deliverable(timer, running());
        },

        /**
         * Whether `proc` is the TIMERPROC of a timer set for this window and
         * id. DispatchMessage asks before calling what a WM_TIMER's lParam
         * names, because a WM_TIMER can be posted by anyone with any lParam,
         * and calling it would run whatever address the poster chose.
         *
         * @param {number} hwnd @param {number | bigint} id @param {number} proc
         */
        isTimerProc(hwnd, id, proc){
            const timer = timerNamed(hwnd, id);
            return timer !== undefined && timer.proc !== 0 && timer.proc === wholeAddress(proc);
        },

        /** @param {number} hwnd @param {number | bigint} id */
        killTimer(hwnd, id){
            const timer = timerNamed(hwnd, id);
            if (timer)
            {
                dropTimer(timer);
            }
            return timer !== undefined;
        },

        /** Every timer belonging to a window that has gone. @param {number} hwnd */
        killTimersFor(hwnd){
            for (const timer of timersSet())
            {
                if (timer.hwnd === (hwnd >>> 0))
                {
                    dropTimer(timer);
                }
            }
        },

        /**
         * When the earliest timer, or message asked for later, is due, or
         * null. Whoever is idling the process reads this so that a thread
         * waiting for a message wakes at the right moment rather than at
         * whatever else happens to happen.
         */
        nextDue: soonestDue,

        /**
         * Posts what `make` answers once `delay` milliseconds of guest time
         * have passed, replacing whatever was asked for under `key`. It is
         * posted when the queue is next looked at or waited on from then.
         *
         * @param {string} key @param {number} delay
         * @param {() => PostedMessage | null} make
         */
        postLater(key, delay, make){
            const was = later.get(key);
            const entry = { key, slot: was ? was.slot : laterDeadlines.claim(), make };
            later.set(key, entry);
            stir(null);
            laterBySlot[entry.slot] = entry;
            // Asked again, it keeps its place among the messages due with it.
            if (was)
            {
                laterDeadlines.move(entry.slot, dueAfter(timeNow(), delay));
            }
            else
            {
                laterDeadlines.add(dueAfter(timeNow(), delay), entry.slot);
            }
        },

        /** Forgets what was asked for under `key`. */
        cancelLater,

        /**
         * The one retrieval path: PeekMessage and GetMessage differ in what they
         * do with the answer, never in how they find it.
         *
         * @param {MessageFilter} filter
         * @returns {import('./structs.js').MessageFields | null}
         */
        peek(filter){
            // A look at the queue is a look however it is spelt: GetMessage and
            // PeekMessage clear the news GetQueueStatus reports just as
            // GetQueueStatus itself does.
            releaseLater();
            const asking = whose(filter.thread);
            const look = lookOf(asking);
            look.changed = 0;
            look.at = now();
            scan.slept = look.slept;
            look.slept = false;
            // A loop rather than findIndex, and the filter copied only where
            // it names no thread: an empty queue is looked at hundreds of
            // thousands of times a second, and each look's garbage counts.
            // What was posted comes before the input: the character a key makes is
            // taken before the next key, however fast the keys came.
            let index = -1;
            for (let at = 0; at < pending.length; at++)
            {
                const fromInput = input.has(pending[at]);
                if ((index >= 0 && fromInput) || !belongs(pending[at], asking)
                    || !accepts(pending[at], filter))
                {
                    continue;
                }
                index = at;
                if (!fromInput)
                {
                    break;
                }
            }
            // The quit is the last of the posted messages, as GetQueueStatus counts it
            // (QS_POSTMESSAGE, msg.c test_queue_status): before the input, a paint and a
            // timer. A program's own call is given it whatever it filters by (PeekMessage).
            const quitting = index < 0 || input.has(pending[index]) ? quitFor(asking) : null;
            if (quitting !== null)
            {
                const quit = {
                    hwnd: 0,
                    message: WM_QUIT,
                    wParam: quitting[1] >>> 0,
                    lParam: 0,
                    time: 0,
                    x: 0,
                    y: 0,
                };
                if (filter.program || accepts(quit, filter))
                {
                    if (filter.remove)
                    {
                        quits.delete(quitting[0]);
                        retrieved++;
                        last = quit;
                    }
                    return quit;
                }
            }
            if (index >= 0)
            {
                const entry = pending[index];
                if (filter.remove)
                {
                    if (input.has(entry))
                    {
                        syncedOf(running());
                    }
                    pending.splice(index, 1);
                    retrieved++;
                    last = entry;
                    // What a program posts itself presses no key and lets go of none.
                    if (input.has(entry))
                    {
                        takeInput(running(), entry);
                    }
                    pumped.set(entry.message, (pumped.get(entry.message) ?? 0) + 1);
                }
                return entry;
            }
            // A window with an area to paint is made up now, then a due
            // timer. Not removed, because retrieval does not paint: the area
            // stays until BeginPaint clears it, and the next look finds it
            // again exactly as Windows would.
            const scoped = filter.thread === asking ? filter : { ...filter, thread: asking };
            const paint = takePaint(scoped);
            if (paint)
            {
                if (filter.remove)
                {
                    retrieved++;
                    pumped.set(WM_PAINT, (pumped.get(WM_PAINT) ?? 0) + 1);
                    paintTaken?.(paint.hwnd);
                }
                return paint;
            }
            const due = takeTimer(scoped);
            if (due && filter.remove)
            {
                last = due;
                pumped.set(WM_TIMER, (pumped.get(WM_TIMER) ?? 0) + 1);
            }
            return due ?? null;
        },

        /** A thread's sleep for messages has ended: its next look is of one just woken.
         * @param {number | null} thread */
        slept(thread){
            lookOf(whose(thread)).slept = true;
        },

        /** The message most recently taken, or null before the first. */
        last: ()=>last,

        /**
         * GetKeyState's answer for a thread, or null before it took
         * any input message (then the keys as they are answer).
         *
         * @param {number} vk @param {number | null} [thread]
         */
        syncedKeyState: (vk, thread)=>{
            const asked = whose(thread);
            if (!synced.has(asked) && movesYet(asked, vk & 0xff))
            {
                syncedOf(asked);
            }
            catchUp(asked, vk & 0xff);
            const table = synced.get(asked)?.table;
            return table ? ((table[vk & 0xff] & 0x80) !== 0 ? 0x8000 : 0)
                | (table[vk & 0xff] & 0x01) : null;
        },
        /**
         * Write synchronously while the queue owns the table.
         * @param {number} address
         * @param {(address: number, bytes: Uint8Array) => void} write
         */
        writeSyncedKeyboard: (address, write)=>{
            const table = synced.get(running())?.table;
            if (!table)
            {
                return false;
            }
            write(address, table);
            return true;
        },
        /** GetKeyboardState's table for the asking thread, or null as above. */
        syncedKeyboard: ()=>synced.get(running())?.table.slice() ?? null,
        /**
         * SetKeyboardState: the asking thread's state from then on.
         *
         * @param {Uint8Array} bytes
         */
        setSyncedKeyboard: bytes=>{
            const { table } = syncedOf(running());
            for (let vk = 0; vk < 256; vk++)
            {
                table[vk] = bytes[vk] & 0x81;
            }
        },

        /**
         * Drops everything queued for a window. A destroyed window's pending
         * messages name a window that no longer exists, and delivering them
         * would hand the guest a stale handle.
         *
         * @param {number} hwnd
         */
        purge(hwnd){
            for (let index = pending.length - 1; index >= 0; index--)
            {
                const entry = pending[index];
                if (entry.hwnd === (hwnd >>> 0))
                {
                    // A key of the keyboard's has no window until it is taken: it waits on for
                    // the one with the focus then.
                    if (input.has(entry) && entry.message >= WM_KEYFIRST
                        && entry.message <= WM_KEYLAST)
                    {
                        entry.hwnd = 0;
                        continue;
                    }
                    pending.splice(index, 1);
                }
            }
        },

        /**
         * Tells the queue how to find a window with an area to paint, and
         * whom to tell when one's WM_PAINT is taken. The windows are the
         * window half's; the queue only asks.
         *
         * @param {(filter: MessageFilter) => number} source
         * @param {(hwnd: number) => void} [taken]
         */
        paintsFrom(source, taken){
            dirtyWindow = source;
            paintTaken = taken ?? null;
        },

        /**
         * Tells the queue how to find the window a posted message is for.
         * The router may rewrite the message or drop it with null.
         *
         * @param {(message: PostedMessage) => PostedMessage | null} route
         */
        routeWith(route){
            router = route;
        },

        /**
         * Another thread has sent this thread something: news of a sent message.
         *
         * @param {number} thread
         */
        sent(thread){
            arrived(thread, QS_SENDMESSAGE);
        },

        /**
         * Tells `listener` whenever a queue found empty may be so no longer.
         *
         * @param {(thread: number | null) => void} listener
         */
        whenStirred(listener){
            stirred = listener;
        },

        /** What the window half knows changes a look's answer. */
        stir,

        /**
         * Until when, in guest time, a queue just found empty stays so unless it is stirred: a
         * timer of the thread's, or a message asked for later, comes due with the clock alone.
         * Infinity where there is none; a moment gone by where one is due already.
         *
         * @param {number | null} [thread]
         */
        restsUntil(thread){
            const asking = whose(thread);
            let due = laterDeadlines.soonest();
            for (let slot = 0; slot < timerBySlot.length; slot++)
            {
                const timer = timerBySlot[slot];
                if (timer !== undefined && deliverable(timer, asking))
                {
                    due = Math.min(due, timerDeadlines.due(slot));
                }
            }
            return due;
        },

        /** Counts a look the host answered. @param {keyof typeof looksHere} how */
        looked(how){
            looksHere[how]++;
        },

        /**
         * Tells `listener` of every arrival as it comes: the thread it is for
         * (null for every thread) and its QS_* classes -- for a wait the queue
         * is not polled in, which has to be woken.
         *
         * @param {(thread: number | null, classes: number) => void} listener
         */
        whenNews(listener){
            newsListeners.push(listener);
        },

        /**
         * A waiting apartment dispatches only sent messages and paints.
         * Its subscription lasts for one outgoing call, including nested calls.
         * @param {unknown} thread @param {() => void} wake
         */
        whenModal(thread, wake){
            const id = threadIdOf(thread);
            /** @param {number | null} owner @param {number} classes */
            const notify = (owner, classes)=>{
                if ((owner === null || owner === id) && (classes & (QS_PAINT | QS_SENDMESSAGE)))
                {
                    wake();
                }
            };
            newsListeners.push(notify);
            return ()=>{
                const at = newsListeners.indexOf(notify);
                if (at >= 0)
                {
                    newsListeners.splice(at, 1);
                }
            };
        },

        /**
         * Tells the queue how to find whether a thread has been sent a message
         * it has not taken.
         *
         * @param {(thread: number) => boolean} source
         */
        sendsFrom(source){
            sentTo = source;
        },

        /**
         * Tells the queue how to find the thread that created a window, whose
         * queue the window's messages wait in.
         *
         * @param {(hwnd: number) => number | null} owner
         */
        ownersFrom(owner){
            ownerOf = owner;
        },

        /** How many real messages are waiting; a pending quit is not one. */
        depth: ()=>pending.length,

        quitPending: ()=>quits.size > 0,

        diagnostics: ()=>({
            depth: pending.length,
            posted,
            retrieved,
            looks: { ...looksHere },
            quitPending: quits.size > 0,
            // The dozen a program pumps most, by message, newest count first.
            // Written as hexadecimal because that is how every reference lists
            // a WM_.
            byMessage: Object.fromEntries([...pumped]
                .sort((one, two)=>two[1] - one[1])
                .slice(0, 12)
                .map(([message, count])=>[`0x${message.toString(16)}`, count])),
            timerDue: timerDeadlines.size() > 0 ? timerDeadlines.soonest() : null,
            timers: timersSet().length,
            hotKeys: hotKeys.size,
            // What each armed timer actually asked for, and when it is next
            // due. A machine that spends two fifths of every frame waiting for
            // a timer is waiting for one of these, and until now a report could
            // not say which or how often it wanted to fire.
            timerIntervals: timersSet().map(timer=>timer.elapse),
            timerTicks,
            // Handed over a millisecond late or more: to a thread that slept for messages, which
            // is the engine's lateness, and to one that had not asked for any.
            timerLateAsleep: lateAsleep.told(),
            timerLateAway: lateAway.told(),
        }),
    };
}
