/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! One process queue. All pointers carried in calls are pinned for the duration of a turn.
//! A caller never waits for a guest or rings under the queue lock.

#![no_std]
#![feature(wasm_target_feature)]
#![cfg_attr(target_arch = "wasm64", feature(simd_wasm64))]

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32 as wasm;
#[cfg(target_arch = "wasm64")]
use core::arch::wasm64 as wasm;
use core::ptr::{copy, read_unaligned, write_bytes, write_unaligned};
use core::sync::atomic::{AtomicU32, Ordering::SeqCst};

#[panic_handler]
fn panic(_: &core::panic::PanicInfo) -> ! {
    wasm::unreachable()
}

// Keep exports distinct. Aliases would require the PIC function table.
macro_rules! contract {
    ($($name:ident = $value:expr),+ $(,)?) => {
        $(const $name: u32 = $value;)+
        mod numbers {
            $(
                #[allow(non_snake_case)]
                #[no_mangle]
                pub extern "C" fn $name() -> u32 { super::$name }
            )+
        }
    };
}

contract! {
    VERSION = 0x4d510101, STATE_BYTES = WORDS * 4, FRAME_BYTES = 256,
    TID = 0, TOKEN = 1, NOW = 2, HWND = 4, KIND = 5, WP = 6, LP = 8, TIME = 10,
    X = 11, Y = 12, SIDE = 13, FLAGS = 14, TARGET = 15, FIRST = 16, LAST = 17,
    ARG = 18, EXTRA = 19, AFTER = 20, KEY = 22, TICKET = 23,
    DATA = 24, EVENTS = 28, RESULT = 32, ERROR = 34, REQUEST = 35, EVENT_COUNT = 36,
    COUNT = 37, DUE = 38, MESSAGE = 40, DETAIL = 52, BOX = 56, INFO = 60,
    THREAD_LIMIT = 128, POST_LIMIT = 4096, WINDOW_LIMIT = 512, TIMER_LIMIT = 1024,
    PIECES = 64, OWNER_WORD = ADDRESS,
    HEADER_FIELDS = MAGIC | POSTS << 8 | WINDOWS << 16 | THREADS << 24,
    JOIN = 1001, END = 1002, WINDOW = 1003, DESTROY = 1004, PURGE = 1005,
    POST = 1010, QUIT = 1011, PEEK = 1012, GET = 1013, LAST_MSG = 1014, STATS = 1015,
    STATUS = 1020, NEWS = 1021, WAITING = 1022, WAIT_MESSAGE = 1023, WAIT = 1025,
    SENT = 1026, SLEPT = 1027, INPUT_STATE = 1028, DIRTIED = 1029,
    SET_TIMER = 1030, ARM = 1031, KILL = 1032, HAS = 1033, IS_PROC = 1034,
    KILL_ALL = 1035, NEXT = 1036, NEXT_AFTER = 1037, LATER = 1038, CANCEL = 1039,
    RELEASE_POST = 1040, RELEASE_DROP = 1041, TIMER_INFO = 1042,
    HOT = 1050, UNHOT = 1051, COMPOSE = 1052, TAKE_CHAR = 1053, LIVE_KEYS = 1054,
    SET_KEYS = 1055, GET_KEYS = 1056, GET_KEY = 1057, RESET_LIVE = 1058,
    REDRAW = 1060, UPDATE_RECT = 1061, UPDATE_RGN = 1062, RAW_RGN = 1063,
    BEGIN = 1064, FINISH = 1065, END_PAINT = 1066, LOCK_UPDATE = 1067,
    REMOVE = 0x00010000, PROGRAM = 0x00020000, INPUT = 0x00040000, UNICODE = 0x00080000,
    EXPLICIT = 0x00100000, CARRIED_L = 0x00200000, CARRIED_W = 0x00400000,
    AVAILABLE = 0x00800000, WAIT_ALL = 0x01000000, POLLED = 0x02000000,
    FROZEN = 0x04000000, DYING = 0x08000000, HIDDEN = 0x10000000,
    NO_ACCESS = 0x20000000, CONVERT = 0x40000000, REGION = 0x80000000,
    STIR = 3001, ARRIVAL = 3002, SEND = 3003, SLEEP = 3004, POLL = 3005,
    MAKE_POST = 3006, RECEIVE = 3007, ERASE_DC = 3008, TIMER_CALL = 3009,
    DISPATCH = 1070, CODE_PAGE = 1071, RECORD_WORDS = 3,
}

macro_rules! errors {
    ($($name:ident = $value:expr),+ $(,)?) => {
        $(const $name: i32 = $value;)+
        mod errors {
            $(
                #[allow(non_snake_case)]
                #[no_mangle]
                pub extern "C" fn $name() -> i32 { super::$name }
            )+
        }
    };
}
errors! {
    BAD_LAYOUT = -1001, BAD_RANGE = -1002, NEED_FRAME = -1003, NEED_DATA = -1004,
    NEED_EVENTS = -1005, NO_ROOM = -1006, BUSY = -1007, STALE = -1008, UNSUPPORTED = -1009,
}

// The first word is the only one read or written concurrently.
const MAGIC: u32 = 1;
const EPOCH: u32 = 2;
const WIDTH: u32 = 3;
const THREADS: u32 = 4;
const WINDOWS: u32 = 5;
const POSTS: u32 = 6;
const TIMERS: u32 = 7;
const HOTS: u32 = 8;
const DELAYS: u32 = 9;
const CHARS: u32 = 10;
const SERIAL: u32 = 11;
const AUTO: u32 = 12;
const HAS_LIVE: u32 = 13;
const HAS_LAST: u32 = 14;
const POSTED: u32 = 15;
const REMOVED: u32 = 16;
const TICKS: u32 = 17;
const LOCKED: u32 = 18;
const QUITS: u32 = 19;
const LATE: u32 = 20;
const ADDRESS: u32 = 30;
const CHECK: u32 = 31;
const LATEST: u32 = 32;
const COMPOSED: u32 = 44;
const LIVE: u32 = COMPOSED + 32;
const PAGE: u32 = LIVE + 64;

// A thread keeps the last look, ownership and two packed 256-byte keyboards.
const T_BASE: u32 = PAGE + 256;
const T_SIZE: u32 = 12 + 128;
const CHANGED: u32 = 2;
const SYNTHETIC: u32 = 3;
const LOOKED: u32 = 4;
const ASLEEP: u32 = 6;
const INBOX: u32 = 7;
const QUIT_RANK: u32 = 8;
const QUIT_CODE: u32 = 9;
const SYNCED: u32 = 10;
const LOOK: u32 = 11;
const TABLE: u32 = 12;
const KNOWN: u32 = TABLE + 64;

// Each pending row starts like the frame from HWND through TARGET.
const M_BASE: u32 = T_BASE + THREAD_LIMIT * T_SIZE;
const M_SIZE: u32 = 12;
const ORIGINAL_W: u32 = M_SIZE;
const ORIGINAL_L: u32 = ORIGINAL_W + 1;
const POST_SIZE: u32 = ORIGINAL_L + 1;
const H: u32 = 0;
const MSG: u32 = 1;
const W: u32 = 2;
const L: u32 = 4;
const STAMP: u32 = 6;
const MX: u32 = 7;
const MY: u32 = 8;
const MODIFIER: u32 = 9;
const ATTR: u32 = 10;
const OWNER: u32 = 11;
const TIMER_BASE: u32 = M_BASE + POST_LIMIT * POST_SIZE;
const PERIOD: u32 = 12;
const DEADLINE: u32 = 13;
const TIMER_SIZE: u32 = 15;
const HOT_BASE: u32 = TIMER_BASE + TIMER_LIMIT * TIMER_SIZE;
const DELAY_BASE: u32 = HOT_BASE + 256 * 4;
const WIN_BASE: u32 = DELAY_BASE + 256 * 4;

// Client and outer rectangles are absolute. Update pieces are client relative.
const PARENT: u32 = 2;
const STYLE: u32 = 3;
const CLIENT: u32 = 4;
const OUTER: u32 = 8;
const N: u32 = 12;
const OWED: u32 = 13;
const PAINTING: u32 = 14;
const AREA: u32 = 16;
const WIN_SIZE: u32 = AREA + PIECES * 4;
const WORK: u32 = WIN_BASE + WINDOW_LIMIT * WIN_SIZE;
const CUTS: u32 = WORK + PIECES * 4;
const PIECE_WORK: u32 = CUTS + (PIECES + 4) * 4;
const WORDS: u32 = PIECE_WORK + (3 * (PIECES + 4) + 1) * 5;

const PAINT: u32 = 15;
const TIMER: u32 = 0x113;
const MOVE: u32 = 0x200;
const QS_POST: u32 = 0x108;
const QS_PAINT: u32 = 32;
const QS_TIMER: u32 = 16;
const QS_SEND: u32 = 64;
const NEVER: u64 = u64::MAX;

fn pair(lo: u32, hi: u32) -> u64 { (hi as u64) << 32 | lo as u64 }
fn sign(v: u32) -> u32 { ((v as i32) >> 31) as u32 }

fn fits(at: u64, size: u32) -> bool {
    let end = (wasm::memory_size::<0>() as u64).saturating_mul(65536);
    at != 0 && at <= usize::MAX as u64 && at <= end && size as u64 <= end - at
}

fn separate(a: u64, n: u32, b: u64, m: u32) -> bool {
    n == 0 || m == 0 || a + n as u64 <= b || b + m as u64 <= a
}

#[derive(Clone, Copy, PartialEq, Eq)]
struct P(usize);
const NONE: P = P(0);

impl P {
    fn at(self, i: u32) -> P { P(self.0 + 4 * i as usize) }
    fn get(self, i: u32) -> u32 { unsafe { read_unaligned(self.at(i).0 as *const u32) } }
    fn signed(self, i: u32) -> i32 { self.get(i) as i32 }
    fn put(self, i: u32, v: u32) { unsafe { write_unaligned(self.at(i).0 as *mut u32, v) } }
    fn inc(self, i: u32) { self.put(i, self.get(i).wrapping_add(1)); }
    fn wide(self, i: u32) -> u64 { pair(self.get(i), self.get(i + 1)) }
    fn set(self, i: u32, v: u64) {
        self.put(i, v as u32);
        self.put(i + 1, (v >> 32) as u32);
    }
    fn byte(self, i: u32) -> u32 { unsafe { *((self.0 + i as usize) as *const u8) as u32 } }
    fn store(self, i: u32, v: u32) {
        unsafe { *((self.0 + i as usize) as *mut u8) = v as u8; }
    }
    fn clear(self, words: u32) {
        unsafe { write_bytes(self.0 as *mut u8, 0, words as usize * 4); }
    }
    fn take(self, from: P, words: u32) {
        unsafe { copy(from.0 as *const u8, self.0 as *mut u8, words as usize * 4); }
    }
    fn drop_row(self, field: u32, row: P, end: P, stride: u32) {
        let next = row.at(stride);
        row.take(next, ((end.0 - next.0) / 4) as u32);
        self.put(field, self.get(field) - 1);
        P(end.0 - stride as usize * 4).clear(stride);
    }
    fn thread(self, i: u32) -> P { self.at(T_BASE + i * T_SIZE) }
    fn post(self, i: u32) -> P { self.at(M_BASE + i * POST_SIZE) }
    fn timer(self, i: u32) -> P { self.at(TIMER_BASE + i * TIMER_SIZE) }
    fn win(self, i: u32) -> P { self.at(WIN_BASE + i * WIN_SIZE) }
    fn hot(self, i: u32) -> P { self.at(HOT_BASE + 4 * i) }
    fn delay(self, i: u32) -> P { self.at(DELAY_BASE + 4 * i) }
    fn find(self, id: u32) -> P {
        for i in 0..self.get(THREADS) {
            let t = self.thread(i);
            if t.get(0) == id { return t; }
        }
        NONE
    }
    fn window(self, hwnd: u32) -> P {
        if hwnd != 0 {
            for i in 0..self.get(WINDOWS) {
                let w = self.win(i);
                if w.get(H) == hwnd { return w; }
            }
        }
        NONE
    }
    fn owner(self, hwnd: u32) -> u32 {
        let w = self.window(hwnd);
        if w == NONE { 0 } else { w.get(1) }
    }
    fn flag(self, flag: u32) -> bool { self.get(FLAGS) & flag != 0 }
    fn data(self) -> P { P(self.wide(DATA) as usize) }
    fn grant(self, desc: u32, bytes: u32) -> i32 {
        if bytes > self.get(desc + 2) { return BAD_RANGE; }
        if bytes <= self.get(desc + 3) { return 0; }
        if desc == DATA { NEED_DATA } else { NEED_EVENTS }
    }
    fn spans(self, q: P) -> bool {
        let mut desc = DATA;
        while desc <= EVENTS {
            let a = self.wide(desc);
            let n = self.get(desc + 2);
            if self.get(desc + 3) > n || (n == 0 && a != 0) || (n != 0 && !fits(a, n))
                || !separate(a, n, self.0 as u64, FRAME_BYTES)
                || !separate(a, n, q.0 as u64, STATE_BYTES) { return false; }
            desc += 4;
        }
        separate(self.wide(DATA), self.get(DATA + 2), self.wide(EVENTS), self.get(EVENTS + 2))
    }
    fn answer(self, value: u32) {
        self.at(RESULT).clear(FRAME_BYTES / 4 - RESULT);
        self.put(RESULT, value);
    }
    fn emit(self, kind: u32, who: u32, value: u32) {
        let n = self.get(EVENT_COUNT);
        let e = P(self.wide(EVENTS) as usize).at(n * RECORD_WORDS);
        e.put(0, kind);
        e.put(1, who);
        e.put(2, value);
        self.inc(EVENT_COUNT);
    }
    fn valid(self, epoch: u32) -> bool {
        self.get(MAGIC) == VERSION && self.get(EPOCH) == epoch && epoch != 0
            && self.get(ADDRESS) == (self.0 / 4) as u32 && matches!(self.get(WIDTH), 4 | 8)
            && self.get(CHECK) == !(self.get(WIDTH) ^ epoch ^ VERSION)
            && (1..=THREAD_LIMIT).contains(&self.get(THREADS))
            && self.get(WINDOWS) <= WINDOW_LIMIT && self.get(POSTS) <= POST_LIMIT
            && self.get(TIMERS) <= TIMER_LIMIT && self.get(DELAYS) <= 256
            && self.get(HOTS) <= 256 && self.get(CHARS) <= 16
            && self.get(QUITS) <= self.get(THREADS) && self.thread(0).get(0) == 0
            && self.get(HAS_LIVE) <= 1 && self.get(HAS_LAST) <= 1
    }
}

#[no_mangle]
pub extern "C" fn start(word: u32, size: u32, version: u32, epoch: u32, width: u32) -> i32 {
    let a = word as u64 * 4;
    if size != STATE_BYTES || !fits(a, size) || version != VERSION || epoch == 0
        || !matches!(width, 4 | 8) { return BAD_LAYOUT; }
    let q = P(a as usize);
    q.clear(WORDS);
    q.put(MAGIC, version);
    q.put(EPOCH, epoch);
    q.put(WIDTH, width);
    q.put(ADDRESS, word);
    q.put(CHECK, !(width ^ epoch ^ VERSION));
    q.put(THREADS, 1);
    q.put(AUTO, 0x1000);
    for i in 0..256 { q.put(PAGE + i, i); }
    0
}

#[no_mangle]
#[target_feature(enable = "atomics")]
pub unsafe extern "C" fn step(word: u32, epoch: u32, op: u32, lo: u32, hi: u32,
    size: u32, ready: u32) -> i32 {
    let a = word as u64 * 4;
    if !fits(a, STATE_BYTES) { return BAD_LAYOUT; }
    let b = pair(lo, hi);
    if op == 0 {
        if b != 0 || size != 0 || ready != 0 { return BAD_RANGE; }
    } else {
        if size != FRAME_BYTES || ready > size || !fits(b, size)
            || !separate(a, STATE_BYTES, b, size) { return BAD_RANGE; }
        if ready != size { return NEED_FRAME; }
    }
    let lock = AtomicU32::from_ptr(a as *mut u32);
    if lock.compare_exchange(0, 1, SeqCst, SeqCst).is_err() { return BUSY; }
    let q = P(a as usize);
    let f = P(b as usize);
    let result = if !q.valid(epoch) { BAD_LAYOUT }
        else if op == 0 { q.put(MAGIC, 0); 0 }
        else if !f.spans(q) { BAD_RANGE }
        else { execute(q, f, op) };
    lock.store(0, SeqCst);
    result
}

macro_rules! require {
    ($result:expr) => {{
        let status = $result;
        if status != 0 { return status; }
    }};
}

fn class(msg: u32) -> u32 {
    if msg == PAINT { QS_PAINT }
    else if msg == TIMER { QS_TIMER }
    else if msg == 0x312 { 128 }
    else if msg == 0xff { 1024 }
    else if (0x100..=0x108).contains(&msg) { 1 }
    else if msg == MOVE { 2 }
    else if (0x201..=0x20d).contains(&msg) { 4 }
    else { QS_POST }
}

fn belongs(owner: u32, asking: u32) -> bool { owner == 0 || asking == 0 || owner == asking }

fn arrived(q: P, f: P, id: u32, classes: u32) {
    f.emit(STIR, id, 0);
    f.emit(ARRIVAL, id, classes);
    for i in 0..q.get(THREADS) {
        let t = q.thread(i);
        if id == 0 && t.get(LOOK) != 0 || t.get(0) == id {
            t.put(LOOK, 1);
            t.put(CHANGED, t.get(CHANGED) | classes);
        }
    }
}

fn quit_for(q: P, id: u32) -> P {
    if q.get(QUITS) == 0 { return NONE; }
    let mut first = NONE;
    for i in 0..q.get(THREADS) {
        let t = q.thread(i);
        let rank = t.get(QUIT_RANK);
        if rank == 0 { continue; }
        if t.get(0) == id { return t; }
        if t.get(0) == 0 || id == 0 && rank == 1 { first = t; }
    }
    first
}

fn unquit(q: P, t: P) {
    let rank = t.get(QUIT_RANK);
    if rank == 0 { return; }
    for i in 0..q.get(THREADS) {
        let other = q.thread(i);
        if other.get(QUIT_RANK) > rank { other.put(QUIT_RANK, other.get(QUIT_RANK) - 1); }
    }
    t.put(QUIT_RANK, 0);
    t.put(QUIT_CODE, 0);
    q.put(QUITS, q.get(QUITS) - 1);
}

fn end_thread(q: P, t: P) -> i32 {
    let id = t.get(0);
    if id == 0 { return BAD_RANGE; }
    for i in 0..q.get(WINDOWS) {
        if q.win(i).get(1) == id { return BUSY; }
    }
    unquit(q, t);
    for i in (0..q.get(POSTS)).rev() {
        let m = q.post(i);
        if m.get(OWNER) == id { q.drop_row(POSTS, m, q.post(q.get(POSTS)), POST_SIZE); }
    }
    for i in (0..q.get(TIMERS)).rev() {
        let m = q.timer(i);
        if m.get(H) == 0 && m.get(OWNER) == id { drop_timer(q, m); }
    }
    q.drop_row(THREADS, t, q.thread(q.get(THREADS)), T_SIZE);
    0
}

fn purge(q: P, hwnd: u32) {
    for i in (0..q.get(POSTS)).rev() {
        let m = q.post(i);
        if m.get(H) != hwnd { continue; }
        if m.get(ATTR) & INPUT != 0 && (0x100..=0x108).contains(&m.get(MSG)) {
            m.put(H, 0);
        } else {
            q.drop_row(POSTS, m, q.post(q.get(POSTS)), POST_SIZE);
        }
    }
}

fn hot(q: P, f: P, op: u32) -> i32 {
    let mut row = NONE;
    for i in 0..q.get(HOTS) {
        let h = q.hot(i);
        if h.get(0) == f.get(HWND) && h.get(1) == f.get(WP) {
            row = h;
        } else if op == HOT && h.get(3) == f.get(KEY) && (h.get(2) ^ f.get(ARG)) & 15 == 0 {
            f.answer(0);
            return 0;
        }
    }
    if op == UNHOT {
        if row != NONE { q.drop_row(HOTS, row, q.hot(q.get(HOTS)), 4); }
        f.answer((row != NONE) as u32);
        return 0;
    }
    if row == NONE {
        if q.get(HOTS) == 256 { return NO_ROOM; }
        row = q.hot(q.get(HOTS));
        q.inc(HOTS);
    }
    row.put(0, f.get(HWND));
    row.put(1, f.get(WP));
    row.put(2, f.get(ARG));
    row.put(3, f.get(KEY));
    f.answer(1);
    0
}

fn claim(q: P, f: P) -> P {
    if !f.flag(INPUT) || !matches!(f.get(KIND), 0x100 | 0x104) { return NONE; }
    let live = q.at(LIVE);
    let held = (live.byte(0x12) >> 7) | ((live.byte(0x11) >> 7) << 1)
        | ((live.byte(0x10) >> 7) << 2) | (((live.byte(0x5b) | live.byte(0x5c)) >> 7) << 3);
    for i in 0..q.get(HOTS) {
        let h = q.hot(i);
        if h.get(3) == f.get(WP) && h.get(2) & 15 == held { return h; }
    }
    NONE
}

fn post(q: P, f: P) -> i32 {
    let h = claim(q, f);
    let hwnd = if h == NONE { f.get(HWND) } else { h.get(0) };
    let kind = if h == NONE { f.get(KIND) } else { 0x312 };
    let owner = if h == NONE && f.flag(EXPLICIT) { f.get(TARGET) }
        else if hwnd != 0 { q.owner(hwnd) }
        else if h == NONE && f.flag(INPUT) { 0 } else { f.get(TID) };
    if h != NONE && h.get(2) & 0x4000 != 0 && f.get(LP) & 0x40000000 != 0 {
        f.answer(1);
        return 0;
    }
    if q.find(owner) == NONE {
        f.answer(0);
        f.put(ERROR, 1444);
        return 0;
    }
    if f.flag(PROGRAM) && hwnd != 0 && q.window(hwnd) == NONE {
        f.answer(0);
        return 0;
    }
    let mut held = NONE;
    if kind == MOVE {
        for i in 0..q.get(POSTS) {
            let m = q.post(i);
            if m.get(MSG) == MOVE && m.get(H) == hwnd && m.get(OWNER) == owner {
                held = m;
                break;
            }
        }
    }
    if held == NONE && q.get(POSTS) == POST_LIMIT { return NO_ROOM; }
    require!(f.grant(EVENTS, if held == NONE { 36 } else { 24 }));
    f.answer(1);
    arrived(q, f, owner, class(kind));
    q.inc(POSTED);
    if held != NONE {
        // Keep both original pairs. Later moves can restore either low word independently.
        held.put(ATTR, held.get(ATTR) | (f.get(FLAGS) & INPUT));
        held.put(W, f.get(WP));
        held.put(L, f.get(LP));
        held.at(STAMP).take(f.at(TIME), 3);
        return 0;
    }
    let m = q.post(q.get(POSTS));
    if h == NONE {
        m.take(f.at(HWND), M_SIZE);
        let mut flags = f.get(FLAGS) & (INPUT | UNICODE | CARRIED_L | CARRIED_W);
        if q.get(WIDTH) == 4 { flags &= !(CARRIED_L | CARRIED_W); }
        m.put(ATTR, flags);
        if flags & CARRIED_W == 0 { m.put(W + 1, 0); }
        if flags & CARRIED_L == 0 { m.put(L + 1, 0); }
    } else {
        m.clear(M_SIZE);
        m.put(H, hwnd);
        m.put(MSG, kind);
        m.put(W, h.get(1));
        m.put(L, h.get(3) << 16 | h.get(2) & 15);
        m.put(STAMP, f.get(NOW));
    }
    m.put(ORIGINAL_W, m.get(W));
    m.put(ORIGINAL_L, m.get(L));
    m.put(OWNER, owner);
    q.inc(POSTS);
    f.emit(STIR, owner, 0);
    0
}

// In the key table bit 7 is down, bit 0 is the toggle. Bit 8 here denotes a press.
fn change(m: P) -> u32 {
    if m.get(ATTR) & INPUT == 0 { return 0; }
    let msg = m.get(MSG);
    if msg == 0x100 || msg == 0x104 { return m.get(W) & 255 | 256; }
    if msg == 0x101 || msg == 0x105 { return m.get(W) & 255; }
    let n = if (0xa1..=0xad).contains(&msg) { msg - 0xa0 }
        else if (0x201..=0x20d).contains(&msg) { msg - MOVE } else { return 0; };
    if n == 10 { return 0; }
    let key = if n <= 3 { 1 } else if n <= 6 { 2 } else if n <= 9 { 4 }
        else if m.get(W) >> 16 == 2 { 6 } else { 5 };
    if n == 2 || n == 5 || n == 8 || n == 12 { key } else { key | 256 }
}

fn side(m: P, vk: u32) -> u32 {
    if !(16..=18).contains(&vk) { return 0; }
    let left = 0xa0 + 2 * (vk - 16);
    let right = if m.get(MODIFIER) != 0 { m.get(MODIFIER) == left + 1 }
        else if vk == 16 { m.get(L) >> 16 & 255 == 0x36 } else { m.get(L) & 0x1000000 != 0 };
    left + right as u32
}

fn pending_key(q: P, t: P, key: u32) -> bool {
    for i in 0..q.get(POSTS) {
        let m = q.post(i);
        let vk = change(m) & 255;
        if vk != 0 && belongs(m.get(OWNER), t.get(0)) && (vk == key
            || (16..=18).contains(&vk) && key & !1 == 0xa0 + 2 * (vk - 16)) { return true; }
    }
    false
}

fn sync(q: P, t: P) {
    if t.get(SYNCED) != 0 { return; }
    let table = t.at(TABLE);
    table.take(q.at(LIVE), 64);
    table.store(0, 0);
    if q.get(HAS_LIVE) != 0 {
        // Rewind the device to just before the oldest input this thread has yet to take.
        for i in (0..q.get(POSTS)).rev() {
            let m = q.post(i);
            let c = change(m);
            if c == 0 || !belongs(m.get(OWNER), t.get(0)) { continue; }
            let vk = c & 255;
            let was = c < 256 || vk > 6 && m.get(L) & 0x40000000 != 0;
            let down = (was as u32) << 7;
            let flip = !was && (vk == 20 || vk == 144 || vk == 145);
            table.store(vk, down | (table.byte(vk) ^ flip as u32) & 1);
            let s = side(m, vk);
            if s != 0 { table.store(s, down | table.byte(s) & 1); }
        }
    }
    t.at(KNOWN).take(table, 64);
    t.put(SYNCED, 1);
}

fn catch_up(q: P, t: P, vk: u32) {
    if q.get(HAS_LIVE) == 0 || t.get(SYNCED) == 0 { return; }
    let live = q.at(LIVE).byte(vk);
    let known = t.at(KNOWN).byte(vk);
    if live == known || pending_key(q, t, vk) { return; }
    let pressed = (live & !known) >> 7;
    let toggle = if (live ^ known) & 1 != 0 { live & 1 }
        else { t.at(TABLE).byte(vk) & 1 ^ pressed };
    t.at(TABLE).store(vk, live & 128 | toggle);
    t.at(KNOWN).store(vk, live);
}

fn set_key(q: P, t: P, vk: u32, down: bool) {
    let before = t.at(TABLE).byte(vk);
    let held = (down as u32) << 7;
    let flip = down && before & 128 == 0;
    t.at(TABLE).store(vk, held | (before & 1 ^ flip as u32));
    t.at(KNOWN).store(vk, held | q.at(LIVE).byte(vk) & 1);
}

fn take_input(q: P, t: P, m: P) {
    let c = change(m);
    if c == 0 { return; }
    let vk = c & 255;
    let s = side(m, vk);
    let mut down = c >= 256;
    if s != 0 {
        set_key(q, t, s, down);
        let table = t.at(TABLE);
        down = (table.byte(s) | table.byte(s ^ 1)) & 128 != 0;
    }
    set_key(q, t, vk, down);
    for key in 1..256 { catch_up(q, t, key); }
}

fn keyboard(q: P, t: P, f: P, op: u32) -> i32 {
    if op == GET_KEY {
        let vk = f.get(KEY) & 255;
        if t.get(SYNCED) == 0 && pending_key(q, t, vk) { sync(q, t); }
        catch_up(q, t, vk);
        let key = if t.get(SYNCED) != 0 { t.at(TABLE).byte(vk) } else { q.at(LIVE).byte(vk) };
        f.answer((key & 128) << 8 | key & 1);
        f.put(DETAIL, t.get(SYNCED));
        return 0;
    }
    if op == RESET_LIVE {
        q.put(HAS_LIVE, 0);
        q.at(LIVE).clear(64);
    } else if op == CODE_PAGE {
        require!(f.grant(DATA, 512));
        for i in 0..256 {
            let at = i * 2;
            q.put(PAGE + i, f.data().byte(at) | f.data().byte(at + 1) << 8);
        }
    } else if op == GET_KEYS {
        if t.get(SYNCED) == 0 { f.answer(0); return 0; }
        require!(f.grant(DATA, 256));
        f.data().take(t.at(TABLE), 64);
    } else {
        require!(f.grant(DATA, 256));
        let table = if op == SET_KEYS { sync(q, t); t.at(TABLE) }
            else { q.put(HAS_LIVE, 1); q.at(LIVE) };
        for vk in 0..256 { table.store(vk, f.data().byte(vk) & 0x81); }
    }
    f.answer(1);
    0
}

fn timer_named(q: P, hwnd: u32, id: u64) -> P {
    for i in 0..q.get(TIMERS) {
        let m = q.timer(i);
        if m.get(H) == hwnd && m.wide(W) == id { return m; }
    }
    NONE
}

fn drop_timer(q: P, m: P) {
    q.drop_row(TIMERS, m, q.timer(q.get(TIMERS)), TIMER_SIZE);
}

fn kill_all(q: P, hwnd: u32) {
    for i in (0..q.get(TIMERS)).rev() {
        let m = q.timer(i);
        if m.get(H) == hwnd { drop_timer(q, m); }
    }
}

fn timer_owner(q: P, m: P) -> u32 {
    if m.get(H) == 0 { m.get(OWNER) } else { q.owner(m.get(H)) }
}

fn pointer(q: P, f: P, at: u32) -> u64 {
    if q.get(WIDTH) == 4 { f.get(at) as u64 } else { f.wide(at) }
}

fn timer_op(q: P, f: P, op: u32) -> i32 {
    let hwnd = f.get(HWND);
    let mut id = pointer(q, f, WP);
    let proc = pointer(q, f, LP);
    let mut m = timer_named(q, hwnd, id);
    let own = m != NONE && belongs(timer_owner(q, m), f.get(TID));
    if op == HAS {
        f.answer(own as u32);
    } else if op == KILL {
        if m != NONE { drop_timer(q, m); }
        f.answer((m != NONE) as u32);
    } else if op == IS_PROC || op == DISPATCH {
        let valid = m != NONE && proc != 0 && m.wide(L) == proc;
        f.answer(valid as u32);
        if valid && op == DISPATCH { f.put(REQUEST, TIMER_CALL); }
    } else if op == TIMER_INFO {
        f.answer((m != NONE) as u32);
        if m != NONE {
            f.at(MESSAGE).take(m, M_SIZE);
            f.put(DETAIL, m.get(PERIOD));
            f.set(DUE, m.wide(DEADLINE));
        }
    } else {
        let auto = op == SET_TIMER && hwnd == 0 && !own;
        if auto {
            id = q.get(AUTO) as u64;
            if id == 0 { return NO_ROOM; }
            m = timer_named(q, 0, id);
        }
        if m == NONE && q.get(TIMERS) == TIMER_LIMIT { return NO_ROOM; }
        require!(f.grant(EVENTS, 12));
        if auto { q.inc(AUTO); }
        if m == NONE {
            m = q.timer(q.get(TIMERS));
            q.inc(TIMERS);
        }
        let period = f.get(ARG).max(10);
        let mut flags = 0;
        if id >> 32 != 0 { flags |= CARRIED_W; }
        if proc >> 32 != 0 { flags |= CARRIED_L; }
        m.put(H, hwnd);
        m.put(MSG, TIMER);
        m.set(W, id);
        m.set(L, proc);
        m.put(ATTR, flags);
        m.put(OWNER, if hwnd == 0 { f.get(TID) } else { 0 });
        m.put(PERIOD, period);
        m.set(DEADLINE, f.wide(NOW) + period as u64);
        f.answer(1);
        f.set(RESULT, id.max(1));
        f.set(DUE, m.wide(DEADLINE));
        f.emit(STIR, 0, 0);
    }
    0
}

// Rows stay in insertion order, including across retunes, probes and periodic rescheduling.
fn due_timer(q: P, f: P, t: P, filter: bool, fresh: bool) -> P {
    let mut best = NONE;
    let mut earliest = NEVER;
    for i in 0..q.get(TIMERS) {
        let m = q.timer(i);
        let due = m.wide(DEADLINE);
        if due > f.wide(NOW) || due >= earliest
            || fresh && t.wide(LOOKED) != 0 && due < t.wide(LOOKED)
            || filter && !accepts(f, m.get(H), TIMER)
            || !belongs(timer_owner(q, m), t.get(0)) { continue; }
        earliest = due;
        best = m;
    }
    best
}

fn next_due(q: P, after: u64) -> u64 {
    let mut soonest = NEVER;
    for i in 0..q.get(TIMERS) {
        let due = q.timer(i).wide(DEADLINE);
        if due >= after { soonest = soonest.min(due); }
    }
    for i in 0..q.get(DELAYS) {
        let due = q.delay(i).wide(2);
        if due >= after { soonest = soonest.min(due); }
    }
    soonest
}

fn delayed(q: P, now: u64) -> P {
    let mut best = NONE;
    for i in 0..q.get(DELAYS) {
        let row = q.delay(i);
        if row.wide(2) <= now && (best == NONE || row.wide(2) < best.wide(2)) { best = row; }
    }
    best
}

fn later(q: P, f: P, op: u32) -> i32 {
    let mut row = NONE;
    for i in 0..q.get(DELAYS) {
        if q.delay(i).get(0) == f.get(KEY) { row = q.delay(i); break; }
    }
    if op == LATER {
        if q.get(SERIAL) == u32::MAX || row == NONE && q.get(DELAYS) == 256 { return NO_ROOM; }
        require!(f.grant(EVENTS, 12));
        if row == NONE {
            row = q.delay(q.get(DELAYS));
            q.inc(DELAYS);
        }
        q.inc(SERIAL);
        row.put(0, f.get(KEY));
        row.put(1, q.get(SERIAL));
        row.set(2, f.wide(NOW) + f.get(ARG) as u64);
        f.answer(row.get(1));
        f.emit(STIR, 0, 0);
    } else {
        if op != CANCEL && (row == NONE || row.get(1) != f.get(TICKET)
            || row != delayed(q, f.wide(NOW))) { return STALE; }
        if op == RELEASE_POST {
            require!(post(q, f));
        } else {
            f.answer((row != NONE) as u32);
        }
        if row != NONE { q.drop_row(DELAYS, row, q.delay(q.get(DELAYS)), 4); }
    }
    0
}

fn accepts(f: P, hwnd: u32, msg: u32) -> bool {
    let filter = f.get(HWND);
    (filter == 0 || if filter == u32::MAX { hwnd == 0 } else { filter == hwnd })
        && (f.get(FIRST) | f.get(LAST) == 0 || f.get(FIRST) <= msg && msg <= f.get(LAST))
}

fn write_msg(q: P, f: P, m: P) {
    let out = f.data();
    let mut wp = m.get(W);
    let mut high = if m.get(ATTR) & CARRIED_W != 0 { m.get(W + 1) } else { 0 };
    let msg = m.get(MSG);
    if f.flag(CONVERT) && (msg == 0x102 || msg == 0x103 || msg == 0x106 || msg == 0x107)
        && (f.flag(UNICODE) != (m.get(ATTR) & UNICODE != 0)) {
        if f.flag(UNICODE) {
            wp = q.get(PAGE + (wp & 255));
        } else {
            wp = 63;
            for i in 0..256 {
                if q.get(PAGE + i) == m.get(W) & 65535 { wp = i; break; }
            }
        }
        if wp != m.get(W) { high = 0; }
    }
    out.put(0, m.get(H));
    if q.get(WIDTH) == 8 {
        out.put(1, sign(m.get(H)));
        out.put(2, msg);
        out.put(3, 0);
        out.set(4, pair(wp, high));
        out.put(6, m.get(L));
        out.put(7, if m.get(ATTR) & CARRIED_L != 0 { m.get(L + 1) } else { sign(m.get(L)) });
        out.at(8).take(m.at(STAMP), 3);
    } else {
        out.put(1, msg);
        out.put(2, wp);
        out.put(3, m.get(L));
        out.at(4).take(m.at(STAMP), 3);
    }
}

fn observe(t: P, now: u64) {
    t.put(LOOK, 1);
    // Store the first still-new millisecond. Zero means no previous look.
    t.set(LOOKED, now + 1);
}

fn retrieve(q: P, f: P, t: P, op: u32) -> i32 {
    let wait = op == WAIT_MESSAGE;
    let get = op == GET;
    let remove = get || !wait && f.flag(REMOVE);
    let mut found = NONE;
    for i in 0..q.get(POSTS) {
        let m = q.post(i);
        if !belongs(m.get(OWNER), t.get(0)) || !wait && !accepts(f, m.get(H), m.get(MSG)) {
            continue;
        }
        if m.get(ATTR) & INPUT == 0 { found = m; break; }
        if found == NONE { found = m; }
    }
    let mut quit = NONE;
    if (found == NONE || found.get(ATTR) & INPUT != 0)
        && (wait || get || f.flag(PROGRAM) || accepts(f, 0, 18)) {
        quit = quit_for(q, t.get(0));
    }
    let mut paint = NONE;
    let mut timer = NONE;
    if quit == NONE && found == NONE {
        if wait || accepts(f, f.get(HWND), PAINT) && f.get(HWND) != u32::MAX {
            paint = dirty(q, t.get(0), if wait { 0 } else { f.get(HWND) });
        }
        if paint == NONE { timer = due_timer(q, f, t, !wait, false); }
    }
    let any = quit != NONE || found != NONE || paint != NONE || timer != NONE;
    if any && !wait && !f.flag(NO_ACCESS) {
        require!(f.grant(DATA, if q.get(WIDTH) == 8 { 48 } else { 28 }));
    }
    let now = f.wide(NOW);
    let slept = t.get(ASLEEP);
    observe(t, now);
    t.put(CHANGED, 0);
    t.put(ASLEEP, 0);
    f.answer(any as u32);
    if !any {
        if get || wait {
            f.put(REQUEST, SLEEP);
            f.set(DUE, next_due(q, now + 1));
        }
        return 0;
    }
    if wait { return 0; }
    let m = f.at(MESSAGE);
    if quit != NONE {
        m.put(MSG, 18);
        m.put(W, quit.get(QUIT_CODE));
        if remove { unquit(q, quit); }
    } else if found != NONE {
        m.take(found, M_SIZE);
        // Only the delivered copy loses unmatched high words, even on a non-removing peek.
        if m.get(W) != found.get(ORIGINAL_W) {
            m.put(ATTR, m.get(ATTR) & !CARRIED_W);
            m.put(W + 1, 0);
        }
        if m.get(L) != found.get(ORIGINAL_L) {
            m.put(ATTR, m.get(ATTR) & !CARRIED_L);
            m.put(L + 1, 0);
        }
        if remove {
            if m.get(ATTR) & INPUT != 0 { sync(q, t); }
            q.drop_row(POSTS, found, q.post(q.get(POSTS)), POST_SIZE);
            take_input(q, t, m);
        }
    } else if paint != NONE {
        m.put(H, paint.get(H));
        m.put(MSG, PAINT);
        m.put(STAMP, now as u32);
        if remove { paint.put(OWED, paint.get(OWED) & !INTERNAL); }
    } else {
        m.take(timer, M_SIZE);
        m.put(STAMP, now as u32);
        if remove {
            let late = now - timer.wide(DEADLINE);
            if late != 0 {
                let at = LATE + if slept == 0 { 0 } else { 5 };
                q.inc(at);
                q.set(at + 1, q.wide(at + 1).saturating_add(late));
                q.set(at + 3, q.wide(at + 3).max(late));
            }
            q.inc(TICKS);
            timer.set(DEADLINE, now + timer.get(PERIOD) as u64);
        }
    }
    if remove {
        if timer == NONE { q.inc(REMOVED); }
        if paint == NONE {
            q.put(HAS_LAST, 1);
            q.at(LATEST).take(m, M_SIZE);
        }
    }
    if f.flag(NO_ACCESS) {
        f.put(RESULT, 0);
        f.put(ERROR, 998);
    } else {
        write_msg(q, f, m);
        if get && m.get(MSG) == 18 { f.put(RESULT, 0); }
    }
    0
}

fn waiting(q: P, f: P, t: P) -> u32 {
    let id = t.get(0);
    let mut mask = if id != 0 && t.get(INBOX) != 0 { QS_SEND } else { 0 };
    for i in 0..q.get(POSTS) {
        let m = q.post(i);
        if belongs(m.get(OWNER), id) { mask |= class(m.get(MSG)); }
    }
    if quit_for(q, id) != NONE { mask |= QS_POST; }
    if dirty(q, id, 0) != NONE { mask |= QS_PAINT; }
    if due_timer(q, f, t, false, false) != NONE { mask |= QS_TIMER; }
    mask
}

fn status(q: P, f: P, t: P, op: u32) -> i32 {
    let mask = f.get(ARG);
    if op == NEWS || op == WAIT && !f.flag(AVAILABLE) {
        t.put(LOOK, 1);
    }
    let current = if op == NEWS || op == WAIT && !f.flag(AVAILABLE) {
        t.get(CHANGED) | if due_timer(q, f, t, false, true) != NONE { QS_TIMER } else { 0 }
    } else { waiting(q, f, t) };
    if op == STATUS {
        let synthetic = current & (QS_PAINT | QS_TIMER);
        let news = (t.get(CHANGED) | synthetic & !t.get(SYNTHETIC)) & current;
        t.put(CHANGED, t.get(CHANGED) & !mask);
        t.put(SYNTHETIC, (t.get(SYNTHETIC) & !mask) | synthetic & mask);
        observe(t, f.wide(NOW));
        f.answer((current & mask) << 16 | news & mask);
        f.put(DETAIL, current);
        f.put(DETAIL + 1, news);
    } else if op == INPUT_STATE {
        f.answer((current & 5 != 0) as u32);
    } else if op == WAIT {
        let total = f.get(EXTRA);
        let input = current & mask != 0;
        let poll = total != 0 && (!f.flag(WAIT_ALL) || input);
        let deadline = f.wide(AFTER);
        if poll && !f.flag(POLLED) {
            f.answer(0);
            f.put(REQUEST, POLL);
        } else if poll && f.get(KEY) != 258 {
            f.answer(f.get(KEY));
        } else if input && (!f.flag(WAIT_ALL) || total == 0) {
            f.answer(total);
        } else if f.wide(NOW) >= deadline {
            f.answer(258);
        } else {
            f.answer(0);
            f.put(REQUEST, SLEEP);
            f.set(DUE, deadline.min(next_due(q, f.wide(NOW) + 1)));
        }
    } else {
        f.answer(current);
    }
    0
}

const INTERNAL: u32 = 2;
const ERASE: u32 = 4;
const FRAME: u32 = 0x400;
const CLIP_CHILDREN: u32 = 0x02000000;
const TRANSPARENT: u32 = 0x20;

fn sane_rect(p: P) -> bool {
    p.signed(0) <= p.signed(2) && p.signed(1) <= p.signed(3)
        && p.signed(2) as i64 - p.signed(0) as i64 <= i32::MAX as i64
        && p.signed(3) as i64 - p.signed(1) as i64 <= i32::MAX as i64
}

fn valid_rows(q: P) -> bool {
    let mut quits = 0;
    for i in 0..q.get(THREADS) {
        let t = q.thread(i);
        if (t.get(0) == 0) != (i == 0) || (t.get(1) == 0) != (i == 0)
            || t.get(1) > q.get(SERIAL) || t.get(LOOK) > 1 || t.get(ASLEEP) > 1
            || t.get(SYNCED) > 1 || t.get(QUIT_RANK) > q.get(QUITS)
            || t.get(SYNTHETIC) & !(QS_PAINT | QS_TIMER) != 0 { return false; }
        quits += (t.get(QUIT_RANK) != 0) as u32;
    }
    if quits != q.get(QUITS) { return false; }
    for i in 0..q.get(TIMERS) {
        let m = q.timer(i);
        if m.get(MSG) != TIMER || m.get(PERIOD) < 10 || m.wide(DEADLINE) == NEVER {
            return false;
        }
    }
    for i in 0..q.get(DELAYS) {
        let d = q.delay(i);
        if d.get(1) == 0 || d.get(1) > q.get(SERIAL) || d.wide(2) == NEVER { return false; }
    }
    for i in 0..q.get(WINDOWS) {
        let w = q.win(i);
        if w.get(H) == 0 || w.get(N) > PIECES || w.get(OWED) & !(FRAME | INTERNAL | ERASE) != 0
            || !sane_rect(w.at(CLIENT)) || !sane_rect(w.at(OUTER))
            || w.get(N) == 0 && w.get(OWED) & ERASE != 0
            || w.get(H) == w.get(PARENT) { return false; }
        for j in 0..w.get(N) {
            let a = w.at(AREA + 4 * j);
            if a.signed(0) < 0 || a.signed(1) < 0 || a.signed(0) >= a.signed(2)
                || a.signed(1) >= a.signed(3) { return false; }
        }
    }
    true
}

fn put_window(q: P, f: P) -> i32 {
    let hwnd = f.get(HWND);
    let parent = f.get(TARGET);
    let mut w = q.window(hwnd);
    if hwnd == 0 || hwnd == u32::MAX || !sane_rect(f.at(WP)) || !sane_rect(f.at(TIME)) {
        return BAD_RANGE;
    }
    let mut ancestor = parent;
    let mut left = q.get(WINDOWS);
    while ancestor != 0 {
        if ancestor == hwnd || left == 0 { return BAD_RANGE; }
        let p = q.window(ancestor);
        if p == NONE { return BAD_RANGE; }
        ancestor = p.get(PARENT);
        left -= 1;
    }
    if w == NONE {
        if q.get(WINDOWS) == WINDOW_LIMIT { return NO_ROOM; }
        w = q.win(q.get(WINDOWS));
        w.put(H, hwnd);
        w.put(1, f.get(TID));
        q.inc(WINDOWS);
    } else if w.get(1) != f.get(TID) { return STALE; }
    w.put(PARENT, parent);
    w.put(STYLE, f.get(FLAGS) & (HIDDEN | FROZEN | DYING)
        | f.get(ARG) & CLIP_CHILDREN | f.get(EXTRA) & TRANSPARENT);
    w.at(CLIENT).take(f.at(WP), 8);
    f.answer(1);
    0
}

fn destroy(q: P, w: P) -> i32 {
    let hwnd = w.get(H);
    for i in 0..q.get(WINDOWS) {
        if q.win(i).get(PARENT) == hwnd { return BUSY; }
    }
    purge(q, hwnd);
    kill_all(q, hwnd);
    for i in (0..q.get(HOTS)).rev() {
        let hot = q.hot(i);
        if hot.get(0) == hwnd { q.drop_row(HOTS, hot, q.hot(q.get(HOTS)), 4); }
    }
    if q.get(LOCKED) == hwnd { q.put(LOCKED, 0); }
    q.drop_row(WINDOWS, w, q.win(q.get(WINDOWS)), WIN_SIZE);
    0
}

fn visible(q: P, mut w: P, skip: u32) -> bool {
    for _ in 0..q.get(WINDOWS) {
        if w == NONE || w.get(STYLE) & skip != 0 { return false; }
        if w.get(PARENT) == 0 { return true; }
        w = q.window(w.get(PARENT));
    }
    false
}

// Walk sibling order without a recursive stack. Transparent children follow the opaque group.
fn sibling(q: P, parent: u32, after: P, painting: bool) -> P {
    let groups = if painting && parent != 0 { 2 } else { 1 };
    let mut passed = after == NONE;
    for group in 0..groups {
        for i in 0..q.get(WINDOWS) {
            let w = q.win(i);
            if w.get(PARENT) != parent || groups == 2
                && (w.get(STYLE) & TRANSPARENT != 0) as u32 != group { continue; }
            if passed { return w; }
            passed = w == after;
        }
    }
    NONE
}

fn following(q: P, root: P, mut w: P, descend: bool, painting: bool) -> P {
    if descend {
        let child = sibling(q, w.get(H), NONE, painting);
        if child != NONE { return child; }
    }
    for _ in 0..q.get(WINDOWS) {
        if w == root || w == NONE { break; }
        let parent = w.get(PARENT);
        let next = sibling(q, parent, w, painting);
        if next != NONE { return next; }
        w = q.window(parent);
    }
    NONE
}

fn owes(w: P) -> bool { w.get(N) != 0 || w.get(OWED) & (FRAME | INTERNAL) != 0 }

fn candidate(q: P, w: P, id: u32, hwnd: u32) -> bool {
    owes(w) && (hwnd == 0 || w.get(H) == hwnd) && belongs(w.get(1), id)
        && visible(q, w, HIDDEN | DYING | FROZEN)
}

fn dirty(q: P, id: u32, hwnd: u32) -> P {
    let mut first = NONE;
    for i in 0..q.get(WINDOWS) {
        let w = q.win(i);
        if !candidate(q, w, id, hwnd) { continue; }
        if first != NONE {
            let mut visit = sibling(q, 0, NONE, true);
            for _ in 0..q.get(WINDOWS) {
                if visit == NONE { break; }
                if candidate(q, visit, id, hwnd) { return visit; }
                visit = following(q, NONE, visit, true, true);
            }
            break;
        }
        first = w;
    }
    first
}

fn rect(p: P, l: i32, t: i32, r: i32, b: i32) {
    p.put(0, l as u32);
    p.put(1, t as u32);
    p.put(2, r as u32);
    p.put(3, b as u32);
}

fn extend(p: P, a: P) {
    rect(p, p.signed(0).min(a.signed(0)), p.signed(1).min(a.signed(1)),
        p.signed(2).max(a.signed(2)), p.signed(3).max(a.signed(3)));
}

fn bounds(w: P, out: P) {
    if w.get(N) == 0 { out.clear(4); return; }
    out.take(w.at(AREA), 4);
    for i in 1..w.get(N) { extend(out, w.at(AREA + 4 * i)); }
}

fn push(q: P, n: u32, cut: u32, l: i32, t: i32, r: i32, b: i32) -> u32 {
    if l >= r || t >= b { return n; }
    let p = q.at(PIECE_WORK + 5 * n);
    rect(p, l, t, r, b);
    p.put(4, cut);
    n + 1
}

// At most three siblings per cut remain. Emit in gdi32/rects.js order even after many cuts.
fn less(q: P, mut count: u32, source: P, cuts: P, total: u32) -> u32 {
    let mut pending = push(q, 0, 0, source.signed(0), source.signed(1),
        source.signed(2), source.signed(3));
    while pending != 0 {
        pending -= 1;
        let a = q.at(PIECE_WORK + 5 * pending);
        let l = a.signed(0);
        let t = a.signed(1);
        let r = a.signed(2);
        let b = a.signed(3);
        let mut i = a.get(4);
        let mut split = false;
        while i < total {
            let hole = cuts.at(i * 4);
            i += 1;
            let x = l.max(hole.signed(0));
            let y = t.max(hole.signed(1));
            let right = r.min(hole.signed(2));
            let bottom = b.min(hole.signed(3));
            if x >= right || y >= bottom { continue; }
            pending = push(q, pending, i, l, bottom, r, b);
            pending = push(q, pending, i, right, y, r, bottom);
            pending = push(q, pending, i, l, y, x, bottom);
            pending = push(q, pending, i, l, t, r, y);
            split = true;
            break;
        }
        if split { continue; }
        if count < PIECES {
            q.at(WORK + 4 * count).take(a, 4);
            count += 1;
        } else {
            if count == PIECES {
                for j in 1..PIECES { extend(q.at(WORK), q.at(WORK + j * 4)); }
                count += 1;
            }
            extend(q.at(WORK), a);
        }
    }
    count
}

fn change_area(q: P, w: P, n: u32, add: bool) {
    let old = w.get(N);
    let area = w.at(AREA);
    let mut count = 0;
    if add {
        q.at(WORK).take(area, 4 * old);
        count = old;
        for i in 0..n {
            let a = q.at(CUTS + 4 * i);
            if count > PIECES { extend(q.at(WORK), a); }
            else { count = less(q, count, a, q.at(WORK), count); }
        }
    } else {
        for i in 0..old {
            count = less(q, count, area.at(4 * i), q.at(CUTS), n);
        }
    }
    if count > PIECES { count = 1; }
    area.take(q.at(WORK), count * 4);
    if count < old { area.at(count * 4).clear(4 * (old - count)); }
    w.put(N, count);
    if count == 0 { w.put(OWED, w.get(OWED) & INTERNAL); }
}

fn reaches(w: P, flags: u32) -> bool {
    flags & 64 == 0 && (flags & 128 != 0 || w.get(STYLE) & CLIP_CHILDREN == 0)
}

// Translate only after clipping in screen coordinates. Offset sums themselves can exceed LONG.
fn project(q: P, f: P, root: P, w: P, total: u32, whole: bool, add: bool) -> u32 {
    let client = root.at(CLIENT);
    let own = w.at(CLIENT);
    let ox = client.signed(0) as i64;
    let oy = client.signed(1) as i64;
    let mut count = 0;
    let mut frame = false;
    let mut over = false;
    for i in 0..total {
        let mut l = ox;
        let mut t = oy;
        let mut r = client.signed(2) as i64;
        let mut b = client.signed(3) as i64;
        if !whole {
            let a = f.data().at(i * 4);
            l += a.signed(0) as i64;
            t += a.signed(1) as i64;
            r = ox + a.signed(2) as i64;
            b = oy + a.signed(3) as i64;
            if !f.flag(REGION) {
                if l > r { core::mem::swap(&mut l, &mut r); }
                if t > b { core::mem::swap(&mut t, &mut b); }
            }
        }
        if l >= r || t >= b { continue; }
        if root != w {
            let mut at = q.window(w.get(PARENT));
            for _ in 0..q.get(WINDOWS) {
                if at == NONE || at == root && !add { break; }
                let p = at.at(CLIENT);
                l = l.max(p.signed(0) as i64);
                t = t.max(p.signed(1) as i64);
                r = r.min(p.signed(2) as i64);
                b = b.min(p.signed(3) as i64);
                if at == root { break; }
                at = q.window(at.get(PARENT));
            }
            let outer = w.at(OUTER);
            l = l.max(outer.signed(0) as i64);
            t = t.max(outer.signed(1) as i64);
            r = r.min(outer.signed(2) as i64);
            b = b.min(outer.signed(3) as i64);
            if l >= r || t >= b { continue; }
        }
        over = true;
        let x = own.signed(0) as i64;
        let y = own.signed(1) as i64;
        let right = own.signed(2) as i64;
        let bottom = own.signed(3) as i64;
        frame |= l < x || t < y || r > right || b > bottom;
        if add || root != w {
            l = l.max(x);
            t = t.max(y);
            r = r.min(right);
            b = b.min(bottom);
        }
        if l < r && t < b {
            rect(q.at(CUTS + 4 * count), (l - x) as i32, (t - y) as i32,
                (r - x) as i32, (b - y) as i32);
            count += 1;
        }
    }
    count | (frame as u32) << 16 | (over as u32) << 17
}

fn translated(q: P, dest: P, n: u32, x: i64, y: i64, l: i64, t: i64, r: i64, b: i64) -> u32 {
    let c = dest.at(CLIENT);
    let left = (l + x).max(c.signed(0) as i64);
    let top = (t + y).max(c.signed(1) as i64);
    let right = (r + x).min(c.signed(2) as i64);
    let bottom = (b + y).min(c.signed(3) as i64);
    if left >= right || top >= bottom { return n; }
    let dx = c.signed(0) as i64;
    let dy = c.signed(1) as i64;
    rect(q.at(CUTS + 4 * n), (left - dx) as i32, (top - dy) as i32,
        (right - dx) as i32, (bottom - dy) as i32);
    n + 1
}

fn overlap(q: P, w: P, dest: P, frame: bool) -> u32 {
    let c = w.at(CLIENT);
    let x = c.signed(0) as i64;
    let y = c.signed(1) as i64;
    let mut n = 0;
    for i in 0..w.get(N) {
        let a = w.at(AREA + 4 * i);
        n = translated(q, dest, n, x, y, a.signed(0) as i64, a.signed(1) as i64,
            a.signed(2) as i64, a.signed(3) as i64);
    }
    if frame {
        let outer = w.at(OUTER);
        let l = outer.signed(0) as i64;
        let t = outer.signed(1) as i64;
        let r = outer.signed(2) as i64;
        let b = outer.signed(3) as i64;
        let right = c.signed(2) as i64;
        let bottom = c.signed(3) as i64;
        n = translated(q, dest, n, 0, 0, l, t, r, y.min(b));
        n = translated(q, dest, n, 0, 0, l, t.max(y), x.min(r), bottom.min(b));
        n = translated(q, dest, n, 0, 0, right.max(l), t.max(y), r, bottom.min(b));
        n = translated(q, dest, n, 0, 0, l, bottom.max(t), r, b);
    }
    n
}

fn painted_over(q: P, w: P) {
    let parent = q.window(w.get(PARENT));
    if parent == NONE || parent.get(N) == 0 || parent.get(STYLE) & CLIP_CHILDREN != 0
        || w.get(STYLE) & TRANSPARENT != 0 { return; }
    let n = overlap(q, w, parent, w.get(OWED) & FRAME != 0);
    change_area(q, parent, n, false);
}

fn invalidate(q: P, f: P, w: P) {
    if !visible(q, w, HIDDEN) { return; }
    arrived(q, f, w.get(1), QS_PAINT);
    if w.get(PARENT) == 0 || w.get(N) == 0 { return; }
    // Transparent siblings above the changed window show its new pixels through them.
    for i in 0..q.get(WINDOWS) {
        let other = q.win(i);
        if other == w { break; }
        if other.get(PARENT) != w.get(PARENT) || other.get(STYLE) & TRANSPARENT == 0
            || !visible(q, other, HIDDEN) { continue; }
        let n = overlap(q, w, other, false);
        for j in 0..n {
            if less(q, 0, q.at(CUTS + j * 4), other.at(AREA), other.get(N)) != 0 {
                change_area(q, other, n, true);
                other.put(OWED, other.get(OWED) | ERASE);
                arrived(q, f, other.get(1), QS_PAINT);
                break;
            }
        }
    }
}

fn erase_now(w: P, f: P) {
    let owed = w.get(OWED);
    w.put(OWED, owed & INTERNAL);
    if owed & FRAME != 0 { f.emit(SEND, w.get(H), 0x85); }
    if owed & ERASE != 0 && w.get(N) != 0 { f.emit(ERASE_DC, w.get(H), 0x14); }
}

fn redraw(q: P, f: P, root: P) -> i32 {
    let flags = f.get(FLAGS);
    let add = flags & 1 != 0;
    let whole = !f.flag(REGION) && f.get(DATA + 2) == 0;
    let total = if f.flag(REGION) { f.get(ARG) } else { 1 };
    if total > PIECES { return NO_ROOM; }
    if !whole { require!(f.grant(DATA, total * 16)); }
    // Reserve all possible announcements before changing even the first child.
    let mut reserve = 0;
    let mut transparent = 0;
    for i in 0..q.get(WINDOWS) {
        if q.win(i).get(STYLE) & TRANSPARENT != 0 { transparent += 1; }
    }
    if add { reserve += 2 * (q.get(WINDOWS) + 1); }
    if flags & INTERNAL != 0 { reserve += 2 * q.get(WINDOWS); }
    reserve *= 1 + transparent;
    if flags & 0x300 != 0 { reserve += 2 * q.get(WINDOWS); }
    require!(f.grant(EVENTS, reserve * 12));
    f.answer(1);
    if add || flags & 8 != 0 {
        let mut w = root;
        for _ in 0..q.get(WINDOWS) {
            if w == NONE { break; }
            let shown = w == root || visible(q, w, HIDDEN);
            if shown {
                let projected = project(q, f, root, w, total, whole, add);
                let n = projected & 65535;
                let frame = projected & 65536 != 0;
                if add {
                    if w == root && flags & FRAME != 0 && (whole || frame) {
                        w.put(OWED, w.get(OWED) | FRAME);
                        invalidate(q, f, w);
                        // Sibling projection used the shared cut list.
                        if n != 0 && transparent != 0 {
                            project(q, f, root, w, total, whole, add);
                        }
                    }
                    if w != root && frame { w.put(OWED, w.get(OWED) | FRAME); }
                    if n != 0 {
                        change_area(q, w, n, true);
                        if w != root || flags & ERASE != 0 { w.put(OWED, w.get(OWED) | ERASE); }
                    }
                    if n != 0 || w != root && frame { invalidate(q, f, w); }
                } else if w == root && whole {
                    w.put(N, 0);
                    w.put(OWED, w.get(OWED) & INTERNAL);
                } else if w == root || projected >> 17 != 0 {
                    change_area(q, w, n, false);
                }
            }
            w = following(q, root, w, shown && reaches(w, flags), false);
        }
    }
    let children = reaches(root, flags);
    let mut w = root;
    for _ in 0..q.get(WINDOWS) {
        if w == NONE { break; }
        if flags & INTERNAL != 0 {
            w.put(OWED, w.get(OWED) | INTERNAL);
            invalidate(q, f, w);
        } else if flags & 16 != 0 { w.put(OWED, w.get(OWED) & !INTERNAL); }
        if flags & 32 != 0 { w.put(OWED, w.get(OWED) & !ERASE); }
        if flags & 0x800 != 0 { w.put(OWED, w.get(OWED) & !FRAME); }
        w = following(q, root, w, children, true);
    }
    if flags & 0x300 != 0 {
        let update = flags & 0x100 != 0;
        let mut w = root;
        for _ in 0..q.get(WINDOWS) {
            if w == NONE { break; }
            if update && owes(w) {
                w.put(OWED, w.get(OWED) & !INTERNAL);
                f.emit(SEND, w.get(H), PAINT);
                painted_over(q, w);
            } else if !update && visible(q, w, HIDDEN) {
                erase_now(w, f);
            }
            w = following(q, root, w, if update { flags & 128 != 0 } else { children }, true);
        }
    }
    0
}

// Normalized GDI bands for GetUpdateRgn. Count first so a short grant leaves no prefix.
fn next_span(w: P, y: i32, from: i32) -> u64 {
    let mut left = i32::MAX;
    let mut right = i32::MIN;
    for i in 0..w.get(N) {
        let a = w.at(AREA + 4 * i);
        if a.signed(1) <= y && y < a.signed(3) && a.signed(0) >= from && a.signed(0) < left {
            left = a.signed(0);
            right = a.signed(2);
        }
    }
    if right <= left { return NEVER; }
    loop {
        let was = right;
        for i in 0..w.get(N) {
            let a = w.at(AREA + 4 * i);
            if a.signed(1) <= y && y < a.signed(3) && a.signed(0) <= right {
                right = right.max(a.signed(2));
            }
        }
        if was == right { break; }
    }
    pair(left as u32, right as u32)
}

fn same_row(w: P, one: i32, two: i32) -> bool {
    let mut from = i32::MIN;
    loop {
        let a = next_span(w, one, from);
        if a != next_span(w, two, from) { return false; }
        if a == NEVER { return true; }
        from = (a >> 32) as i32;
    }
}

fn edge(w: P, y: i32) -> i32 {
    let mut next = i32::MAX;
    for i in 0..w.get(N) {
        let a = w.at(AREA + 4 * i);
        if a.signed(1) > y { next = next.min(a.signed(1)); }
        if a.signed(3) > y { next = next.min(a.signed(3)); }
    }
    next
}

fn bands(w: P, out: P) -> u32 {
    let mut count = 0;
    let mut y = i32::MIN;
    while y < i32::MAX {
        let mut bottom = edge(w, y);
        while bottom < i32::MAX && same_row(w, y, bottom) { bottom = edge(w, bottom); }
        let mut from = i32::MIN;
        loop {
            let span = next_span(w, y, from);
            if span == NEVER { break; }
            from = (span >> 32) as i32;
            if out != NONE { rect(out.at(4 * count), span as i32, y, from, bottom); }
            count += 1;
        }
        y = bottom;
    }
    count
}

fn painting(q: P, w: P, f: P, op: u32) -> i32 {
    if op == END_PAINT {
        if w.get(PAINTING) == f.get(WP) { w.put(PAINTING, 0); }
        f.answer(1);
        return 0;
    }
    let width = q.get(WIDTH);
    let size = if width == 4 { 64 } else { 72 };
    if op == FINISH {
        require!(f.grant(DATA, size));
        if w.get(PAINTING) != f.get(WP) || f.data().get(0) != f.get(WP) { return STALE; }
        if f.get(ARG) != 0 { f.data().put(width / 4, 0); }
        f.answer(f.get(WP));
        return 0;
    }
    let begin = op == BEGIN;
    let raw = op == RAW_RGN;
    let n = if op == UPDATE_RGN { bands(w, NONE) } else { w.get(N) };
    if begin {
        require!(f.grant(DATA, size + n * 16));
    } else if op == UPDATE_RECT {
        if f.get(DATA + 2) != 0 { require!(f.grant(DATA, 16)); }
    } else {
        require!(f.grant(DATA, n * 16));
    }
    let erase = begin && f.get(WP) != 0 || !begin && !raw && f.get(ARG) != 0;
    let owed = w.get(OWED);
    if erase {
        let sends = (owed & FRAME != 0) as u32 + (owed & ERASE != 0 && n != 0) as u32;
        require!(f.grant(EVENTS, 12 * sends));
    }
    f.answer(1);
    f.put(COUNT, n);
    f.put(DETAIL, owed);
    f.put(DETAIL + 1, w.get(PAINTING));
    bounds(w, f.at(BOX));
    if erase { erase_now(w, f); }
    let out = f.data();
    if begin {
        let dc = f.get(WP);
        out.put(0, dc);
        if width == 8 { out.put(1, 0); }
        let ps = out.at(width / 4);
        ps.put(0, (owed & ERASE != 0) as u32);
        ps.at(1).take(f.at(BOX), 4);
        ps.set(5, 0);
        if n != 0 { out.at(size / 4).take(w.at(AREA), 4 * n); }
        w.put(N, 0);
        w.put(OWED, 0);
        w.put(PAINTING, dc);
        f.put(RESULT, dc);
    } else if op == UPDATE_RECT {
        if out != NONE { out.take(f.at(BOX), 4); }
        f.put(RESULT, owes(w) as u32);
    } else {
        if raw {
            if n != 0 { out.take(w.at(AREA), 4 * n); }
        } else {
            bands(w, out);
        }
        f.put(RESULT, 1 + n.min(2));
    }
    0
}

fn execute(q: P, f: P, op: u32) -> i32 {
    if f.get(NOW + 1) > 0x1fffff { return BAD_RANGE; }
    if !valid_rows(q) { return BAD_LAYOUT; }
    let id = f.get(TID);
    let t = q.find(id);
    if op == JOIN {
        if t != NONE || id == 0 { return STALE; }
        if q.get(THREADS) == THREAD_LIMIT || q.get(SERIAL) == u32::MAX { return NO_ROOM; }
        let new = q.thread(q.get(THREADS));
        q.inc(THREADS);
        q.inc(SERIAL);
        new.put(0, id);
        new.put(1, q.get(SERIAL));
        f.answer(q.get(SERIAL));
        return 0;
    }
    if t == NONE || t.get(1) != f.get(TOKEN) { return STALE; }
    let hwnd = f.get(HWND);
    if op == END {
        require!(end_thread(q, t));
        f.answer(1);
    } else if op == WINDOW {
        return put_window(q, f);
    } else if op == LOCK_UPDATE {
        let ok = hwnd == 0 || q.get(LOCKED) == 0 && q.window(hwnd) != NONE;
        if ok { q.put(LOCKED, hwnd); }
        f.answer(ok as u32);
    } else if op == DESTROY || (REDRAW..=END_PAINT).contains(&op) {
        let w = q.window(hwnd);
        if w == NONE { f.answer(0); return 0; }
        if op == REDRAW { return redraw(q, f, w); }
        if op != DESTROY { return painting(q, w, f, op); }
        require!(destroy(q, w));
        f.answer(1);
    } else if op == PURGE {
        purge(q, hwnd);
        f.answer(1);
    } else if op == POST {
        return post(q, f);
    } else if op == QUIT {
        require!(f.grant(EVENTS, 24));
        if t.get(QUIT_RANK) == 0 {
            q.inc(QUITS);
            t.put(QUIT_RANK, q.get(QUITS));
        }
        t.put(QUIT_CODE, f.get(WP));
        f.answer(0);
        arrived(q, f, id, QS_POST);
    } else if op == LAST_MSG {
        f.answer(q.get(HAS_LAST));
        let m = q.at(LATEST);
        f.at(MESSAGE).take(m, M_SIZE);
        f.put(DETAIL, m.get(STAMP));
        f.put(DETAIL + 1, m.get(MX) & 65535 | m.get(MY) << 16);
    } else if op == STATS {
        f.answer(q.get(POSTS));
        f.put(COUNT, q.get(QUITS));
        f.set(DUE, next_due(q, 0));
        f.at(MESSAGE).take(q.at(LATE), 10);
        f.at(DETAIL).take(q.at(POSTED), 3);
        f.put(INFO, q.get(TIMERS));
        f.put(INFO + 1, q.get(HOTS));
        f.put(INFO + 2, q.get(DELAYS));
        f.put(INFO + 3, q.get(WINDOWS));
    } else if op == SLEPT {
        t.put(LOOK, 1);
        t.put(ASLEEP, 1);
        f.answer(1);
    } else if op == DIRTIED || op == SENT {
        let notify = op == DIRTIED || f.get(ARG) != 0;
        if notify { require!(f.grant(EVENTS, 24)); }
        f.answer(1);
        if op == SENT { t.put(INBOX, f.get(ARG)); }
        if notify { arrived(q, f, id, if op == SENT { QS_SEND } else { QS_PAINT }); }
    } else if op == GET || op == PEEK || op == WAIT_MESSAGE || op == WAIT
        || op == NEWS || op == STATUS || op == WAITING || op == INPUT_STATE {
        if op == GET && hwnd != 0 && hwnd != u32::MAX && q.window(hwnd) == NONE {
            f.answer(u32::MAX);
            f.put(ERROR, 1400);
            return 0;
        }
        if op == WAIT && f.get(EXTRA) > 64 { return BAD_RANGE; }
        if t.get(INBOX) != 0
            && (op == WAIT_MESSAGE || op == GET || op == PEEK && f.flag(PROGRAM)) {
            f.answer((op == WAIT_MESSAGE) as u32);
            if op != WAIT_MESSAGE { f.put(REQUEST, RECEIVE); }
            return 0;
        }
        let pending = delayed(q, f.wide(NOW));
        if pending != NONE {
            f.answer(0);
            f.put(REQUEST, MAKE_POST);
            f.set(DETAIL, pending.wide(0));
            return 0;
        }
        if op == GET || op == PEEK || op == WAIT_MESSAGE { return retrieve(q, f, t, op); }
        return status(q, f, t, op);
    } else if op == KILL_ALL {
        kill_all(q, hwnd);
        f.answer(1);
    } else if (SET_TIMER..=IS_PROC).contains(&op) || op == TIMER_INFO || op == DISPATCH {
        return timer_op(q, f, op);
    } else if op == NEXT || op == NEXT_AFTER {
        let after = if op == NEXT { 0 } else { f.wide(AFTER).saturating_add(1) };
        let due = next_due(q, after);
        f.answer((due != NEVER) as u32);
        f.set(DUE, due);
    } else if (LATER..=RELEASE_DROP).contains(&op) {
        return later(q, f, op);
    } else if op == HOT || op == UNHOT {
        return hot(q, f, op);
    } else if op == COMPOSE {
        let mut n = q.get(CHARS);
        if n == 16 {
            q.at(COMPOSED).take(q.at(COMPOSED + 2), 30);
            n -= 1;
        }
        q.set(COMPOSED + 2 * n, pair(f.get(WP) & 65535, f.get(LP)));
        q.put(CHARS, n + 1);
        f.answer(1);
    } else if op == TAKE_CHAR {
        let n = q.get(CHARS);
        f.answer(u32::MAX);
        for i in 0..n {
            let row = q.at(COMPOSED + 2 * i);
            if row.get(1) == f.get(LP) {
                f.put(RESULT, row.get(0));
                q.at(COMPOSED).take(row.at(2), (n - i - 1) * 2);
                q.put(CHARS, n - i - 1);
                break;
            }
        }
    } else if (LIVE_KEYS..=RESET_LIVE).contains(&op) || op == CODE_PAGE {
        return keyboard(q, t, f, op);
    } else {
        return UNSUPPORTED;
    }
    0
}
