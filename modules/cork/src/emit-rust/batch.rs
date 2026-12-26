/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! batch - the module of a batch of regions (`prepareModule` and `finishModule` of
//! `emit/module.js`, `ModuleBuilder` of `wasm/encoder.js`), made in a room of its own: each
//! function is written once, where it lies in the module's code, and what goes before them all is
//! put there at the end. A function comes from the region emitted last, or as another module had
//! it: its bytes, and where in them it calls and hints.

use crate::arena::{place, Arena, Vek, T};
use crate::body::{leb_length, Body, F64, I32, I64};
use crate::config::{self, Config};
use crate::module::{close, read, text, Function};
use crate::transfer;
use crate::ANSWER;

/// What a module is told beside its regions' configuration, in the order `emit-rust-module.js`
/// writes it.
pub const WORDS: usize = 7;

/// Where the functions begin: past the room of the record's header (`RECORD_ROOM`) and most
/// modules' own sections.
const HEAD: usize = 4096;
const RECORD_ROOM: usize = 128;
/// A function's record: the next one's place, its type, where its bytes begin, how many, how many
/// of them its declarations are (0 where the bytes say them), its job, the entry's address, what
/// it is, and how many hints and calls follow.
const RECORD: usize = 10;
const NEXT: u32 = 0;
const TYPE: u32 = 1;
const AT: u32 = 2;
const LENGTH: u32 = 3;
const DECLARED: u32 = 4;
const JOB: u32 = 5;
const ENTRY: u32 = 6;
const WHAT: u32 = 7;
const HINTS: u32 = 8;
const CALLS: u32 = 9;
/// What a function is to its job, 0 till that is said.
const OWN: u32 = 1;
const COPIES: u32 = 2;
const NOBODY: u32 = u32::MAX;

type Signature = (&'static [u8], &'static [u8]);
const REGION: Signature = (&[I32; 6], &[I32]);
/// The same where the process's range, its last, is a memory64's.
const WIDE_REGION: Signature = (&[I32, I32, I32, I32, I32, I64], &[I32]);
/// Long mode's, its registers and its record's operands quadwords.
const LONG_REGION: Signature = (&[I32, I32, I64, I64, I64, I64], &[I32]);
const LONG_MATERIALISE: Signature = (&[I32, I64, I64, I64, I32, I32], &[I32]);
/// By name, the helpers a guest's address is given to whole in a space past 4 GiB.
const OF_SPACE: [(&str, Signature); 4] = [("codeHit", (&[I64], &[I32])),
    ("spanHit", (&[I64, I64], &[I32])), ("windowHit", (&[I64, I32, I32, I32], &[I32])),
    ("frameEntry", (&[I64, I32, I32], &[I32]))];
/// And those a memory64's place is given to.
const OF_MEMORY64: [(&str, Signature); 5] = [("f80ToF64", (&[I64], &[F64])),
    ("f64ToF80", (&[F64, I64], &[])), ("f64ToBcd", (&[F64, I64], &[])),
    ("x87Invalid", (&[F64, F64, I64, I32], &[I32])),
    ("frameEntry", (&[I64, I32, I64], &[I64]))];
/// The last one's in a process of 32 bits, whose addresses are of its 4 GiB.
const SHORT_FRAME_ENTRY: Signature = (&[I32, I32, I64], &[I64]);
const TIER: Signature = (&[I32], &[I32]);
const CHECK: Signature = (&[I32, I32, I32, I32, I32, I64], &[]);
const UNARY: Signature = (&[F64], &[F64]);
/// The functions every module may import of `env` past its port's, in order, and the word of the
/// configuration each one's index goes to.
const IMPORTS: [(&str, Signature, usize); 20] = [
    ("rdtsc", (&[I32], &[]), 37), ("sin", UNARY, 28), ("cos", UNARY, 29), ("tan", UNARY, 30),
    ("atan2", (&[F64, F64], &[F64]), 31), ("exp2m1", UNARY, 32), ("log2", UNARY, 33),
    ("log1p", UNARY, 34), ("libm", (&[I32, F64, F64], &[F64]), 43),
    ("materialise", REGION, 11), ("f80ToF64", (&[I32], &[F64]), 23),
    ("f64ToF80", (&[F64, I32], &[]), 24), ("round", (&[F64, I32], &[F64]), 26),
    ("codeHit", (&[I32], &[I32]), 12), ("f64ToBcd", (&[F64, I32], &[]), 25),
    ("x87Invalid", (&[F64, F64, I32, I32], &[I32]), 44),
    ("remainder", (&[F64, F64, I32], &[F64, I32]), 27), ("spanHit", (&[I32, I32], &[I32]), 13),
    ("windowHit", (&[I32; 4], &[I32]), 14), ("frameEntry", (&[I32; 3], &[I32]), 39),
];
const IMPORTS_MOST: usize = IMPORTS.len() + 2;
/// Words of the configuration this module's own things have their indices in.
const STATE_GLOBAL: usize = 9;
const TABLES_GLOBAL: usize = 10;
const TRANSFER: usize = 15;
const GUEST_CALL: usize = 16;
const FIRST: usize = 17;
const ENTERED: usize = 19;
const SAMPLED_CALL: usize = 20;
const TRAP: usize = 36;
const CHECK_HOOK: usize = 41;
const CHECK_CALLER: usize = 42;

/// What a module is, beside what its regions are emitted under.
#[derive(Clone, Copy)]
pub struct Shape {
    shared_memory: bool,
    /// Its regions transfer through the entry hash.
    pub hashed: bool,
    trap: bool,
    pub check: bool,
    pub resume: bool,
    pub call_return: bool,
    pub profile: bool,
    pub cross_tail_calls: bool,
    /// Its memory's bounds in pages, the most `NOBODY` where none is said.
    least: u32,
    most: u32,
    /// How many places of the host's table its jobs are given, or 0.
    pub place: u32,
    /// A copies' function of so many bytes is exported, to be compiled ahead of its first call.
    first_call: u32,
    pub hash: u32,
    pub hash_shift: u32,
    pub region_type: u32,
    pub tier_type: u32,
    pub resume_index: u32,
    /// The global that says where the host placed it; its arms, crossings and where they went
    /// follow.
    pub base: u32,
}

/// The most the head of a module and the functions of its own take, its regions' parts and arms
/// apart.
const OWN_MOST: usize = 16 << 10;

struct Types {
    list: Vek<Signature>,
}

impl Types {
    fn of(&mut self, signature: Signature) -> u32 {
        let held = self.list.items().iter().position(|&one| one == signature);
        held.unwrap_or_else(|| self.list.push(signature)) as u32
    }
}

pub struct Batch {
    cfg: Config,
    pub shape: Shape,
    types: [Option<Signature>; IMPORTS_MOST],
    /// By imported function, its name and type.
    imports: [(&'static str, u32); IMPORTS_MOST],
    imported: u32,
    /// How many functions of its own go before the regions'.
    own: u32,
    count: u32,
    hints: u32,
    room: Room,
    /// Its records' first and last, and the one before the last.
    first: u32,
    last: u32,
    before: u32,
}

/// The module's bytes from one end, the functions' records from the other: a record's place is
/// how far before the end it lies, so that the room can grow.
#[derive(Clone, Copy)]
struct Room {
    at: *mut u8,
    bytes: usize,
    used: usize,
    records: usize,
}

impl Room {
    fn word(&self, record: u32, k: u32) -> &'static mut u32 {
        debug_assert!(record as usize <= self.records);
        unsafe { &mut *(self.at.add(self.bytes - record as usize + 4 * k as usize) as *mut u32) }
    }

    fn words(&self, record: u32, from: u32, count: u32) -> T<u32> {
        T::over(self.word(record, from), count as usize)
    }

    fn part(&self, from: usize, count: usize) -> T<u8> {
        T::over(unsafe { self.at.add(from) }, count)
    }

}

impl Batch {
    /// Begins the module `told` says in the `bytes` at `at`, and writes the indices of what it
    /// imports and has of its own into the configuration its regions are emitted under.
    pub fn begin(at: *mut u8, bytes: usize, told: &[u32; WORDS], words: &mut [u32; config::WORDS],
        arena: &mut Arena) -> Batch
    {
        let flag = |bit: u32| told[0] >> bit & 1 != 0;
        let mut shape = Shape {
            shared_memory: flag(0), hashed: flag(1), trap: flag(2), check: flag(3),
            resume: flag(4), call_return: flag(5), profile: flag(6), cross_tail_calls: flag(7),
            least: told[1], most: told[2], place: told[3], first_call: told[4], hash: told[5],
            hash_shift: told[6], region_type: 0, tier_type: 0, resume_index: 0, base: 0,
        };
        let layout = Config::of(words);
        let mut types = Types { list: arena.list(IMPORTS_MOST) };
        let mut imports = [("", 0); IMPORTS_MOST];
        let mut imported = 0;
        let mut import = |types: &mut Types, name, signature| {
            imports[imported as usize] = (name, types.of(signature));
            imported += 1;
            imported - 1
        };
        words[TRAP] = if shape.trap { import(&mut types, "trap", TIER) } else { NOBODY };
        let long = layout.width.bits == 64;
        let region = if long { LONG_REGION } else if layout.memory64 { WIDE_REGION } else { REGION };
        for (name, signature, word) in IMPORTS {
            let of_memory64 = OF_MEMORY64.iter().find(|one| one.0 == name && layout.memory64);
            let of_space = OF_SPACE.iter().find(|one| one.0 == name && layout.space_bits > 32);
            if name == "materialise" {
                // A region's type comes before its helpers'.
                types.of(region);
            }
            let signature = if name == "materialise" && long {
                LONG_MATERIALISE
            } else if name == "frameEntry" && layout.memory64 && layout.space_bits <= 32 {
                SHORT_FRAME_ENTRY
            } else {
                of_memory64.or(of_space).map_or(signature, |one| one.1)
            };
            words[word] = import(&mut types, name, signature);
        }
        shape.region_type = types.of(region);
        words[CHECK_HOOK] = if shape.check { import(&mut types, "checkTransfer", CHECK) } else { 0 };
        shape.tier_type = types.of(TIER);
        let mut globals = layout.placed as u32;
        for word in [STATE_GLOBAL, TABLES_GLOBAL] {
            words[word] = if layout.shared { globals } else { 0 };
            globals += layout.shared as u32;
        }
        words[ENTERED] = globals;
        globals += 1;
        words[CHECK_CALLER] = if shape.check { globals } else { 0 };
        shape.base = globals + shape.check as u32;
        let mut next = imported;
        let mut own = |has: bool| {
            next += has as u32;
            if has { next - 1 } else { 0 }
        };
        words[TRANSFER] = own(shape.hashed);
        shape.resume_index = own(shape.resume);
        words[GUEST_CALL] = own(shape.call_return);
        words[SAMPLED_CALL] = own(shape.call_return && shape.profile);
        words[FIRST] = next;
        let mut kept = [None; IMPORTS_MOST];
        types.list.items().iter().enumerate().for_each(|(k, &one)| kept[k] = Some(one));
        Batch {
            cfg: Config::of(words), shape, types: kept, imports, imported, own: next - imported,
            count: 0, hints: 0, room: Room { at, bytes: bytes & !3, used: HEAD, records: 0 },
            first: 0, last: 0, before: 0,
        }
    }

    /// The room is the longer `bytes` at `at` now: where it was, or elsewhere.
    pub fn grow(&mut self, at: *mut u8, bytes: usize) {
        let (from, bytes) = (self.room, bytes & !3);
        let records = from.part(from.bytes - from.records, from.records);
        (self.room.at, self.room.bytes) = (at, bytes);
        if at != from.at {
            self.room.part(0, from.used).put(0, from.part(0, from.used));
        }
        self.room.part(bytes - from.records, from.records).put(0, records);
    }

    /// How many bytes the room is short of for so many functions more, of `bytes` in all and records
    /// of `words`, and for the module's end after them: one that was never short ends in its room.
    /// `usize::MAX` where the arena, whole, does not hold what the end is laid out in.
    pub fn short(&self, arena: &Arena, functions: usize, bytes: usize, words: usize, hints: usize)
        -> usize
    {
        let room = &self.room;
        let end = OWN_MOST + 24 * self.shape.place as usize + 64 * (self.count as usize + functions)
            + 7 * (self.hints as usize + hints);
        if 4 * end > arena.bytes {
            return usize::MAX;
        }
        (room.used + bytes + 5 * functions + room.records + 4 * words + end)
            .saturating_sub(room.bytes)
    }

    /// The index the next function gets.
    pub fn next(&self) -> u32 {
        self.imported + self.own + self.count
    }

    /// One more function of `length` bytes, its length before it, and its record: its index.
    pub fn put(&mut self, kind: u32, length: usize, hints: usize, calls: usize) -> u32 {
        let before = leb_length(length as u32);
        self.room.records += 4 * (RECORD + hints + calls);
        let record = self.room.records as u32;
        if self.last != 0 {
            *self.room.word(self.last, NEXT) = record;
        } else {
            self.first = record;
        }
        self.before = self.last;
        self.last = record;
        Body::over(self.room.part(self.room.used, before)).u32(length as u32);
        let at = self.room.used + before;
        self.room.used = at + length;
        for (k, value) in [0, kind, at as u32, length as u32, 0, NOBODY, 0, 0, hints as u32,
            calls as u32].into_iter().enumerate()
        {
            *self.room.word(record, k as u32) = value;
        }
        self.count += 1;
        self.hints += hints as u32;
        self.next() - 1
    }

    /// Where the function put in last lies: its bytes, by how far into the room, its hints, counted from its first byte,
    /// and where in it the functions it calls are written.
    pub fn places(&self) -> [u32; 3] {
        let record = self.last;
        [*self.room.word(record, AT),
            self.hints_of(record).address(), self.calls_of(record).address()]
    }

    fn hints_of(&self, record: u32) -> T<u32> {
        self.room.words(record, RECORD as u32, *self.room.word(record, HINTS))
    }

    fn calls_of(&self, record: u32) -> T<u32> {
        self.room.words(record, RECORD as u32 + *self.room.word(record, HINTS),
            *self.room.word(record, CALLS))
    }

    /// Puts in the functions of the region emitted last (`emit_formed`), in the order of the
    /// indices they call each other by: the first one's index.
    pub fn add(&mut self, out: &[u32; ANSWER]) -> u32 {
        let count = out[14] as usize;
        let told = |k: usize| &out[16 + 8 * k..24 + 8 * k];
        // Under the hash the region's own goes before its copies.
        let order = if count == 2 && self.shape.hashed { [1, 0] } else { [0, 1] };
        let first = self.next();
        for one in order[..count].iter().map(|&k| told(k)) {
            let (declared, calls) = (one[1], one[7] & !RANGED);
            self.put(self.shape.region_type, (declared + one[3]) as usize, one[5] as usize,
                calls as usize);
            let record = self.last;
            *self.room.word(record, DECLARED) = declared;
            let mut to = self.room.part(*self.room.word(record, AT) as usize,
                (declared + one[3]) as usize);
            to.put(0, T::over(place(one[0]), declared as usize));
            to.put(declared as usize, T::over(place(one[2]), one[3] as usize));
            for (mut list, from) in [(self.hints_of(record), one[4]),
                (self.calls_of(record), one[6])]
            {
                list.put(0, T::over(place(from), list.len()));
                list.items_mut().iter_mut().for_each(|at| *at += declared);
            }
        }
        first
    }

    /// `short` for the functions of the region emitted last.
    pub fn short_of(&self, arena: &Arena, out: &[u32; ANSWER]) -> usize {
        let count = out[14] as usize;
        let (mut bytes, mut words, mut hints) = (0, 0, 0);
        for k in 0..count {
            let one = &out[16 + 8 * k..24 + 8 * k];
            bytes += (one[1] + one[3]) as usize;
            words += RECORD + (one[5] + (one[7] & !RANGED)) as usize;
            hints += one[5] as usize;
        }
        self.short(arena, count, bytes, words, hints)
    }

    /// Says whose the last functions are: a job's, of the region at `entry`, `two` of them with
    /// its copies', the first its own or the other. Answers their codes' lengths, the copies' 0
    /// where it has none.
    pub fn region(&self, job: u32, entry: u32, two: bool, own_first: bool) -> [u32; 2] {
        let mut lengths = [0; 2];
        for (record, first) in [(self.before, true), (self.last, false)] {
            if first && !two {
                continue;
            }
            let own = !two || first == own_first;
            *self.room.word(record, JOB) = job;
            *self.room.word(record, ENTRY) = entry;
            *self.room.word(record, WHAT) = if own { OWN } else { COPIES };
            lengths[!own as usize] = self.code_length(record);
        }
        lengths
    }

    fn code_length(&self, record: u32) -> u32 {
        *self.room.word(record, LENGTH) - *self.room.word(record, DECLARED)
    }

    fn records(&self) -> impl Iterator<Item = u32> + use<> {
        let room = self.room;
        let mut record = self.first;
        core::iter::from_fn(move || {
            let one = record;
            (one != 0).then(|| {
                record = *room.word(one, NEXT);
                one
            })
        })
    }

    // --- The end.

    /// The module whole, `jobs` of them asked for: how far into the room it lies and how long it is, a record's
    /// header's room before it; or how much longer the room has to be.
    pub fn end(&mut self, arena: &mut Arena, jobs: u32) -> Result<[u32; 2], usize> {
        let mut arms: T<u32> = arena.table(jobs as usize, 0);
        let mut index = self.imported + self.own;
        for record in self.records() {
            if *self.room.word(record, WHAT) == OWN {
                arms[*self.room.word(record, JOB)] = index;
            }
            index += 1;
        }
        let placed = if self.shape.place > 0 { arms.items() } else { &[] };
        let own = transfer::functions(arena, &self.cfg, &self.shape, placed);
        let places = self.kept(own.items());
        let names = self.names(arena, places[self.imported as usize]);
        let own_bytes: usize = own.items().iter()
            .map(|one| one.declared.len() + one.body.size + 5).sum();
        let most = 4096 + own_bytes + 32 * self.count as usize + 7 * self.hints as usize;
        let mut head = Body::over(arena.room(most));
        // What is written after, `names` among it, is made before a byte of the room changes: one
        // too small is grown and asked again.
        let after = names.size;
        let needs = HEAD.max(RECORD_ROOM + most) - HEAD + after;
        if self.room.used + needs + self.room.records > self.room.bytes {
            return Err(self.room.used + needs + self.room.records - self.room.bytes);
        }
        let mut section = Body::over(arena.room(most));
        self.write_over(own.items(), &places);
        self.head(&mut head, &mut section, own.items(), &places);
        let mut from = HEAD;
        if RECORD_ROOM + head.size > HEAD {
            let code = self.room.part(HEAD, self.room.used - HEAD);
            from = RECORD_ROOM + head.size;
            self.room.part(from, code.len()).put(0, code);
            self.room.used += from - HEAD;
        }
        self.room.part(from - head.size, head.size).put(0, head.bytes.part(0, head.size));
        self.room.part(self.room.used, names.size).put(0, names.bytes.part(0, names.size));
        let bytes = self.room.used + names.size - (from - head.size);
        Ok([(from - head.size) as u32, bytes as u32])
    }

    /// Every list of calls, with the bytes it is of.
    fn calls(&self, own: &[Function], mut each: impl FnMut(T<u8>, T<u32>)) {
        for one in own {
            each(one.body.bytes, one.body.calls.t.part(0, one.body.calls.n));
        }
        for record in self.records() {
            let (at, length) = (*self.room.word(record, AT), *self.room.word(record, LENGTH));
            each(self.room.part(at as usize, length as usize), self.calls_of(record));
        }
    }

    /// Where each imported function goes, `NOBODY` for one nothing calls, and past them how many
    /// stay: an engine makes a stub for each import of each module.
    fn kept(&self, own: &[Function]) -> [u32; IMPORTS_MOST + 1] {
        let mut places = [NOBODY; IMPORTS_MOST + 1];
        self.calls(own, |bytes, calls| for &at in calls.items() {
            let (index, _) = read(&bytes, at);
            if index < self.imported {
                places[index as usize] = 0;
            }
        });
        let mut kept = 0;
        for place in places.iter_mut().filter(|place| **place != NOBODY) {
            *place = kept;
            kept += 1;
        }
        places[self.imported as usize] = kept;
        places
    }

    /// Writes each function called as the module without the others has it, in as many bytes as
    /// it took, so that no function moves.
    fn write_over(&self, own: &[Function], places: &[u32; IMPORTS_MOST + 1]) {
        self.calls(own, |mut bytes, calls| for &at in calls.items() {
            let (index, width) = read(&bytes, at);
            let mut index = if index < self.imported { places[index as usize] }
                else { index - self.imported + places[self.imported as usize] };
            for k in 0..width {
                bytes[at + k] = index as u8 & 0x7f | if k + 1 < width { 0x80 } else { 0 };
                index >>= 7;
            }
        });
    }

    /// All that goes before the regions' functions: the sections, and the module's own.
    fn head(&self, out: &mut Body, section: &mut Body, own: &[Function],
        places: &[u32; IMPORTS_MOST + 1])
    {
        let kept = places[self.imported as usize];
        let placed = |index: u32| index - self.imported + kept;
        out.raw(b"\0asm\x01\0\0\0");
        let types = self.types.iter().flatten();
        section.u32(types.clone().count() as u32);
        for (params, results) in types {
            section.byte(0x60).u32(params.len() as u32).raw(params);
            section.u32(results.len() as u32).raw(results);
        }
        close(out, section, 1);
        self.imports(section, places);
        close(out, section, 2);
        section.u32(own.len() as u32 + self.count);
        for (k, _) in own.iter().enumerate() {
            let tier = self.shape.resume && k == 1;
            section.u32(if tier { self.shape.tier_type } else { self.shape.region_type });
        }
        self.records().for_each(|record| { section.u32(*self.room.word(record, TYPE)); });
        close(out, section, 3);
        self.globals(section);
        close(out, section, 6);
        self.exports(section, &placed);
        close(out, section, 7);
        section.u32(0);
        close(out, section, 9);
        self.hinted(section, own, &placed);
        if section.size > 0 {
            close(out, section, 0);
        }
        if own.len() as u32 + self.count == 0 {
            return;
        }
        let length = |one: &Function| (one.declared.len() + one.body.size) as u32;
        let count = own.len() as u32 + self.count;
        let owns: usize = own.iter().map(|one| leb_length(length(one)) + length(one) as usize).sum();
        out.byte(10).u32((leb_length(count) + owns + self.room.used - HEAD) as u32).u32(count);
        for one in own {
            out.u32(length(one)).raw(one.declared.items());
            out.raw(&one.body.bytes.items()[..one.body.size]);
        }
    }

    fn imports(&self, b: &mut Body, places: &[u32; IMPORTS_MOST + 1]) {
        let (cfg, shape) = (&self.cfg, &self.shape);
        let globals = cfg.placed as u32 + 2 * cfg.shared as u32;
        b.u32(1 + globals + shape.hashed as u32 + places[self.imported as usize]);
        let bounded = shape.most != NOBODY;
        text(text(b, "env"), "memory").byte(2)
            .byte(bounded as u8 | (shape.shared_memory as u8) << 1 | (cfg.memory64 as u8) << 2)
            .u32(shape.least);
        if bounded {
            b.u32(shape.most);
        }
        for (name, has) in [("rangeAt", cfg.placed), ("stateBase", cfg.shared),
            ("tablesBase", cfg.shared)]
        {
            if has {
                let wide = name == "rangeAt" && cfg.memory64;
                text(text(b, "env"), name).byte(3).byte(if wide { I64 } else { I32 }).byte(0);
            }
        }
        if shape.hashed {
            text(text(b, "env"), "table").byte(1).byte(0x70).byte(0).u32(0);
        }
        for (k, &(name, kind)) in self.imports[..self.imported as usize].iter().enumerate() {
            if places[k] != NOBODY {
                text(text(b, "env"), name).byte(0).u32(kind);
            }
        }
    }

    fn globals(&self, b: &mut Body) {
        let placed = self.shape.place > 0;
        b.u32(1 + self.shape.check as u32 + 4 * placed as u32);
        let mut global = |mutable: bool, value: i32| {
            b.byte(I32).byte(mutable as u8).byte(0x41).s32(value).byte(0x0b);
        };
        global(true, 0);
        if self.shape.check {
            global(true, 0);
        }
        if placed {
            // The base starts where no table index less it lands among the arms.
            global(true, i32::MIN);
            global(false, self.shape.place as i32);
            global(true, 0);
            global(true, -1);
        }
    }

    /// Whether a function of copies is exported.
    fn exported(&self, record: u32) -> bool {
        *self.room.word(record, WHAT) == COPIES && self.code_length(record) >= self.shape.first_call
    }

    fn exports(&self, b: &mut Body, placed: &dyn Fn(u32) -> u32) {
        let arms = self.shape.place > 0;
        let regions = self.records().filter(|&record| *self.room.word(record, WHAT) == OWN
            || self.exported(record)).count() as u32;
        b.u32(1 + 4 * arms as u32 + regions);
        text(b, "entered").byte(3).u32(self.cfg.entered);
        if arms {
            for (k, name) in ["base", "arms", "crossings", "crossedTo"].into_iter().enumerate() {
                text(b, name).byte(3).u32(self.shape.base + k as u32);
            }
        }
        // A job's own before its copies', whichever was put in first.
        let mut index = self.imported + self.own;
        let mut waits = None;
        for record in self.records() {
            let what = *self.room.word(record, WHAT);
            let job = *self.room.word(record, JOB);
            if what == OWN {
                exported_as(b, job, false).byte(0).u32(placed(index));
                if let Some((of, copies)) = waits.take_if(|(of, _)| *of == job) {
                    exported_as(b, of, true).byte(0).u32(placed(copies));
                }
            } else if self.exported(record) {
                let after = *self.room.word(record, NEXT);
                let before_own = after != 0 && *self.room.word(after, JOB) == job;
                if before_own {
                    waits = Some((job, index));
                } else {
                    exported_as(b, job, true).byte(0).u32(placed(index));
                }
            }
            index += 1;
        }
    }

    fn hinted(&self, b: &mut Body, own: &[Function], placed: &dyn Fn(u32) -> u32) {
        let records = || self.records().filter(|&record| *self.room.word(record, HINTS) > 0);
        let count = own.iter().filter(|one| one.body.hints.n > 0).count() + records().count();
        if count == 0 {
            return;
        }
        text(b, "metadata.code.branch_hint").u32(count as u32);
        for (k, one) in own.iter().enumerate().filter(|(_, one)| one.body.hints.n > 0) {
            b.u32(placed(self.imported + k as u32)).u32(one.body.hints.n as u32);
            for &at in one.body.hints.items() {
                b.u32(one.declared.len() as u32 + at).byte(1).byte(0);
            }
        }
        for (k, record) in self.records().enumerate() {
            let hints = self.hints_of(record);
            if hints.len() > 0 {
                b.u32(placed(self.imported + self.own + k as u32)).u32(hints.len() as u32);
                hints.items().iter().for_each(|&at| { b.u32(at).byte(1).byte(0); });
            }
        }
    }

    /// The regions' functions named by their addresses, for a browser's profile.
    fn names(&self, arena: &mut Arena, kept: u32) -> Body {
        let count = self.records().filter(|&record| *self.room.word(record, WHAT) != 0).count();
        let mut out = Body::over(arena.room(32 * count + 32));
        if count == 0 {
            return out;
        }
        let mut map = Body::over(arena.room(32 * count + 16));
        map.u32(count as u32);
        for (k, record) in self.records().enumerate() {
            let what = *self.room.word(record, WHAT);
            if what == 0 {
                continue;
            }
            let copies = what == COPIES;
            map.u32(kept + self.own + k as u32).u32(if copies { 16 } else { 9 }).byte(b'r');
            let entry = *self.room.word(record, ENTRY);
            for digit in (0..8).rev().map(|k| entry >> (4 * k) & 15) {
                map.byte(b"0123456789abcdef"[digit as usize]);
            }
            if copies {
                map.raw(b"-copies");
            }
        }
        let length = map.size as u32;
        out.byte(0).u32(5 + 1 + leb_length(length) as u32 + length);
        text(&mut out, "name").byte(1).u32(length).raw(&map.bytes.items()[..map.size]);
        out
    }
}

/// A body reads where the process's range lies: the last bit of its calls' count.
const RANGED: u32 = 1 << 31;

/// `r` and the job's number, its copies' after that (`copiesOf`).
fn exported_as(b: &mut Body, job: u32, copies: bool) -> &mut Body {
    let digits = job.checked_ilog10().unwrap_or(0) + 1;
    b.u32(1 + digits + if copies { 7 } else { 0 }).byte(b'r');
    (0..digits).rev().for_each(|k| { b.byte(b'0' + (job / 10u32.pow(k) % 10) as u8); });
    if copies {
        b.raw(b"-copies");
    }
    b
}
