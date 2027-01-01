/*
 * Copyright © 2027 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! A vertex format read out of a buffer's words by the shader itself, the components it lacks
//! filled as a vertex fetch fills them: (0, 0, 0, 1).
use alloc::format;
use alloc::string::String;
use alloc::vec::Vec;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Float,
    Uint,
    Sint,
    Unorm,
    Snorm,
    /// Floats with no sign: 11, 11 and 10 bits.
    Small,
    /// Three channels of ten bits and one of two.
    Tens,
}

pub struct Fetch {
    kind: Kind,
    bits: u32,
    count: u32,
    /// Red and blue change places.
    swapped: bool,
}

/// The nearest float to `n / (2^bits - 1)`, `n` a whole number of `bits` bits. A card may divide by
/// a rounded reciprocal, one unit off for half the bytes: the reciprocal is split, its first part
/// so short that its product is exact.
fn normalized(n: &str, bits: u32) -> String {
    let (high, low) = match bits {
        2 => ("0.33333325386047363", "7.947286206899662e-8"),
        7 => ("0.007874011993408203", "3.75462327895093e-9"),
        8 => ("0.0039215087890625", "5.983839201917363e-8"),
        10 => ("0.0009775161743164062", "9.322329574956711e-10"),
        15 => ("0.000030517578125", "9.31350996324909e-10"),
        16 => ("0.0000152587890625", "2.3283419636754843e-10"),
        31 => ("0", "4.656612873077393e-10"),
        _ => ("0", "2.3283064365386963e-10"),
    };
    format!("fma({n}, {high}, {n} * {low})")
}

fn word_bits(value: &str) -> String {
    format!("bitcast<u32>({value})")
}

/// Five bits of exponent biased by 15 over `mantissa` bits; exponent 31 is infinity or NaN,
/// exponent 0 a denormal.
fn small(word: &str, shift: u32, mantissa: u32) -> String {
    let e = format!("extractBits({word}, {}u, 5u)", shift + mantissa);
    let m = format!("extractBits({word}, {shift}u, {mantissa}u)");
    let placed = format!("({m} << {}u)", 23 - mantissa);
    let least = if mantissa == 6 { "9.5367431640625e-7" } else { "0.0000019073486328125" };
    format!("select(select((({e} + 112u) << 23u) | {placed}, 0x7f800000u | {placed}, \
        {e} == 31u), bitcast<u32>(f32({m}) * {least}), {e} == 0u)")
}

impl Fetch {
    /// By the name WebGPU has for the format; none for one this does not read.
    pub fn of(format: &str) -> Option<Self> {
        let special = |kind, count| Some(Self { kind, bits: 32, count, swapped: false });
        match format {
            "rg11b10ufloat" => return special(Kind::Small, 1),
            "unorm10-10-10-2" => return special(Kind::Tens, 1),
            _ => (),
        }
        let swapped = format == "unorm8x4-bgra";
        let format = if swapped { "unorm8x4" } else { format };
        let digits = format.find(|one: char| one.is_ascii_digit())?;
        let kind = match &format[..digits] {
            "float" => Kind::Float,
            "uint" => Kind::Uint,
            "sint" => Kind::Sint,
            "unorm" => Kind::Unorm,
            "snorm" => Kind::Snorm,
            _ => return None,
        };
        let (bits, count) = format[digits..].split_once('x').unwrap_or((&format[digits..], "1"));
        let bits = match bits {
            "8" => 8,
            "16" => 16,
            "32" => 32,
            _ => return None,
        };
        let count = match count.as_bytes() {
            [digit @ b'0'..=b'9'] => (digit - b'0') as u32,
            _ => return None,
        };
        Some(Self { kind, bits, count, swapped })
    }

    pub fn bytes(&self) -> u32 {
        self.bits * self.count / 8
    }

    /// The register made of the words that hold an element.
    pub fn register(&self, words: &[String]) -> String {
        let word = |at: u32| words.get(at as usize).map_or("", String::as_str);
        if self.kind == Kind::Small {
            let word = word(0);
            return format!("vec4<u32>({}, {}, {}, 0x3f800000u)", small(word, 0, 6),
                small(word, 11, 6), small(word, 22, 5));
        }
        if self.kind == Kind::Tens {
            let lanes: Vec<String> = [(0, 10), (10, 10), (20, 10), (30, 2)].iter()
                .map(|(shift, bits)| word_bits(&normalized(
                    &format!("f32(extractBits({}, {shift}u, {bits}u))", word(0)), *bits)))
                .collect();
            return format!("vec4<u32>({})", lanes.join(", "));
        }
        let bits = self.bits;
        let mut lanes: Vec<String> = (0..4).map(|lane| {
            if lane >= self.count {
                return String::from(match (lane, self.kind) {
                    (3, Kind::Uint | Kind::Sint) => "1u",
                    (3, _) => "0x3f800000u",
                    _ => "0u",
                });
            }
            let (word, shift) = (word(lane * bits / 32), lane * bits % 32);
            let (raw, signed) = if bits == 32 {
                (String::from(word), format!("bitcast<i32>({word})"))
            } else {
                (format!("extractBits({word}, {shift}u, {bits}u)"),
                    format!("extractBits(bitcast<i32>({word}), {shift}u, {bits}u)"))
            };
            match self.kind {
                Kind::Float if bits == 16 => word_bits(&format!("unpack2x16float({raw}).x")),
                Kind::Sint => word_bits(&signed),
                Kind::Unorm => word_bits(&normalized(&format!("f32({raw})"), bits)),
                Kind::Snorm => word_bits(&format!("max({}, -1.0)",
                    normalized(&format!("f32({signed})"), bits - 1))),
                _ => raw,
            }
        }).collect();
        if self.swapped {
            lanes.swap(0, 2);
        }
        format!("vec4<u32>({})", lanes.join(", "))
    }
}
