/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// A state block is an ordinary command list with a fixed set of destinations.
// COM keeps resource references, Rust captures the numeric fields here and
// replays the resulting packet using the same validation as the render ring.
use super::*;

fn registers(slot: u32, start: u32, count: u32, words: &mut [u32]) -> Checked<()> {
    let pixel = matches!(
        slot,
        SETPIXELSHADERCONSTANTF | SETPIXELSHADERCONSTANTI | SETPIXELSHADERCONSTANTB
    );
    let float = matches!(slot, SETVERTEXSHADERCONSTANTF | SETPIXELSHADERCONSTANTF);
    let boolean = matches!(slot, SETVERTEXSHADERCONSTANTB | SETPIXELSHADERCONSTANTB);
    let limit = if !float {
        16
    } else if pixel {
        224
    } else {
        stages::vertex_limit() as u32
    };
    let width = if boolean { 1 } else { 4 };
    if start > limit || count > limit - start || words.len() != count as usize * width {
        return Err(INVALID);
    }
    unsafe {
        let ptr = if float {
            stages::constant_words(pixel as u32)
        } else {
            stages::extra_constant_words(pixel as u32, boolean as u32)
        };
        // The SWVP extension is stored separately, including for a
        // single Set spanning both c255 and c256.
        let low = if float && !pixel {
            words.len().min(256usize.saturating_sub(start as usize) * width)
        } else {
            words.len()
        };
        if low != 0 {
            words[..low].copy_from_slice(core::slice::from_raw_parts(
                ptr.add(start as usize * width), low,
            ));
        }
        let high = words.len() - low;
        if high != 0 {
            let offset = (start as usize).saturating_sub(256) * width;
            words[low..].copy_from_slice(core::slice::from_raw_parts(
                stages::high_words().add(offset), high,
            ));
        }
    }
    Ok(())
}

fn capture(words: &mut [u32]) -> Checked<()> {
    let device = unsafe { &*addr_of!(DEVICE) };
    let mut at = 0;
    while at < words.len() {
        let slot = words[at];
        let bytes = *words.get(at + 1).ok_or(INVALID)? as usize;
        if bytes < 8 || bytes % 4 != 0 || bytes / 4 > words.len() - at {
            return Err(INVALID);
        }
        let next = at + bytes / 4;
        let args = &mut words[at + 2..next];
        let numeric = |table, index, state: u32| {
            let value = unsafe { numeric_state(table, index, state as usize) };
            if value < 0. {
                Err(INVALID)
            } else {
                Ok(value as u32)
            }
        };
        let fixed = |kind, index, out: &mut [u32]| {
            let data = unsafe { fixed::fixed_words(kind, index) };
            if data.is_null() {
                return Err(INVALID);
            }
            out.copy_from_slice(unsafe { core::slice::from_raw_parts(data, out.len()) });
            Ok(())
        };
        match (slot, args) {
            (SETRENDERSTATE, [state, v]) => *v = numeric(0, 0, *state)?,
            (SETSAMPLERSTATE, [sampler, state, v]) => *v = numeric(1, *sampler, *state)?,
            (SETTEXTURESTAGESTATE, [stage, state, v]) => *v = numeric(2, *stage, *state)?,
            (SETSTREAMSOURCEFREQ, [stream, v]) => {
                *v = *device.frequency.get(*stream as usize).ok_or(INVALID)?
            }
            (SETVIEWPORT, [_, v @ ..]) if v.len() == 6 => v.copy_from_slice(&device.view),
            (SETSCISSORRECT, [_, v @ ..]) if v.len() == 4 => v.copy_from_slice(&device.scissor),
            (SETTRANSFORM, [id, _, v @ ..]) if v.len() == 16 => fixed(0, *id, v)?,
            (SETCLIPPLANE, [id, _, v @ ..]) if v.len() == 4 => fixed(1, *id, v)?,
            (SETMATERIAL, [_, v @ ..]) if v.len() == 17 => fixed(2, 0, v)?,
            // One there is none of is what enabling it would make.
            (SETLIGHT, [id, _, v @ ..]) if v.len() == 26 => {
                if fixed(3, *id, v).is_err() {
                    v.copy_from_slice(&fixed::LIGHT[..26]);
                }
            }
            (LIGHTENABLE, [id, v]) => {
                let ptr = unsafe { fixed::fixed_words(3, *id) };
                *v = if ptr.is_null() {
                    0
                } else {
                    unsafe { *ptr.add(26) }
                };
            }
            (
                SETVERTEXSHADERCONSTANTF
                | SETPIXELSHADERCONSTANTF
                | SETVERTEXSHADERCONSTANTI
                | SETPIXELSHADERCONSTANTI
                | SETVERTEXSHADERCONSTANTB
                | SETPIXELSHADERCONSTANTB,
                [start, _, count, bits @ ..],
            ) => registers(slot, *start, *count, bits)?,
            // The COM record already contains these values and references.
            (
                SETTEXTURE | SETSTREAMSOURCE | SETINDICES | SETVERTEXDECLARATION | SETFVF
                | SETVERTEXSHADER | SETPIXELSHADER,
                _,
            ) => (),
            _ => return Err(INVALID),
        }
        at = next;
    }
    Ok(())
}

#[no_mangle]
pub unsafe extern "C" fn capture_block(bytes: usize) -> i32 {
    if bytes > capacity() || bytes % 4 != 0 || DEVICE.size[0] == 0 {
        return INVALID;
    }
    capture(&mut (&mut *addr_of_mut!(WORD_ARENA))[..bytes / 4]).map_or_else(|e| e, |_| 0)
}

/// A list of commands as it is written, each with nothing but its keys: `capture` fills it.
struct List<'a> {
    words: &'a mut [u32],
    at: usize,
}
impl List<'_> {
    fn add(&mut self, slot: u32, keys: &[u32], after: usize) -> Checked<()> {
        let end = self.at + 2 + keys.len() + after;
        let to = self.words.get_mut(self.at..end).ok_or(INVALID)?;
        to.fill(0);
        to[0] = slot;
        to[1] = (end - self.at) as u32 * 4;
        to[2..2 + keys.len()].copy_from_slice(keys);
        self.at = end;
        Ok(())
    }
}

fn of_kind(kind: u32, words: &mut [u32]) -> Checked<usize> {
    let (render, stages, samplers) = match kind {
        1 => (ALL_RENDER, ALL_STAGES, ALL_SAMPLERS),
        2 => (PIXELSTATE_RENDER, PIXELSTATE_STAGES, PIXELSTATE_SAMPLERS),
        3 => (VERTEXSTATE_RENDER, VERTEXSTATE_STAGES, VERTEXSTATE_SAMPLERS),
        _ => return Err(INVALID),
    };
    let mut list = List { words, at: 0 };
    for &state in render {
        list.add(SETRENDERSTATE, &[state, 0], 0)?;
    }
    for &key in stages {
        list.add(SETTEXTURESTAGESTATE, &[key >> 8, key & 255, 0], 0)?;
    }
    for &key in samplers {
        list.add(SETSAMPLERSTATE, &[key >> 8, key & 255, 0], 0)?;
    }
    if kind != 2 {
        let floats = self::stages::vertex_limit() as u32;
        list.add(SETVERTEXSHADERCONSTANTF, &[0, 0, floats], floats as usize * 4)?;
        list.add(SETVERTEXSHADERCONSTANTI, &[0, 0, 16], 64)?;
        list.add(SETVERTEXSHADERCONSTANTB, &[0, 0, 16], 16)?;
        for index in keys_of(1) {
            list.add(SETLIGHT, &[*index, 0], 26)?;
            list.add(LIGHTENABLE, &[*index, 0], 0)?;
        }
    }
    if kind != 3 {
        list.add(SETPIXELSHADERCONSTANTF, &[0, 0, 224], 224 * 4)?;
        list.add(SETPIXELSHADERCONSTANTI, &[0, 0, 16], 64)?;
        list.add(SETPIXELSHADERCONSTANTB, &[0, 0, 16], 16)?;
    }
    if kind == 1 {
        list.add(SETMATERIAL, &[0], 17)?;
        list.add(SETVIEWPORT, &[0], 6)?;
        list.add(SETSCISSORRECT, &[0], 4)?;
        for plane in 0..fixed::PLANES {
            list.add(SETCLIPPLANE, &[plane as u32, 0], 4)?;
        }
        for id in keys_of(0) {
            list.add(SETTRANSFORM, &[*id, 0], 16)?;
        }
    }
    let end = list.at;
    capture(&mut words[..end])?;
    Ok(end)
}

/// The matrices or the lights there are, by what names them.
fn keys_of(lights: u32) -> &'static [u32] {
    unsafe { core::slice::from_raw_parts(fixed::fixed_keys(lights), fixed::fixed_count(lights)) }
}

/// Writes the values of a predefined kind of block where commands are read from, each by the
/// command that sets it: how many bytes, or the refusal.
#[no_mangle]
pub unsafe extern "C" fn kind_block(kind: u32) -> i32 {
    if DEVICE.size[0] == 0 {
        return INVALID;
    }
    let most = capacity() / 4;
    of_kind(kind, &mut (&mut *addr_of_mut!(WORD_ARENA))[..most])
        .map_or_else(|e| e, |words| words as i32 * 4)
}
