/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

// The device owns the register files. Binding a shader never resets them.
// Keep bits, including NaNs and signed zero, intact across ring replay.
use super::{Checked, FULL, INVALID};
use core::ptr::{addr_of, addr_of_mut};

#[derive(Clone, Copy)]
pub struct Stage<const N: usize> {
    pub id: u32,
    pub unavailable: bool,
    pub words: [u32; N],
    pub used: usize,
    pub aux: u16,
    pub offset: Option<usize>,
}
impl<const N: usize> Stage<N> {
    pub const NEW: Self = Self {
        id: 0,
        unavailable: false,
        words: [0; N],
        used: 0,
        aux: 0,
        offset: None,
    };
    pub fn bind(&mut self, id: u32, used: usize, aux: u16, unavailable: bool) {
        self.unavailable = unavailable;
        if self.used != used || self.aux != aux {
            self.offset = None;
        }
        self.aux = aux;
        self.id = id;
        self.used = used;
    }
    pub fn write(&mut self, args: &[u32]) -> Checked<bool> {
        let [first, _, count, bits @ ..] = args else {
            return Err(INVALID);
        };
        let first = *first as usize;
        let count = *count as usize;
        if first > N / 4 || count > N / 4 - first || bits.len() != count * 4 {
            return Err(INVALID);
        }
        let dst = &mut self.words[first * 4..(first + count) * 4];
        if dst == bits {
            return Ok(false);
        }
        if first < self.used {
            let end = (self.used - first).min(count) * 4;
            if dst[..end] != bits[..end] {
                self.offset = None;
            }
        }
        dst.copy_from_slice(bits);
        Ok(true)
    }
}
#[derive(Clone, Copy)]
pub struct Stages {
    pub vs: Stage<1024>,
    pub ps: Stage<896>,
    pub vertex_layout: u32,
    pub software: bool,
    pub software_only: bool,
    pub suppressed: bool,
    high_dirty: bool,
    // How many registers past the hardware's bank were ever written, the last of them among them.
    high_used: usize,
}
impl Stages {
    pub const NEW: Self = Self {
        vs: Stage::NEW,
        ps: Stage::NEW,
        vertex_layout: 0,
        software: false,
        software_only: false,
        suppressed: false,
        high_dirty: false,
        high_used: 0,
    };
}
static mut DEVICE: Stages = Stages::NEW;

// The first D3D9 float bank ends at c2047. Support relative addressing
// over that bank on mixed and software devices. Do not copy its tail in
// every draw packet, or let a rejected packet mutate committed constants.
const LOW: usize = 256;
const VS_LIMIT: usize = 2048;
// Of a vertex shader's `aux`: it indexes its constants, on a device that has more than the
// hardware's. They follow its others, as many as `high_read`, and it is told where they end.
pub const INDEXED: u16 = 1 << 12;
type Tail = [u32; (VS_LIMIT - LOW) * 4];
static mut HIGH: Tail = [0; (VS_LIMIT - LOW) * 4];
static mut PENDING: Tail = [0; (VS_LIMIT - LOW) * 4];
static mut VP: u32 = 0;

#[no_mangle]
pub unsafe extern "C" fn configure_vertex_processing(flags: u32) -> usize {
    VP = flags & 0xa0;
    DEVICE.software = VP & 0x20 != 0;
    vertex_limit()
}
pub fn vertex_limit() -> usize {
    if unsafe { VP } == 0 { LOW } else { VS_LIMIT }
}
#[no_mangle]
pub unsafe extern "C" fn software_processing() -> u32 {
    DEVICE.software as u32
}
#[no_mangle]
pub extern "C" fn high_words() -> *const u32 {
    addr_of!(HIGH).cast()
}
pub unsafe fn reset_state() {
    let software = DEVICE.software;
    DEVICE = Stages::NEW;
    DEVICE.software = software;
    if VP != 0 {
        (*addr_of_mut!(HIGH)).fill(0);
    }
}

impl Stages {
    // A failed hardware attempt keeps the COM shader bound. A retry in
    // the same mode uses fixed vertex processing until a switch or rebind.
    pub fn active_vertex(&self) -> u32 {
        if self.suppressed { 0 } else { self.vs.id }
    }
    pub fn needs_software(&self) -> bool {
        self.software_only && !self.software && !self.suppressed
    }
    pub fn switch(&mut self, software: bool) -> Checked<()> {
        if self.software != software {
            if unsafe { VP } & 0x80 == 0 {
                return Err(INVALID);
            }
            self.software = software;
            self.suppressed = false;
            self.vs.offset = None;
        }
        Ok(())
    }
    pub fn write_vertex(&mut self, args: &[u32]) -> Checked<()> {
        let [first, _, count, bits @ ..] = args else {
            return Err(INVALID);
        };
        let (first, count) = (*first as usize, *count as usize);
        let limit = vertex_limit();
        if first > limit || count > limit - first || bits.len() != count * 4 {
            return Err(INVALID);
        }
        if first + count <= LOW {
            return self.vs.write(args).map(|_| ());
        }
        if count == 0 {
            return Ok(());
        }
        let low = LOW.saturating_sub(first) * 4;
        if low != 0 {
            self.vs.words[first * 4..].copy_from_slice(&bits[..low]);
        }
        let start = first.saturating_sub(LOW) * 4;
        // A replay cannot re-enter this instance. First high write in a
        // new packet always discards pending bytes from a failed replay.
        unsafe {
            let pending = &mut *addr_of_mut!(PENDING);
            if !self.high_dirty {
                pending.copy_from_slice(&*addr_of!(HIGH));
                self.high_dirty = true;
            }
            pending[start..start + bits.len() - low].copy_from_slice(&bits[low..]);
        }
        self.high_used = self.high_used.max(first + count - LOW);
        // In hardware no draw sees those past its bank.
        if self.software || low != 0 {
            self.vs.offset = None;
        }
        Ok(())
    }
    // The registers past those its constants end at that the shader bound may index into and the
    // program has written: none in hardware, where such a read is zero whatever they hold.
    pub fn high_read(&self) -> usize {
        if self.software && self.vs.aux & INDEXED != 0 {
            (LOW + self.high_used).saturating_sub(self.vs.used)
        } else {
            0
        }
    }
    // Registers a draw may send past the hardware's 256, which its room is asked with.
    pub fn past_hardware(&self) -> usize {
        self.vs.used.saturating_sub(LOW) + self.high_read()
    }
    pub fn upload_high(&self, out: &mut [u32]) {
        let src = if self.high_dirty { addr_of!(PENDING) } else { addr_of!(HIGH) };
        let start = (self.vs.used - LOW) * 4;
        out.copy_from_slice(&unsafe { &*src }[start..start + out.len()]);
    }
    pub fn upload_vertex(&self, out: &mut [u32]) {
        let (low, high) = out.split_at_mut(out.len().min(LOW * 4));
        low.copy_from_slice(&self.vs.words[..low.len()]);
        if !high.is_empty() {
            if self.software {
                let src = if self.high_dirty { addr_of!(PENDING) } else { addr_of!(HIGH) };
                high.copy_from_slice(&unsafe { &*src }[..high.len()]);
            } else {
                high.fill(0);
            }
        }
    }
}

// Keep auxiliary constants transactional without copying 640 bytes into every
// float-only batch. Each boolean is a complete Win32 BOOL, including non-1 bits.
#[derive(Clone, Copy)]
pub struct Extra {
    ints: [[u32; 64]; 2],
    bools: [[u32; 16]; 2],
}
// Low byte: integer vec4 count. Bits 8..11: packed boolean vec4 count.
// Bits 12..15: PS 1.x bump stage count (two vec4s per stage).
// Shaders without external I/B reads retain the float-only upload size.
pub fn bump_count(aux: u16) -> usize {
    (aux >> 12) as usize
}
pub fn aux_words(aux: u16) -> usize {
    ((aux & 255) + ((aux >> 8) & 15)) as usize * 4
}
pub fn upload_extra(local: Option<&Extra>, aux: u16, pixel: bool, dest: &mut [u32]) {
    let extra = local.unwrap_or_else(|| unsafe { &*addr_of!(EXTRA) });
    let i = pixel as usize;
    let (ints, bools) = dest.split_at_mut((aux & 255) as usize * 4);
    ints.copy_from_slice(&extra.ints[i][..ints.len()]);
    bools.copy_from_slice(&extra.bools[i][..bools.len()]);
}
impl Extra {
    const NEW: Self = Self {
        ints: [[0; 64]; 2],
        bools: [[0; 16]; 2],
    };
    pub fn write(&mut self, ps: bool, boolean: bool, args: &[u32]) -> Checked<()> {
        let [first, _, count, bits @ ..] = args else {
            return Err(INVALID);
        };
        let first = *first as usize;
        let count = *count as usize;
        let width = if boolean { 1 } else { 4 };
        if first > 16 || count > 16 - first || bits.len() != count * width {
            return Err(INVALID);
        }
        let file: &mut [u32] = if boolean {
            &mut self.bools[ps as usize]
        } else {
            &mut self.ints[ps as usize]
        };
        file[first * width..(first + count) * width].copy_from_slice(bits);
        Ok(())
    }
}
static mut EXTRA: Extra = Extra::NEW;
pub fn begin_extra() -> Extra {
    // All accesses are on one thread of this instance, as with DEVICE.
    unsafe { EXTRA }
}
pub unsafe fn commit_extra(extra: Extra) {
    EXTRA = extra;
}
pub unsafe fn clear_extra() {
    EXTRA = Extra::NEW;
}
#[no_mangle]
pub unsafe extern "C" fn extra_constant_words(pixel: u32, boolean: u32) -> *const u32 {
    let i = (pixel != 0) as usize;
    if boolean != 0 {
        addr_of!(EXTRA.bools[i]).cast()
    } else {
        addr_of!(EXTRA.ints[i]).cast()
    }
}

// Shader handles can be sparse guest addresses. Use the high product bits
// to spread aligned handles. Links are one-based, with zero ending a chain.
const LIMIT: usize = 4096;
#[derive(Clone, Copy, PartialEq)]
enum Program {
    Compiled,
    TypedVertex,
    Unavailable,
}
#[derive(Clone, Copy)]
struct Shader {
    id: u32,
    layout: u16,
    inputs: [u32; 16],
    program: Program,
    software_only: bool,
    count: u16,
    aux: u16,
    next: u16,
    pixel: bool,
}
struct Registry {
    heads: [u16; LIMIT],
    slots: [Shader; LIMIT],
    free: u16,
    used: u16,
}
impl Registry {
    const NEW: Self = Self {
        heads: [0; LIMIT],
        slots: [Shader {
            id: 0,
            layout: 0,
            inputs: [0; 16],
            program: Program::Compiled,
            software_only: false,
            count: 0,
            aux: 0,
            next: 0,
            pixel: false,
        }; LIMIT],
        free: 0,
        used: 0,
    };
    fn bucket(id: u32, pixel: bool) -> usize {
        ((id ^ pixel as u32).wrapping_mul(0x9e37_79b9) >> (32 - LIMIT.ilog2())) as usize
    }
    fn find(&self, id: u32, pixel: bool) -> Option<&Shader> {
        let mut link = self.heads[Self::bucket(id, pixel)];
        while link != 0 {
            let item = &self.slots[link as usize - 1];
            if item.id == id && item.pixel == pixel {
                return Some(item);
            }
            link = item.next;
        }
        None
    }
    fn insert(
        &mut self,
        id: u32,
        pixel: bool,
        count: u16,
        layout: u32,
        program: Program,
        aux: u16,
    ) -> i32 {
        if self.find(id, pixel).is_some() {
            return INVALID;
        }
        let link = if self.free != 0 {
            let link = self.free;
            self.free = self.slots[link as usize - 1].next;
            link
        } else {
            if self.used as usize == LIMIT {
                return FULL;
            }
            self.used += 1;
            self.used
        };
        let head = &mut self.heads[Self::bucket(id, pixel)];
        self.slots[link as usize - 1] = Shader {
            id,
            pixel,
            count,
            aux,
            layout: layout as u16,
            program,
            software_only: program == Program::TypedVertex && super::translate::software_vertex(),
            inputs: if program == Program::TypedVertex {
                super::translate::vertex_inputs()
            } else {
                [0; 16]
            },
            next: *head,
        };
        *head = link;
        0
    }
    fn remove(&mut self, id: u32, pixel: bool) -> i32 {
        let head = &mut self.heads[Self::bucket(id, pixel)];
        let mut prev = 0u16;
        let mut link = *head;
        while link != 0 {
            let item = self.slots[link as usize - 1];
            if item.id == id && item.pixel == pixel {
                if prev == 0 {
                    *head = item.next;
                } else {
                    self.slots[prev as usize - 1].next = item.next;
                }
                self.slots[link as usize - 1].next = self.free;
                self.free = link;
                return 0;
            }
            prev = link;
            link = item.next;
        }
        INVALID
    }
}
static mut OBJECTS: Registry = Registry::NEW;

// Only token-backed shaders can be specialized with the fixed fragment's
// diffuse input. A user-supplied WGSL module may expose different locations.
pub fn typed_vertex(id: u32) -> bool {
    unsafe { &*addr_of!(OBJECTS) }
        .find(id, false)
        .is_some_and(|s| s.program == Program::TypedVertex)
}
pub fn vertex_needs(id: u32, decl: u32, stream: u32) -> Checked<bool> {
    let Some(vs) = unsafe { &*addr_of!(OBJECTS) }.find(id, false) else {
        return Ok(true);
    };
    if vs.program != Program::TypedVertex {
        return Ok(true);
    }
    let d = crate::declarations::declaration(decl)?;
    Ok(vs
        .inputs
        .iter()
        .any(|&value| value != 0 && d.attribute(value & 0x7fff_ffff)[0] & 65535 == stream))
}
pub fn signature(id: u32, pixel: bool) -> Checked<(usize, u32, u16, bool, bool)> {
    if id == 0 {
        return Ok((0, 0, 0, false, false));
    }
    let table = unsafe { &*addr_of!(OBJECTS) };
    table
        .find(id, pixel)
        .map(|s| {
            (
                s.count as usize,
                s.layout as u32,
                s.aux,
                s.program == Program::Unavailable,
                s.software_only,
            )
        })
        .ok_or(INVALID)
}
pub unsafe fn reset() {
    clear_extra();
    reset_state();
    VP = 0;
    DEVICE.software = false;
    let table = &mut *addr_of_mut!(OBJECTS);
    table.heads.fill(0);
    table.free = 0;
    table.used = 0;
}
pub unsafe fn begin() -> Stages {
    let mut result = DEVICE;
    result.vs.offset = None;
    result.ps.offset = None;
    result
}
pub unsafe fn commit(mut stages: Stages) {
    if stages.high_dirty {
        (*addr_of_mut!(HIGH)).copy_from_slice(&*addr_of!(PENDING));
        stages.high_dirty = false;
    }
    DEVICE = stages;
}
#[no_mangle]
pub unsafe extern "C" fn register_shader(
    id: u32,
    pixel: u32,
    registers: usize,
    layout: u32,
    typed: u32,
    aux: u32,
) -> i32 {
    if id == 0
        || pixel > 1
        || aux & 255 > 16
        || (aux >> 8) & 15 > 4
        || (pixel == 0 && aux >> 12 > 1)
        || (pixel == 1 && aux >> 12 != 0 && (aux >> 12 > 8 || aux & 4095 != 0 || registers > 8))
        || registers > if pixel == 1 { 224 } else { vertex_limit() }
        || (layout != 0 && (pixel == 1 || !matches!(layout, 0x02 | 0x42 | 0x102 | 0x142)))
    {
        return INVALID;
    }
    (&mut *addr_of_mut!(OBJECTS)).insert(
        id,
        pixel == 1,
        registers as u16,
        layout,
        if pixel == 0 && typed != 0 {
            Program::TypedVertex
        } else {
            Program::Compiled
        },
        aux as u16,
    )
}
// COM can bind and capture a shader without ever drawing it. A rejected
// translation owns a handle just like any other program, but no GPU code.
#[no_mangle]
pub unsafe extern "C" fn register_unavailable_shader(id: u32, pixel: u32) -> i32 {
    if id == 0 || pixel > 1 {
        return INVALID;
    }
    (&mut *addr_of_mut!(OBJECTS)).insert(id, pixel == 1, 0, 0, Program::Unavailable, 0)
}
#[no_mangle]
pub unsafe extern "C" fn release_shader(id: u32, pixel: u32) -> i32 {
    if id == 0 || pixel > 1 || id == bound_shader(pixel) {
        return INVALID;
    }
    (&mut *addr_of_mut!(OBJECTS)).remove(id, pixel == 1)
}
#[no_mangle]
pub unsafe extern "C" fn bound_shader(pixel: u32) -> u32 {
    if pixel == 0 {
        DEVICE.vs.id
    } else {
        DEVICE.ps.id
    }
}
#[no_mangle]
pub unsafe extern "C" fn constant_words(pixel: u32) -> *const u32 {
    if pixel == 0 {
        addr_of!(DEVICE.vs.words).cast()
    } else {
        addr_of!(DEVICE.ps.words).cast()
    }
}
