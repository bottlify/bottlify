/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! SPIR-V shaders (GL_ARB_gl_spirv) as GLSL 4.60, which then compiles and links as any other.
//! An interface is by location, not by name: a uniform is `_l<location>`, a vertex input
//! `_a<location>`, a fragment output `_f<location>i<index>` (decision A230).
//!
//! What is taken is an entry of one block: constants, arithmetic on floats and vectors of them,
//! reads and writes of variables. Anything else fails with the shader's log.
use super::*;

/// The constants of a specialization by their numbers.
pub struct Constants<'a> {
    pub numbers: &'a [u32],
    pub values: &'a [u32],
}

pub struct Entry {
    function: u32,
    interface: Vec<u32>,
}

mod op {
    pub const ENTRY: u16 = 15;
    pub const MODE: u16 = 16;
    pub const FUNCTION: u16 = 54;
    pub const FUNCTION_END: u16 = 56;
    pub const VARIABLE: u16 = 59;
    pub const DECORATE: u16 = 71;
    pub const LABEL: u16 = 248;
    pub const RETURN: u16 = 253;
}

/// A module in this machine's order, None for one that is not whole: what runs is read only
/// when it is specialized.
pub fn read(words: &[u32]) -> Option<Vec<u32>> {
    const MAGIC: u32 = 0x0723_0203;
    let first = *words.first()?;
    if words.len() < 5 || first != MAGIC && first != MAGIC.swap_bytes() {
        return None;
    }
    let swapped = first != MAGIC;
    let own: Vec<u32> =
        words.iter().map(|&w| if swapped { w.swap_bytes() } else { w }).collect();
    let (mut at, mut function, mut block) = (5, false, false);
    while at < own.len() {
        let count = (own[at] >> 16) as usize;
        if count == 0 || count > own.len() - at {
            return None;
        }
        match own[at] as u16 {
            // Of debugging, imports, capabilities, modes and decorations: before a function's
            // first label too.
            0 | 2..=8 | 10 | 11 | 14..=17 | 71..=75 | 317 | 330..=332 => (),
            op::FUNCTION if !function => function = true,
            55 if function => (),
            op::FUNCTION_END if function => (function, block) = (false, false),
            op::LABEL if function => block = true,
            54..=56 | op::LABEL => return None,
            _ if function && !block => return None,
            _ => (),
        }
        at += count;
    }
    (!function).then_some(own)
}

fn instructions(words: &[u32]) -> impl Iterator<Item = (u16, &[u32])> {
    let mut rest = &words[5..];
    core::iter::from_fn(move || {
        let header = *rest.first()?;
        let (one, tail) = rest.split_at((header >> 16) as usize);
        rest = tail;
        Some((header as u16, &one[1..]))
    })
}

/// The entry point of a name and a stage, or the error its absence is.
pub fn entry(
    words: &[u32], name: &[u8], stage: Stage, constants: &Constants,
) -> Result<Entry, u32> {
    let model = if stage == Stage::Fragment { 4 } else { 0 };
    let mut error = VALUE;
    let mut found = None;
    for (code, args) in instructions(words) {
        if code != op::ENTRY || args.len() < 3 {
            continue;
        }
        let bytes = args[2..].iter().flat_map(|word| word.to_le_bytes());
        if !bytes.take_while(|&b| b != 0).eq(name.iter().copied()) {
            continue;
        }
        error = OP;
        if args[0] == model {
            let interface = args.get(3 + name.len() / 4..).unwrap_or_default().to_vec();
            found = Some(Entry { function: args[1], interface });
            break;
        }
    }
    let found = found.ok_or(error)?;
    let known = |number: u32| {
        instructions(words).any(|(code, args)| {
            matches!((code, args), (op::DECORATE, [id, 1, key]) if *key == number
                && instructions(words)
                    .any(|(kind, data)| matches!(kind, 48..=50) && data.get(1) == Some(id)))
        })
    };
    if constants.numbers.iter().all(|&number| known(number)) { Ok(found) } else { Err(VALUE) }
}

/// What an id of the module is.
#[derive(Clone)]
enum Item {
    /// Floats, by how many.
    Type(u32),
    Pointer(u32, u32),
    /// A variable's name, its type and storage class.
    Variable(String, u32, u32),
    /// An expression and its type.
    Value(String, u32),
}

const INPUT: u32 = 1;
const OUTPUT: u32 = 3;
const UNIFORM: u32 = 0;

fn type_name(size: u32) -> &'static str {
    ["", "float", "vec2", "vec3", "vec4"][size as usize]
}

/// The entry as the text of a shader.
pub fn source(
    words: &[u32], entry: &Entry, stage: Stage, constants: &Constants,
) -> Result<String, &'static str> {
    if instructions(words).any(|(code, args)| code == op::VARIABLE && args.get(2) == Some(&9)) {
        return Err("push constants are not OpenGL's");
    }
    lifted(words, entry, stage, constants).ok_or("an instruction or a form this does not take")
}

fn lifted(words: &[u32], entry: &Entry, stage: Stage, constants: &Constants) -> Option<String> {
    let mut items: Vec<(u32, Item)> = Vec::new();
    let mut decorations: Vec<(u32, u32, u32)> = Vec::new();
    let mut head = String::from("#version 460\n");
    let mut body = String::new();
    let (mut inside, mut chosen, mut block) = (false, false, false);
    let fragment = stage == Stage::Fragment;
    for (code, args) in instructions(words) {
        if code == op::FUNCTION {
            inside = true;
            chosen = *args.get(1)? == entry.function;
            continue;
        }
        if code == op::FUNCTION_END {
            inside = false;
            if chosen {
                return None; // No return before the end.
            }
            continue;
        }
        if inside && !chosen || matches!(code, 0 | 2..=8 | 317 | 330) {
            continue;
        }
        let get = |id: &u32| items.iter().find(|one| one.0 == *id).map(|one| one.1.clone());
        let ty = |id: &u32| if let Item::Type(n) = get(id)? { Some(n) } else { None };
        let value = |id: &u32| match get(id)? {
            Item::Value(text, n) => Some((text, n)),
            _ => None,
        };
        let decorated = |id: &u32, kind: u32| {
            decorations.iter().find(|one| one.0 == *id && one.1 == kind).map(|one| one.2)
        };
        let (id, item) = match (code, args) {
            (11 | 14 | op::ENTRY | 19 | 33, _) | (17, [1]) => continue,
            (op::MODE, [id, mode]) if *id != entry.function || *mode == 8 => continue,
            (op::DECORATE, [id, kind @ (1 | 11 | 30), n]) => {
                decorations.push((*id, *kind, *n));
                continue;
            }
            (22, [id, 32]) => (id, Item::Type(1)),
            (23, [id, scalar, n @ 2..=4]) if ty(scalar)? == 1 => (id, Item::Type(*n)),
            (32, [id, class, base]) => (id, Item::Pointer(*class, ty(base)?)),
            (43 | 50, [base, id, bits]) if ty(base)? == 1 => {
                let number = decorated(id, 1).filter(|_| code == 50);
                let at = number.and_then(|n| constants.numbers.iter().rposition(|&one| one == n));
                let bits = at.map_or(*bits, |at| constants.values[at]);
                if !f32::from_bits(bits).is_finite() {
                    return None;
                }
                (id, Item::Value(format!("uintBitsToFloat({bits}u)"), 1))
            }
            (44 | 51 | 80, [base, id, parts @ ..]) => {
                let n = ty(base)?;
                let parts = parts.iter().map(|part| value(part).filter(|one| one.1 == 1));
                let parts = parts.map(|one| Some(one?.0)).collect::<Option<Vec<_>>>()?;
                if parts.len() != n as usize {
                    return None;
                }
                (id, Item::Value(format!("{}({})", type_name(n), parts.join(", ")), n))
            }
            (op::VARIABLE, [pointer, id, class]) if !inside => {
                if matches!(*class, INPUT | OUTPUT) && !entry.interface.contains(id) {
                    continue;
                }
                let Item::Pointer(own, n) = get(pointer)? else { return None };
                if own != *class {
                    return None;
                }
                let place = decorated(id, 30);
                let name = match (*class, place) {
                    (OUTPUT, None) if !fragment && n == 4 && decorated(id, 11) == Some(0) => {
                        "gl_Position".into()
                    }
                    (class, Some(at)) => {
                        let (name, word) = match class {
                            UNIFORM => (format!("_l{at}"), "uniform"),
                            INPUT if !fragment => (format!("_a{at}"), "in"),
                            OUTPUT if fragment => (format!("_f{at}i0"), "out"),
                            _ => return None,
                        };
                        // A uniform's own location is not the linker's to give yet.
                        let layout = if word == "uniform" {
                            String::new()
                        } else {
                            format!("layout(location = {at}) ")
                        };
                        head += &format!("{layout}{word} {} {name};\n", type_name(n));
                        name
                    }
                    _ => return None,
                };
                (id, Item::Variable(name, n, *class))
            }
            (op::LABEL, [_]) if chosen && !block => {
                block = true;
                continue;
            }
            (61, [base, id, pointer]) if block => {
                let Item::Variable(name, n, class) = get(pointer)? else { return None };
                if ty(base)? != n || class == OUTPUT {
                    return None;
                }
                (id, Item::Value(name, n))
            }
            (129 | 131 | 133 | 136 | 142, [base, id, left, right]) if block => {
                let ((a, x), (b, y), n) = (value(left)?, value(right)?, ty(base)?);
                if x != n || y != if code == 142 { 1 } else { n } {
                    return None;
                }
                let sign = match code {
                    129 => '+',
                    131 => '-',
                    136 => '/',
                    _ => '*',
                };
                let name = format!("_v{id}");
                body += &format!("    {} {name} = {a} {sign} {b};\n", type_name(n));
                (id, Item::Value(name, n))
            }
            (62, [pointer, from]) if block => {
                let ((text, n), Item::Variable(name, size, OUTPUT)) = (value(from)?, get(pointer)?)
                else {
                    return None;
                };
                if n != size {
                    return None;
                }
                body += &format!("    {name} = {text};\n");
                continue;
            }
            (op::RETURN, []) if block => {
                return Some(format!("{head}void main() {{\n{body}}}\n"));
            }
            _ => return None,
        };
        if *id == 0 || get(id).is_some() {
            return None;
        }
        items.push((*id, item));
    }
    None
}
