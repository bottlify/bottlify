/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! module - the wasm module around a region's functions (`ModuleBuilder` of
//! `wasm/encoder.js`): its types, the imports something calls, the code, the branch hints.

use crate::arena::{Arena, Vek, T};
use crate::body::{leb_length, Body, F64, I32};

/// The functions a region's module may import, `env`'s: a name and its type.
const IMPORTS: [(&str, u8); 20] = [
    ("rdtsc", 0), ("sin", 1), ("cos", 1), ("tan", 1), ("atan2", 2), ("exp2m1", 1), ("log2", 1),
    ("log1p", 1), ("libm", 3), ("materialise", REGION_TYPE), ("f80ToF64", 5), ("f64ToF80", 6),
    ("round", 7), ("codeHit", 8), ("f64ToBcd", 6), ("x87Invalid", 9), ("remainder", 10),
    ("spanHit", 11), ("windowHit", 12), ("frameEntry", 13),
];
const REGION_TYPE: u8 = 4;
const TYPES: [(&[u8], &[u8]); 14] = [
    (&[I32], &[]),
    (&[F64], &[F64]),
    (&[F64, F64], &[F64]),
    (&[I32, F64, F64], &[F64]),
    (&[I32; 6], &[I32]),
    (&[I32], &[F64]),
    (&[F64, I32], &[]),
    (&[F64, I32], &[F64]),
    (&[I32], &[I32]),
    (&[F64, F64, I32, I32], &[I32]),
    (&[F64, F64, I32], &[F64, I32]),
    (&[I32, I32], &[I32]),
    (&[I32; 4], &[I32]),
    (&[I32; 3], &[I32]),
];

#[derive(Clone, Copy)]
pub struct Function {
    /// Its locals, as the module declares them.
    pub declared: T<u8>,
    pub body: Body,
}

impl Function {
    /// Of a body whole but for its `end`, and the types of its locals past the parameters.
    pub fn of(arena: &mut Arena, locals: &[u8], mut body: Body) -> Self {
        body.byte(0x0b);
        let mut out = Body::over(arena.room(6 * locals.len() + 5));
        out.u32(locals.chunk_by(|a, b| a == b).count() as u32);
        for run in locals.chunk_by(|a, b| a == b) {
            out.u32(run.len() as u32).byte(run[0]);
        }
        Function { declared: out.bytes.part(0, out.size), body }
    }

    /// Moved down to `mark` with nothing else kept of what was taken since: the parts in the order
    /// they lie in, so that none is written over before it is moved.
    pub fn settle(&mut self, arena: &mut Arena, mark: usize) {
        let (size, hints, calls) = (self.body.size, self.body.hints.n, self.body.calls.n);
        arena.back_to(mark);
        self.body.bytes = arena.settle(self.body.bytes.part(0, size));
        self.body.hints.t = arena.settle(self.body.hints.t.part(0, hints));
        self.body.calls.t = arena.settle(self.body.calls.t.part(0, calls));
        self.declared = arena.settle(self.declared);
    }
}

/// The functions a module of its own has before the region's.
pub const IMPORTED: u32 = IMPORTS.len() as u32;

pub struct Module {
    /// A loop's copies, then the region.
    pub functions: Vek<Function>,
}

impl Module {
    pub fn new(arena: &mut Arena) -> Self {
        Module { functions: arena.list(2) }
    }

    /// Takes a function's code and its locals' types.
    pub fn function(&mut self, arena: &mut Arena, locals: &[u8], body: Body) {
        self.functions.push(Function::of(arena, locals, body));
    }

    /// The module's bytes, `region` exported.
    pub fn encode(&mut self, arena: &mut Arena, ram_pages: u32, region: u32) -> T<u8> {
        let code: usize = self.functions.items().iter()
            .map(|one| one.declared.len() + one.body.size + 8 * one.body.hints.n + 16).sum();
        let mut out = Body::over(arena.room(code + 2048));
        let mut section = Body::over(arena.room(code + 1024));
        out.raw(b"\0asm\x01\0\0\0");

        section.u32(TYPES.len() as u32);
        for (params, results) in TYPES {
            section.byte(0x60).u32(params.len() as u32).raw(params);
            section.u32(results.len() as u32).raw(results);
        }
        close(&mut out, &mut section, 1);

        let places = self.keep_called();
        let kept = places.iter().filter(|place| place.is_some()).count() as u32;
        section.u32(1 + kept);
        text(text(&mut section, "env"), "memory").byte(2).byte(0).u32(ram_pages);
        for (k, (name, kind)) in IMPORTS.into_iter().enumerate() {
            if places[k].is_some() {
                text(text(&mut section, "env"), name).byte(0).u32(kind as u32);
            }
        }
        close(&mut out, &mut section, 2);

        section.u32(self.functions.n as u32);
        self.functions.items().iter().for_each(|_| { section.u32(REGION_TYPE as u32); });
        close(&mut out, &mut section, 3);

        section.u32(1).raw(&[I32, 1, 0x41, 0, 0x0b]);
        close(&mut out, &mut section, 6);

        section.u32(2);
        text(&mut section, "entered").byte(3).u32(0);
        text(&mut section, "region").byte(0).u32(region - IMPORTS.len() as u32 + kept);
        close(&mut out, &mut section, 7);

        section.u32(0);
        close(&mut out, &mut section, 9);

        let hinted = self.functions.items().iter().filter(|one| one.body.hints.n > 0).count();
        if hinted > 0 {
            text(&mut section, "metadata.code.branch_hint").u32(hinted as u32);
            for (k, one) in self.functions.items().iter().enumerate() {
                if one.body.hints.n > 0 {
                    section.u32(kept + k as u32).u32(one.body.hints.n as u32);
                    for &at in one.body.hints.items() {
                        section.u32(one.declared.len() as u32 + at).byte(1).byte(0);
                    }
                }
            }
            close(&mut out, &mut section, 0);
        }

        let length = |one: &Function| (one.declared.len() + one.body.size) as u32;
        let bodies: usize = self.functions.items().iter()
            .map(|one| leb_length(length(one)) + length(one) as usize).sum();
        out.byte(10).u32((leb_length(self.functions.n as u32) + bodies) as u32);
        out.u32(self.functions.n as u32);
        for one in self.functions.items() {
            out.u32(length(one)).raw(one.declared.items());
            out.raw(&one.body.bytes.items()[..one.body.size]);
        }
        out.bytes.part(0, out.size)
    }

    /// Leaves out the imports nothing calls: each call's index is written over with the
    /// function's new one, in as many bytes. Answers the imports' new places.
    fn keep_called(&mut self) -> [Option<u32>; IMPORTS.len()] {
        let mut places = [None; IMPORTS.len()];
        for one in self.functions.items() {
            for &at in one.body.calls.items() {
                let (index, _) = read(&one.body.bytes, at);
                if (index as usize) < IMPORTS.len() {
                    places[index as usize] = Some(0);
                }
            }
        }
        let mut kept = 0;
        for place in places.iter_mut().flatten() {
            *place = kept;
            kept += 1;
        }
        for k in 0..self.functions.n {
            let mut body = self.functions[k].body;
            for c in 0..body.calls.n {
                let at = body.calls[c];
                let (index, bytes) = read(&body.bytes, at);
                let mut index = if (index as usize) < IMPORTS.len() {
                    places[index as usize].unwrap_or(0)
                } else {
                    index - IMPORTS.len() as u32 + kept
                };
                for k in 0..bytes {
                    let more = if k + 1 < bytes { 0x80 } else { 0 };
                    body.bytes[at + k] = index as u8 & 0x7f | more;
                    index >>= 7;
                }
            }
        }
        places
    }
}

pub fn read(bytes: &T<u8>, at: u32) -> (u32, u32) {
    let (mut value, mut k) = (0, 0);
    loop {
        let byte = bytes[at + k];
        value |= (byte as u32 & 0x7f) << (7 * k);
        k += 1;
        if byte < 0x80 {
            return (value, k);
        }
    }
}

pub fn text<'a>(b: &'a mut Body, text: &str) -> &'a mut Body {
    b.u32(text.len() as u32).raw(text.as_bytes())
}

/// Puts a section's content after its number and its length.
pub fn close(out: &mut Body, section: &mut Body, id: u8) {
    out.byte(id).u32(section.size as u32).raw(&section.bytes.items()[..section.size]);
    section.size = 0;
}
