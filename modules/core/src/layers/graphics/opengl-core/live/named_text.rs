/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a pipeline's text is made from, as a name another run or another build of ours finds it by
//! again (`webgpu/ready-pipelines.js`): the programs by hashes of their texts, and the words of the
//! state the translator reads, each by a number of its own that no build changes. The text is made of
//! a name in the state itself, its words lent to it for the one call: no second state is kept.
use super::*;
use alloc::{format, string::String, vec::Vec};
use core::sync::atomic::{AtomicU32, Ordering};

/// The numbers of what a name says: of single words, of the sizes of attributes, of the words of
/// fixed units, of the textures in the pipeline's slots, of samplers' units and of subroutines.
const SIZES: u32 = 30;
const FIXED_UNITS: u32 = 100;
const PLACES: u32 = FIXED_UNITS + 8 * 32;
const TEXTURES: u32 = 400;
pub const SAMPLERS: u32 = 1000;
pub const CHOICES: u32 = 2000;
const FLAGS_READ: u32 = FLAT | COLOR_SUM | ALPHA_TEST | fog::ON | VERT | FRAG;
/// The passes of a program's other stages, and texts that are no program's.
const OTHERS: u32 = raster::CAPTURES | raster::GEOMETRY | raster::CONTROL | raster::EVALUATION
    | raster::THROUGH | raster::TESSELLATED | raster::COMPUTES | raster::PIXELS | raster::FIXED
    | raster::COPY_PIXELS;

/// Where a word lies, by its number. One is never given another meaning: a list may be of an older
/// build.
fn place(number: u32) -> Option<usize> {
    Some(match number {
        0 => FLAGS,
        1 => ALPHA,
        2 => fog::MODE,
        3 => fog::SOURCE,
        4 => PIPE + 7,
        5 => PIPE,
        6 => PIPE + 4,
        7 => PIPE + 15,
        8..=13 => lighting::START + number as usize - 8,
        14..=17 => GENERATED + number as usize - 14,
        18 => generation::MASK,
        19 => framebuffer::OUTPUTS,
        20 => framebuffer::SLOTS,
        21 => framebuffer::FORMATS,
        22 => framebuffer::DRAW,
        23 => framebuffer::H,
        24 => HEIGHT,
        25 => raster::BITS,
        SIZES..46 => ATTR + (number - SIZES) as usize * 8 + 3,
        FIXED_UNITS..PLACES => UNITS + (number - FIXED_UNITS) as usize,
        _ => return None,
    })
}

/// What a word is with no program's doing: a name says it otherwise alone.
fn usual(number: u32) -> u32 {
    if !(FIXED_UNITS..PLACES).contains(&number) { return 0; }
    NEW_UNIT.get((number - FIXED_UNITS) as usize % 32).copied().unwrap_or(0)
}

/// A word as the text depends on it: the usual one where the translator does not look.
fn read(s: &State, number: u32, tall: bool) -> u32 {
    let Some(at) = place(number) else { return 0 };
    let word = s[at];
    let flags = s[FLAGS];
    let second = second_source(s);
    let wanted = match number {
        0 => return word & FLAGS_READ,
        1 => flags & ALPHA_TEST != 0,
        2 => flags & fog::ON != 0,
        3 => flags & (fog::ON | FRAG) != 0,
        5 => return if second { word & 1 << 16 } else { 0 },
        6 | 7 => second,
        9..=13 => lighting::active(s),
        15..=17 => return word & s[GENERATED],
        22 => return (word != 0) as u32,
        23 | 24 => tall,
        25 => return word & raster::TWO_SIDE,
        FIXED_UNITS..PLACES => {
            let (unit, at) = ((number - FIXED_UNITS) as usize / 32, (number - FIXED_UNITS) % 32);
            match at {
                2..=19 | 28 => s[PROGRAM_F] == 0 && s[UNITS + 32 * unit + 2] != 0,
                24..=27 => s[GENERATED] >> (4 * unit) & 15 != 0,
                _ => false,
            }
        }
        _ => true,
    };
    if wanted { word } else { usual(number) }
}

fn digits(mut value: u32, out: &mut String) {
    let from = out.len();
    loop {
        out.insert(from, b"0123456789abcdefghijklmnopqrstuvwxyz"[value as usize % 36] as char);
        value /= 36;
        if value == 0 { return; }
    }
}

/// The name of the text just made, '' for one of a kind that has none. `tall`: the window's height
/// is in it.
pub unsafe fn name(s: &State, slots: &[u32], tall: bool) -> String {
    let mut out = String::new();
    if s[PIPE + 7] & OTHERS != 0 { return out; }
    let Some(programs) = programs(s) else { return out };
    out.push('[');
    for one in programs { out.push_str(&format!("\"{one}\",")); }
    out.push('"');
    let mut first = true;
    let mut put = |number: u32, value: u32| {
        if value == 0 { return; }
        if !core::mem::take(&mut first) { out.push(','); }
        digits(number, &mut out);
        out.push('-');
        digits(value, &mut out);
    };
    for number in 0..PLACES { put(number, read(s, number, tall) ^ usual(number)); }
    for (k, &word) in slots[shader::TEXTURES_AT..][..shader::TEXTURES].iter().enumerate() {
        if word != 0 { put(texture(shader::unit_of(k, word), word), word >> 8 & texture::KEY_BITS); }
    }
    glsl::named_choices(s, &mut put);
    out.push_str("\"]");
    out
}

unsafe fn programs(s: &State) -> Option<Vec<String>> {
    if glsl::running(s) { return glsl::name_of(s).map(|one| alloc::vec![one]); }
    Some(assembly::names_of(s))
}

fn texture(unit: usize, word: u32) -> u32 {
    TEXTURES + ((unit as u32) << 5 | (shader::target(word) as u32) << 1
        | (word & shader::COMPARES != 0) as u32)
}

/// What a name says of the textures, while its text is made: those bound now are others.
static TOLD: AtomicU32 = AtomicU32::new(0);

/// `shader::key` of a texture a name says, None where none is being made into a text.
pub fn told(unit: usize, word: u32) -> Option<u32> {
    let all = unsafe { (TOLD.load(Ordering::Relaxed) as *const Vec<(u32, u32)>).as_ref()? };
    let number = texture(unit, word);
    Some(all.iter().find(|one| one.0 == number).map_or(0, |one| one.1))
}

/// A name as its programs and its numbers, None for what is none of ours.
fn parsed(name: &str) -> Option<(Vec<&str>, Vec<(u32, u32)>)> {
    let inner = name.strip_prefix("[\"")?.strip_suffix("\"]")?;
    let mut programs: Vec<&str> = inner.split("\",\"").collect();
    let words = programs.pop()?;
    let of = |text| u32::from_str_radix(text, 36).ok();
    let words = words.split(',').filter(|one| !one.is_empty())
        .map(|one| one.split_once('-').and_then(|(a, b)| Some((of(a)?, of(b)?))))
        .collect::<Option<Vec<_>>>()?;
    Some((programs, words))
}

/// The text of a name, as `shader::link` answers it, 0 where its programs are not there or it is no
/// name of ours. Everything lent is as it was after.
#[no_mangle]
pub unsafe extern "C" fn text_named(
    s: &mut State, name: *const u8, length: usize, slots: *mut u32,
) -> i32 {
    let Some((programs, words)) = core::str::from_utf8(core::slice::from_raw_parts(name, length)).ok()
        .and_then(parsed) else { return 0 };
    let kind = words.iter().find(|one| one.0 == 4).map_or(0, |one| one.1);
    if kind & OTHERS != 0 { return 0; }
    let was: Vec<u32> = (0..PLACES).map(|number| place(number).map_or(0, |at| s[at])).collect();
    let Some(lent) = assembly::lend(s, &programs).or_else(|| glsl::lend(s, &programs, &words))
        else { return 0 };
    for number in 0..PLACES {
        if let Some(at) = place(number) { s[at] = usual(number); }
    }
    for &(number, value) in &words {
        if let Some(at) = place(number) { s[at] = usual(number) ^ value; }
    }
    TOLD.store(&raw const words as u32, Ordering::Relaxed);
    let size = shader::link(s, slots);
    TOLD.store(0, Ordering::Relaxed);
    for (number, &word) in was.iter().enumerate() {
        if let Some(at) = place(number as u32) { s[at] = word; }
    }
    lent.back(s);
    size
}

/// What of the state names the programs in use, and of a program what a name says otherwise.
pub struct Lent {
    pub words: Vec<(usize, u32)>,
    pub program: Option<glsl::Was>,
}

impl Lent {
    /// Sets them, and answers what they were.
    pub fn set(s: &mut State, to: &[(usize, u32)]) -> Lent {
        let words = to.iter().map(|&(at, value)| (at, core::mem::replace(&mut s[at], value))).collect();
        Lent { words, program: None }
    }
    unsafe fn back(self, s: &mut State) {
        for (at, word) in self.words.into_iter().rev() { s[at] = word; }
        if let Some(one) = self.program { one.back(); }
    }
}

/// A program is there: names of it can be made into texts (`device.mjs`).
pub fn came(name: &str) {
    unsafe { emit(101, name.as_ptr().cast(), name.len() as u32, 0) };
}
