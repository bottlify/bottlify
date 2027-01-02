/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

use super::*;

// Slots common to the devices are generated from their COM tables. These
// operations have no single version 9 slot.
// Only direct calls can hand over two independent pointers. Keep the payload
// aligned like a standalone UP so it can use the full input arena.
const DIRECT7: u32 = 0x10004;
const MISSING: u32 = u32::MAX;
const DRAWPRIMITIVEVB: u32 = 0x10000;
const DRAWINDEXEDPRIMITIVEVB: u32 = 0x10001;
const APPLYSTATEBLOCK: u32 = 0x10002;
const CAPTURESTATEBLOCK: u32 = 0x10003;
include!("legacy-codes.rs");

#[no_mangle]
pub unsafe extern "C" fn legacy_normals() {
    DEVICE.world_normals = true;
    (*addr_of_mut!(NUMERIC)).render[NORMALIZENORMALS as usize] = 1;
}

#[no_mangle]
pub extern "C" fn legacy_stride(fvf: u32) -> u32 {
    declarations::from_fvf(fvf).map_or(0, |(_, bytes)| bytes)
}

/// Makes the device one of version 7 or 8, and answers the stamp of its command table.
#[no_mangle]
pub unsafe extern "C" fn open_legacy(api: u32) -> u32 {
    translate::BY_REGISTER = api == 8;
    match api {
        7 => STAMP7,
        8 => STAMP8,
        _ => 0,
    }
}

#[no_mangle]
pub unsafe extern "C" fn replay_legacy(api: u32, bytes: usize, count: usize) -> i32 {
    if !matches!(api, 7 | 8) || count > MAX_IDS || bytes > capacity()
        || bytes % 4 != 0 || DEVICE.size[0] == 0
    {
        return INVALID;
    }
    run_parts(bytes / 4, Some(&(&*addr_of!(IDS))[..count]), 0, api, LEAVES_OUT)
}

#[no_mangle]
pub unsafe extern "C" fn save_legacy(kind: u32, key: u32, words: usize) -> i32 {
    if words > capacity() / 4 || key == 0 || !matches!(kind, 1 | 2) {
        return INVALID;
    }
    let data = core::slice::from_raw_parts(input(), words);
    (*addr_of_mut!(BUFFERS)).save(kind, key, data).map_or_else(|e| e, |_| 0)
}

/// The primitives `n` vertices or indices make: none of too few, which draws nothing. Whether such a
/// call is refused its device has answered already.
fn primitives(kind: u32, n: u32) -> Checked<u32> {
    Ok(match kind {
        1 => n,
        2 => n / 2,
        3 => n.saturating_sub(1),
        4 => n / 3,
        5 | 6 => n.saturating_sub(2),
        _ => return Err(INVALID),
    })
}

pub fn sampler(kind: u32) -> Option<u32> {
    Some(match kind {
        13 | 14 => kind - 12,
        25 => 3,
        15..=21 => kind - 11,
        _ => return None,
    })
}

impl Batch<'_> {
    // All formats enter the same transaction. Only the small headers differ.
    // Inline matrices, constants and vertex bytes stay in the original arena.
    pub fn legacy(&mut self, api: u32, raw: u32, a: &[u32], at: usize, calls: i32,
        refs: usize, changes: &mut Option<&mut com::Changes>) -> Checked<()> {
        if api == 7 && raw == DIRECT7 && at == 0 && a.len() + 2 == self.base {
            let [kind, fvf, n, indices, ..] = a else { return Err(INVALID) };
            self.issue(SETFVF, &[*fvf], at, calls, 0, refs, &mut None)?;
            let width = self.state.fvf_width;
            let indexed = *indices != 0;
            let count = primitives(*kind, if indexed { *indices } else { *n })?;
            if count == 0 {
                return Ok(());
            }
            let args = if indexed {
                [*kind, 0, *n, count, 1, 101, 1, width]
            } else {
                [*kind, count, 1, width, 0, 0, 0, 0]
            };
            let data = a.get(if indexed { 8.. } else { 4.. }).ok_or(INVALID)?;
            return self.geometry_data(&args, 2, indexed, 0, false, data);
        }
        let table = if api == 7 { &V7 } else { &V8 };
        let slot = *table.get(raw as usize).ok_or(INVALID)?;
        self.adapt(api, slot, a, at, calls, refs, changes)
    }
    fn adapt(&mut self, api: u32, slot: u32, a: &[u32], at: usize, calls: i32,
        refs: usize, changes: &mut Option<&mut com::Changes>) -> Checked<()> {
        macro_rules! issue {
            ($slot:expr, $args:expr) => {
                self.issue($slot, $args, at, calls, 0, refs, changes)
            };
        }
        match (slot, a) {
            (MISSING, _) => Err(INVALID),
            (SETSTREAMSOURCE, [i, id, step]) => issue!(slot, &[*i, *id, 0, *step]),
            (SETINDICES, [id, base]) => {
                self.state.index_base = *base;
                issue!(slot, &[*id])?;
                if let Some(com) = changes {
                    com.legacy_index(*base);
                }
                Ok(())
            }
            // Reject a truncated UP before a missing binding can turn it into a skipped draw.
            (DRAWPRIMITIVEUP, [kind, count, _, stride, data @ ..]) => {
                let (_, vertices) = shape(*kind, *count as usize)?;
                if vertices.checked_mul(*stride as usize) != Some(data.len() * 4) {
                    return Err(INVALID);
                }
                issue!(slot, a)
            }
            (DRAWINDEXEDPRIMITIVE, [kind, min, reach, start, n]) => {
                issue!(slot, &[*kind, self.state.index_base, *min, *reach, *start, *n])
            }
            (SETVERTEXSHADER | SETPIXELSHADER, [handle]) => {
                let ids = self.ids.take();
                self.shader(slot, *handle)?;
                self.ids = ids;
                if let Some(com) = changes {
                    com.legacy_shader(slot, *handle)?;
                }
                Ok(())
            }
            (SETTEXTURESTAGESTATE, [stage, kind, value]) => {
                if api == 7 && *kind == 12 {
                    issue!(SETSAMPLERSTATE, &[*stage, 1, *value])?;
                    return issue!(SETSAMPLERSTATE, &[*stage, 2, *value]);
                }
                if let Some(key) = sampler(*kind) {
                    let stored = match (api, key, *value) {
                        (7, 5, 5) => 3,
                        (7, 5, 3 | 4) => value + 1,
                        (7, 7, _) => value.wrapping_sub(1),
                        _ => *value,
                    };
                    issue!(SETSAMPLERSTATE, &[*stage, key, stored])
                } else {
                    issue!(slot, a)
                }
            }
            (SETRENDERSTATE, [47, v]) => {
                self.numeric.render[47] = *v;
                let bias = -0.000005f32 * (v & 255) as f32;
                issue!(slot, &[DEPTHBIAS, bias.to_bits()])
            }
            (SETRENDERSTATE, [rs, _]) if VALID_RS.get(*rs as usize) != Some(&true) => {
                if *rs >= N_RS as u32 { return Err(INVALID) }
                if api == 7 && *rs == 41 {
                    self.uniform = None;
                }
                crate::unread(*rs, a[1]);
                self.numeric.render[*rs as usize] = a[1];
                Ok(())
            }
            (SETTRANSFORM, [key, _, ..]) if api == 7 && a.len() == 18 => {
                let mut m = [0; 18];
                m.copy_from_slice(a);
                m[0] = match *key { 1 => 256, 4..=6 => key + 253, _ => *key };
                issue!(slot, &m)
            }
            (SETRENDERTARGET, [color, depth]) => {
                issue!(slot, &[0, *color])?;
                if let Some(com) = changes {
                    com.legacy_depth((refs - self.ids.map_or(0, |ids| ids.len())) as u32);
                }
                issue!(SETDEPTHSTENCILSURFACE, &[*depth])
            }
            (STRETCHRECT, [source, _, 0, destination, _]) => {
                issue!(slot, &[*source, 0, *destination, 0, 0])
            }
            (DRAWPRIMITIVE, [kind, fvf, _, n, _, data @ ..]) if api == 7 => {
                issue!(SETFVF, &[*fvf])?;
                let count = primitives(*kind, *n)?;
                if count == 0 {
                    return Ok(());
                }
                let width = self.state.fvf_width;
                let args = [*kind, count, 1, width];
                self.drawn(|b| b.geometry_data(&args, at + 3, false, 0, false, data))
            }
            (DRAWPRIMITIVEVB | DRAWINDEXEDPRIMITIVEVB, _) => {
                let (&id, tail) = self.ids.and_then(|ids| ids.split_first()).ok_or(INVALID)?;
                self.ids = Some(tail);
                let vb = self.buffers.bind(id, false)?;
                let fvf = self.buffers.bound(vb)?.fvf;
                issue!(SETFVF, &[fvf])?;
                self.state.vb = vb;
                self.state.stride = self.state.fvf_width;
                self.state.offset = 0;
                let result = match (slot, a) {
                    (DRAWPRIMITIVEVB, [kind, _, start, n, _]) => {
                        match primitives(*kind, *n)? {
                            0 => Ok(()),
                            count => self.drawn(|b| b.streamed(&[*kind, *start, count])),
                        }
                    }
                    (DRAWINDEXEDPRIMITIVEVB, [kind, _, _, _, _, count, _, ..])
                        if primitives(*kind, *count)? == 0 => Ok(()),
                    (DRAWINDEXEDPRIMITIVEVB, [kind, _, start, n, _, count, _, indices @ ..]) => {
                        self.drawn(|b| b.indexed_vb(*kind, *start, *n, *count, indices))
                    }
                    _ => Err(INVALID),
                };
                self.state.vb = 0;
                result
            }
            (APPLYSTATEBLOCK | CAPTURESTATEBLOCK, [id]) => {
                self.state_block(*id, slot == CAPTURESTATEBLOCK, changes)
            }
            _ => issue!(slot, a),
        }
    }

    fn shader(&mut self, slot: u32, handle: u32) -> Checked<()> {
        let mut shader = handle;
        if slot == SETVERTEXSHADER {
            let custom = handle & 1 != 0;
            let decl = if custom || handle == 0 { SETVERTEXDECLARATION } else { SETFVF };
            self.issue(decl, &[handle], 0, 0, 0, 0, &mut None)?;
            // A declaration without a function still selects fixed function.
            if !custom || stages::signature(handle, false).is_err() {
                shader = 0;
            }
            if custom {
                if let Some((ptr, n)) = self.buffers.saved(1, handle) {
                    let mut data = unsafe { core::slice::from_raw_parts(ptr, n) };
                    while !data.is_empty() {
                        let count = *data.get(2).ok_or(INVALID)? as usize;
                        if count > 96 || data.len() < 3 + count * 4 { return Err(INVALID) }
                        self.stages.write_vertex(&data[..3 + count * 4])?;
                        data = &data[3 + count * 4..];
                    }
                }
            }
        }
        if self.stages.vs.id == shader && slot == SETVERTEXSHADER {
            return Ok(());
        }
        self.issue(slot, &[shader], 0, 0, 0, 0, &mut None)
    }

    fn indexed_vb(&mut self, kind: u32, start: u32, n: u32, count: u32,
        indices: &[u32]) -> Checked<()> {
        let s = self.state;
        let width = s.layout(false)?;
        let slot = self.physical(s.vb)?;
        let length = self.buffers.bound(slot)?.length;
        let elements = primitives(kind, count)? as usize;
        let (mut topology, mut vertices) = shape(kind, elements)?;
        if indices.len() != (count as usize).div_ceil(2) || width == 0
            || start.checked_add(n).ok_or(INVALID)? as usize > length / width as usize {
            return Err(INVALID);
        }
        let read = |i: usize| (indices[i / 2] >> ((i % 2) * 16)) & 65535;
        let (mut lo, mut hi) = (n, 0);
        for i in 0..vertices {
            lo = lo.min(read(i));
            hi = hi.max(read(i));
        }
        if hi >= n { return Err(INVALID) }
        self.fetch(s.vb, slot, ((start + lo) * width) as usize,
            ((start + hi + 1) * width) as usize)?;
        self.make_room(1, Self::UNIFORM_ROOM + elements * 6);
        let index = if let Some((as_list, each)) = listed(kind, &self.numeric.render) {
            topology = as_list;
            let (at, count) = self.list(kind, each, elements, |i| Some(read(i)))?;
            vertices = count;
            at
        } else {
            let at = self.reserve(vertices, 1)?;
            for i in 0..vertices {
                self.tail[at - self.base + i] = read(i);
            }
            at * 4
        };
        self.queue(topology, width, 0, index, 2, vertices, slot, 0, 0, start as i32)
    }
}

impl Batch<'_> {
    fn state_block(&mut self, id: u32, capture: bool,
        changes: &mut Option<&mut com::Changes>) -> Checked<()> {
        let (ptr, len) = self.buffers.saved(2, id).ok_or(INVALID)?;
        if len % 2 == 0 { return Err(INVALID) }
        // Capture writes a working copy. A later Apply in this batch sees it
        // immediately, but validation failure or a dry pass discards the copy.
        let words = unsafe { core::slice::from_raw_parts_mut(ptr, len) };
        let (old, pending) = words[1..].split_at_mut(len / 2);
        let mut data = if capture {
            pending.copy_from_slice(old);
            self.captured = true;
            unsafe { *ptr = 1 }
            pending
        } else if unsafe { *ptr } == 1 { pending } else { old };
        let previous = self.ids.take();
        while !data.is_empty() {
            let code = data[0];
            let size = *data.get(1).ok_or(INVALID)? as usize;
            if size < 8 || size % 4 != 0 || size / 4 > data.len() { return Err(INVALID) }
            let (item, tail) = data.split_at_mut(size / 4);
            data = tail;
            let a = &mut item[2..];
            if capture {
                self.capture(code, a)?;
                if let Some(com) = changes {
                    com.capture(id, code, a)?;
                }
                continue;
            }
            match code {
                SETSTREAMSOURCE | SETTEXTURE | SETINDICES => {
                    let object = *a.get(usize::from(code != SETINDICES)).ok_or(INVALID)?;
                    self.adapt(8, code, a, 0, 0, 0, &mut None)?;
                    if let Some(com) = changes {
                        let key = object | 0x80000000;
                        if code == SETSTREAMSOURCE {
                            com.record(code, &[a[0], object, 0, a[2]], key, None)?;
                        } else {
                            com.record(code, a, key, None)?;
                            if code == SETINDICES { com.legacy_index(a[1]); }
                        }
                    }
                }
                SETRENDERSTATE | SETTEXTURESTAGESTATE | SETTRANSFORM | SETVIEWPORT |
                SETLIGHT | LIGHTENABLE | SETMATERIAL | SETCLIPPLANE | SETVERTEXSHADER |
                SETPIXELSHADER | SETVERTEXSHADERCONSTANTF | SETPIXELSHADERCONSTANTF => {
                    self.adapt(8, code, a, 0, 0, 0, changes)?;
                }
                _ => return Err(INVALID),
            }
        }
        self.ids = previous;
        Ok(())
    }

    fn capture(&self, code: u32, a: &mut [u32]) -> Checked<()> {
        let s = &self.state;
        let object = |slot| -> Checked<u32> {
            if slot == 0 { Ok(0) } else { Ok(self.buffers.bound(slot)?.id) }
        };
        let copy = |kind, key, data: &mut [u32]| {
            let ptr = self.fixed.words(kind, key);
            if !ptr.is_null() {
                data.copy_from_slice(unsafe { core::slice::from_raw_parts(ptr, data.len()) });
            }
        };
        match (code, a) {
            (SETRENDERSTATE, [key, v]) => {
                *v = *self.numeric.render.get(*key as usize).ok_or(INVALID)?;
            }
            (SETTEXTURESTAGESTATE, [stage, key, v]) if *stage < 8 && *key < 33 => {
                let i = *stage as usize;
                *v = if let Some(k) = sampler(*key) {
                    self.numeric.samplers[i][k as usize]
                } else {
                    self.numeric.stages[i][*key as usize]
                };
            }
            (SETTEXTURE, [i, id]) if *i < 8 => *id = s.bindings.textures[*i as usize],
            (SETSTREAMSOURCE, [i, id, step]) if *i < 16 => {
                let (vb, _, width) = if *i == 0 { (s.vb, 0, s.stride) }
                    else { s.streams[*i as usize - 1] };
                *id = object(vb)?;
                *step = width;
            }
            (SETINDICES, [id, base]) => {
                *id = object(s.ib)?;
                *base = s.index_base;
            }
            (SETVERTEXSHADER, [v]) => {
                *v = if s.bindings.declaration == 0 { s.bindings.fvf }
                    else { s.bindings.declaration };
            }
            (SETPIXELSHADER, [v]) => *v = self.stages.ps.id,
            (SETVERTEXSHADERCONSTANTF | SETPIXELSHADERCONSTANTF,
                [start, _, count, data @ ..]) => {
                let source: &[u32] = if code == SETVERTEXSHADERCONSTANTF { &self.stages.vs.words }
                    else { &self.stages.ps.words };
                let begin = *start as usize;
                if begin > source.len() / 4 || *count > 256 || data.len() != *count as usize * 4 {
                    return Err(INVALID);
                }
                data.copy_from_slice(source.get(begin * 4..begin * 4 + data.len()).ok_or(INVALID)?);
            }
            (SETVIEWPORT, [_, v @ ..]) if v.len() == 6 => v.copy_from_slice(&s.view),
            (SETTRANSFORM, [key, _, v @ ..]) if v.len() == 16 => copy(0, *key, v),
            (SETCLIPPLANE, [key, _, v @ ..]) if v.len() == 4 => copy(1, *key, v),
            (SETMATERIAL, [_, v @ ..]) if v.len() == 17 => copy(2, 0, v),
            (SETLIGHT, [key, _, v @ ..]) if v.len() == 26 => copy(3, *key, v),
            (LIGHTENABLE, [key, value]) => {
                let ptr = self.fixed.words(3, *key);
                *value = if ptr.is_null() { 0 } else { unsafe { *ptr.add(26) } };
            }
            _ => return Err(INVALID),
        }
        Ok(())
    }
}
