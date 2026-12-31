/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! GLSL shader objects and linked programs. Nothing is allocated until the
//! first object. Compiled units are immutable except for their reference count.
use super::*;
#[path = "glsl_syntax.rs"]
pub mod syntax;
use syntax::*;

const TABLE: usize = 5845;
pub const CURRENT: usize = 5846;
const ACTIVE: usize = 5847;
pub(super) const OBJECTS: usize = 5848;
const COMPUTE: u32 = 0x91b9;
const VERTEX: u32 = 0x8b31;
const FRAGMENT: u32 = 0x8b30;
const PROGRAM: u32 = 0x8b40;
const LIMIT: usize = 256;
// JS reports the GLSL stage limits independently of the live executable's
// shared 128-vector storage budget.
pub(super) const UNIFORM_COMPONENTS: usize = 1024;
pub(super) const BLOCKS_PER_STAGE: usize = 10;
pub(super) const COMBINED_BLOCKS: usize = 2 * BLOCKS_PER_STAGE;
pub(super) const BLOCK_BYTES: usize = 16384;
const SH: u32 = 1;
const PR: u32 = 2;
const VALUE: u32 = 0x501;
const OP: u32 = 0x502;
const MEMORY: u32 = 0x505;
const PIPELINE_LIMIT: usize = 4096;
const RESERVED: u8 = 1;
const CREATED: u8 = 2;
// Shared by WGL contexts. Allocate the local pipeline table separately
// so creating a shader alone never allocates 4096 pipeline records.
struct Objects {
    names: [Object; LIMIT],
    serial: u32,
}
struct Table {
    pipelines: [u8; PIPELINE_LIMIT],
    bound_pipeline: u32,
    pipeline_exes: [Pipeline; PIPELINE_LIMIT],
}
struct Pipeline {
    active: u32,
    stages: [u32; 2],
    combined: u32,
    validated: bool,
    log: u32,
    log_len: usize,
}
impl Pipeline {
    unsafe fn invalidate(&mut self) {
        drop_exe(core::mem::take(&mut self.combined));
    }
    unsafe fn clear_log(&mut self) {
        give(core::mem::take(&mut self.log));
        self.log_len = 0;
    }
    // Allocate diagnostics only on failure. They outlive the selected stages.
    unsafe fn error(&mut self, s: &mut State, parts: &[&[u8]]) {
        self.clear_log();
        let size = parts.iter().map(|part| part.len()).sum();
        self.log = reserve(size);
        if self.log == 0 { fail(s, MEMORY); return; }
        for part in parts {
            core::ptr::copy_nonoverlapping(part.as_ptr(),
                (self.log as *mut u8).add(self.log_len), part.len());
            self.log_len += part.len();
        }
    }
    unsafe fn clear(&mut self) {
        self.invalidate();
        self.clear_log();
        self.validated = false;
        drop_exe(core::mem::take(&mut self.active));
        for exe in core::mem::take(&mut self.stages) { drop_exe(exe); }
    }
}
type Bindings = [(Name, u32, u8); 32];
struct Object {
    kind: u32,
    deleted: bool,
    refs: u32,
    source: u32,
    spirv: u32,
    bytes: u32,
    compiled: u32,
    log: [u8; 16 * b"ERROR: shader 255 is not compiled\n".len() + 1],
    attached: [u32; 16],
    count: usize,
    bindings: u32,
    frag_bindings: u32,
    feedback_names: u32,
    feedback_bytes: usize,
    separate: bool,
    linked: bool,
    valid: bool,
    retrievable: bool,
    separable: bool,
    exe: u32,
}
// Shader line numbers and object names are printed in decimal.
fn diagnostic(out: &mut [u8], prefix: &[u8], mut number: usize, suffix: &[u8]) -> usize {
    let mut digits = [0; 10];
    let mut first = digits.len();
    loop {
        first -= 1;
        digits[first] = b'0' + (number % 10) as u8;
        number /= 10;
        if number == 0 { break; }
    }
    let mut at = 0;
    for part in [prefix, &digits[first..], suffix] {
        out[at..at + part.len()].copy_from_slice(part);
        at += part.len();
    }
    at
}

impl Object {
    fn subroutine_stage(&self, stage: usize) -> Option<(&Unit, &[u16; MAX])> {
        if !self.linked || stage >= 2 { return None; }
        let exe = unsafe { &*(self.exe as *const Executable) };
        (exe.units[stage] != 0).then(|| (exe.unit(stage), &exe.subroutine_slots[stage]))
    }

    fn message(&mut self, bytes: &[u8]) {
        self.log.fill(0);
        let n = bytes.len().min(self.log.len() - 1);
        self.log[..n].copy_from_slice(&bytes[..n]);
    }
    fn text(&self) -> &[u8] {
        &self.log[..self.log.iter().position(|&x| x == 0).unwrap_or(self.log.len())]
    }
    fn code(&self) -> &[u8] {
        if self.bytes == 0 {
            &[]
        } else {
            unsafe { core::slice::from_raw_parts(self.source as *const u8, self.bytes as usize) }
        }
    }
}
#[derive(Clone, Copy)]
struct Entry {
    symbol: Symbol,
    location: usize,
    slot: usize,
}
impl Entry {
    fn name_length(&self) -> usize {
        short(&self.symbol.name).len() + 3 * self.symbol.array as usize
    }
}
#[derive(Clone, Copy)]
struct LinkedBlock {
    decl: Block,
    first: usize,
    element: usize,
    stages: u8,
    binding: usize,
}
impl LinkedBlock {
    fn name_length(&self) -> usize {
        short(&self.decl.name).len() + 3 * self.decl.array as usize
    }
    fn name(&self, out: &mut [u8]) -> usize {
        let base = short(&self.decl.name);
        out[..base.len()].copy_from_slice(base);
        if self.decl.array {
            // At most ten elements per stage.
            out[base.len()..self.name_length()].copy_from_slice(&[b'[', b'0' + self.element as u8, b']']);
        }
        self.name_length()
    }
}
#[derive(Clone, Copy)]
struct BlockRead {
    block: usize,
    offset: usize,
    slot: usize,
    ty: Ty,
    row_major: bool,
    matrix_stride: usize,
}
// One binding, up to eight fragment counters. Each array takes one
// uniform index but counts each element toward the limit.
#[derive(Clone, Copy)]
struct CounterBuffer {
    first: usize,
    count: usize,
    bytes: u32,
}
impl CounterBuffer {
    fn variables(self) -> impl Iterator<Item = u32> {
        (self.first..self.first + self.count).map(|i| i as u32)
    }
}

pub struct Executable {
    // Program deletion frees the name while pipelines may still write uniforms.
    program: u32,
    refs: u32,
    counters: CounterBuffer,
    feedback: FeedbackLayout,
    blocks: [LinkedBlock; COMBINED_BLOCKS],
    storage: [LinkedBlock; 8],
    storage_count: usize,
    block_count: usize,
    reads: [BlockRead; 128],
    read_count: usize,
    pub read_slots: [[u8; 512]; 2],
    pub units: [u32; 2],
    stage_info: [[i32; 5]; 2],
    subroutine_slots: [[u16; MAX]; 2],
    choices: [Option<[u8; 1024]>; 2],
    pub map: [[usize; MAX]; 2],
    pub data: [u32; 512],
    serial: u32,
    uniforms: [Entry; MAX],
    uniform_stages: [u8; MAX],
    n: usize,
    outputs: [Entry; 5], // Four primary locations and one secondary source.
    output_count: usize,
    attrs: [Entry; 16],
    a: usize,
    samplers: [usize; 8],
    cubes: u32,
    samples: usize,
}
impl Executable {
    fn valid_samplers(&self) -> bool {
        let mut two = 0u32;
        let mut cube = 0u32;
        for i in 0..self.samples {
            let k = self.data[4 * self.samplers[i]];
            if k >= 16 {
                return false;
            }
            if self.cubes & (1 << i) != 0 {
                cube |= 1 << k;
            } else {
                two |= 1 << k;
            }
        }
        two & cube == 0
    }
    // Up to eight samplers can reference any of the sixteen logical image units.
    // Keep occupied low slots in place and compact high units into free slots.
    // This runs during shader translation only. Aliases always share a slot.
    pub fn sampler_slot(&self, logical: usize) -> Option<usize> {
        if logical < 8 {
            return Some(logical);
        }
        let mut used = 0u32;
        for i in 0..self.samples {
            used |= 1u32.checked_shl(self.data[4 * self.samplers[i]])?;
        }
        for unit in 8..16 {
            if used & (1 << unit) == 0 {
                continue;
            }
            let slot = (!used).trailing_zeros();
            if slot >= 8 {
                return None;
            }
            if unit == logical {
                return Some(slot as usize);
            }
            used |= 1 << slot;
        }
        None
    }
    pub fn unit(&self, stage: usize) -> &Unit {
        assert!(self.units[stage] != 0);
        unsafe { &*(self.units[stage] as *const Unit) }
    }
    fn entries(&self, attr: bool) -> &[Entry] {
        if attr {
            &self.attrs[..self.a]
        } else {
            &self.uniforms[..self.n]
        }
    }
    fn find(&self, location: usize) -> Option<(Entry, usize)> {
        let item = self
            .entries(false)
            .iter()
            .find(|e| e.symbol.kind == UNIFORM && location >= e.location && location < e.location + e.symbol.size as usize)?;
        Some((*item, location - item.location))
    }
}

// Cellar storage returned through the same ABI as ARB programs. These internal
// records contain only integers, byte arrays and flags with a valid zero state.
unsafe fn reserve(n: usize) -> u32 {
    let p = emit(38, core::ptr::null(), (n as u32 + 7) & !7, 0);
    if p != 0 {
        core::ptr::write_bytes(p as *mut u8, 0, n);
    }
    p
}
unsafe fn give(p: u32) {
    if p != 0 {
        emit(39, core::ptr::null(), p, 0);
    }
}
unsafe fn release_unit(p: u32) {
    if p != 0 {
        let u = &mut *(p as *mut Unit);
        u.refs -= 1;
        if u.refs == 0 {
            give(u.kernel);
            give(p);
        }
    }
}
unsafe fn drop_exe(p: u32) {
    if p != 0 {
        let e = &mut *(p as *mut Executable);
        e.refs -= 1;
        if e.refs != 0 { return; }
        give(e.feedback.storage);
        for stage in (*(p as *const Executable)).units {
            release_unit(stage);
        }
        give(p);
    }
}
fn enter(s: &mut State) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return false;
    }
    true
}

unsafe fn ensure_table(s: &mut State) -> bool {
    if s[TABLE] == 0 {
        s[TABLE] = reserve(size_of::<Table>());
    }
    s[TABLE] != 0
}

// Pipeline names are context-local and independent of shader/program names.
#[no_mangle]
pub unsafe extern "C" fn gen_program_pipelines(
    s: &mut State, count: i32, out: *mut u32, create: bool,
) -> bool {
    if !enter(s) { return false; }
    if count == 0 { return true; }
    if count < 0 {
        fail(s, VALUE);
        return false;
    }
    if count as usize >= PIPELINE_LIMIT || !ensure_table(s) {
        fail(s, MEMORY);
        return false;
    }
    let names = &mut (*(s[TABLE] as *mut Table)).pipelines;
    // Collect the entire batch before reserving any names.
    let mut found = 0;
    for (id, &status) in names.iter().enumerate().skip(1) {
        if status == 0 {
            out.add(found).write(id as u32);
            found += 1;
            if found == count as usize { break; }
        }
    }
    if found < count as usize {
        fail(s, MEMORY);
        return false;
    }
    for i in 0..found {
        names[*out.add(i) as usize] = if create { CREATED } else { RESERVED };
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn is_program_pipeline(s: &mut State, id: usize) -> bool {
    if !enter(s) { return false; }
    s[TABLE] != 0 && id < PIPELINE_LIMIT && (*(s[TABLE] as *const Table)).pipelines[id] == CREATED
}

pub unsafe fn pipeline_binding(s: &State) -> u32 {
    (s[TABLE] as *const Table).as_ref().map_or(0, |t| t.bound_pipeline)
}

// A query or active-program assignment also creates a reserved pipeline.
unsafe fn pipeline_named(s: &mut State, id: usize) -> Option<&mut Table> {
    let table = (s[TABLE] as *mut Table).as_mut();
    let Some(t) = table.filter(|t| id < PIPELINE_LIMIT && t.pipelines[id] != 0) else {
        fail(s, OP);
        return None;
    };
    t.pipelines[id] = CREATED;
    Some(t)
}

#[no_mangle]
pub unsafe extern "C" fn bind_program_pipeline(s: &mut State, id: usize) {
    if buffer::feedback_running(s) { fail(s, OP); return; }
    reset_choices(s);
    if !enter(s) { return; }
    if id == 0 {
        if let Some(t) = (s[TABLE] as *mut Table).as_mut() { t.bound_pipeline = 0; }
    } else if let Some(t) = pipeline_named(s, id) {
        t.bound_pipeline = id as u32;
    }
}

#[no_mangle]
pub unsafe extern "C" fn active_shader_program(s: &mut State, id: usize, program: u32) {
    if !enter(s) { return; }
    let exe = if program == 0 { 0 } else {
        let Some(p) = lookup(s, program, PR) else { return };
        if !(*p).linked {
            fail(s, OP);
            return;
        }
        (*p).exe
    };
    let Some(t) = pipeline_named(s, id) else { return };
    replace_exe(&mut t.pipeline_exes[id].active, exe);
}

unsafe fn replace_exe(slot: &mut u32, exe: u32) {
    let old = core::mem::replace(slot, exe);
    if exe != 0 { (*(exe as *mut Executable)).refs += 1; }
    drop_exe(old);
}

#[no_mangle]
pub unsafe extern "C" fn use_program_stages(s: &mut State, id: usize, mask: u32, program: u32) {
    reset_choices(s);
    if !enter(s) { return; }
    // All six stage bits are valid even when a program only supplies two.
    if mask != u32::MAX && mask & !0x3f != 0 {
        fail(s, VALUE);
        return;
    }
    let exe = if program == 0 { 0 } else {
        let Some(p) = lookup(s, program, PR) else { return };
        if !(*p).linked || !(*p).separable {
            fail(s, OP);
            return;
        }
        (*p).exe
    };
    let Some(t) = pipeline_named(s, id) else { return };
    let pipeline = &mut t.pipeline_exes[id];
    pipeline.validated = false;
    for stage in 0..2 {
        if mask & (1 << stage) == 0 { continue; }
        let next = if exe != 0 && (*(exe as *const Executable)).kernel().is_none()
            && (*(exe as *const Executable)).units[stage] != 0 {
            exe
        } else { 0 };
        if pipeline.stages[stage] != next {
            pipeline.invalidate();
            replace_exe(&mut pipeline.stages[stage], next);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn pipeline_info(s: &mut State, id: usize, key: u32) -> i32 {
    if !enter(s) { return -1; }
    let Some(t) = pipeline_named(s, id) else { return -1 };
    let pipeline = &t.pipeline_exes[id];
    let name = |ptr: u32| (ptr as *const Executable).as_ref().map_or(0, |e| e.program as i32);
    match key {
        0x8259 => name(pipeline.active),
        VERTEX => name(pipeline.stages[0]),
        FRAGMENT => name(pipeline.stages[1]),
        0x8dd9 => 0,
        0x8b83 => pipeline.validated as i32,
        0x8b84 => if pipeline.log_len == 0 { 0 } else { pipeline.log_len as i32 + 1 },
        _ => { fail(s, 0x500); -1 }
    }
}

#[no_mangle]
pub unsafe extern "C" fn pipeline_log(s: &mut State, id: usize, out: *mut u8) -> i32 {
    if !enter(s) { return -1; }
    let Some(t) = pipeline_named(s, id) else { return -1 };
    let p = &t.pipeline_exes[id];
    if p.log_len != 0 {
        core::ptr::copy_nonoverlapping(p.log as *const u8, out, p.log_len);
    }
    p.log_len as i32
}

#[no_mangle]
pub unsafe extern "C" fn validate_pipeline(s: &mut State, id: usize) {
    if !enter(s) { return; }
    let Some(t) = pipeline_named(s, id) else { return };
    // The table lives in separately allocated storage, outside State.
    let ptr = core::ptr::addr_of_mut!(t.pipeline_exes[id]);
    let p = &mut *ptr;
    if p.stages == [0, 0] {
        p.validated = false;
        if p.log_len == 0 { p.error(s, &[b"ERROR: the pipeline has no stage\n"]); }
    } else {
        p.validated = link_pipeline(s, p);
    }
}

#[no_mangle]
pub unsafe extern "C" fn delete_program_pipelines(s: &mut State, ids: *const u32, count: usize) {
    if !enter(s) || s[TABLE] == 0 { return; }
    for i in 0..count {
        let id = *ids.add(i) as usize;
        if id == 0 || id >= PIPELINE_LIMIT { continue; }
        let t = &mut *(s[TABLE] as *mut Table);
        if t.bound_pipeline as usize == id { t.bound_pipeline = 0; }
        t.pipelines[id] = 0;
        t.pipeline_exes[id].clear();
    }
}

unsafe fn object(s: &State, id: u32) -> *mut Object {
    let table = texture::word(s, OBJECTS) as *mut Objects;
    if table.is_null() || id == 0 || id as usize >= LIMIT {
        return core::ptr::null_mut();
    }
    &raw mut (*table).names[id as usize]
}

// An executable linked in any peer can be used as a WebGPU pipeline key
// here. Per-context counters would collide for independently linked names.
unsafe fn next_serial(s: &State) -> u32 {
    let objects = texture::word(s, OBJECTS) as *mut Objects;
    if objects.is_null() { return 0; } // Validation of an empty pipeline.
    (*objects).serial += 1;
    (*objects).serial
}
unsafe fn lookup(s: &mut State, id: u32, kind: u32) -> Option<*mut Object> {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return None;
    }
    let p = object(s, id);
    if p.is_null() || (*p).kind == 0 {
        fail(s, VALUE);
        return None;
    }
    if kind != 0 && ((*p).kind == PROGRAM) != (kind == PR) {
        fail(s, OP);
        return None;
    }
    Some(p)
}
unsafe fn release(s: &State, id: u32) {
    let o = &mut *object(s, id);
    if !o.deleted || o.refs != 0 {
        return;
    }
    for &shader in &o.attached[..o.count] {
        (*object(s, shader)).refs -= 1;
        release(s, shader);
    }
    give(o.source);
    release_spirv(o.spirv);
    give(o.bindings);
    give(o.frag_bindings);
    give(o.feedback_names);
    release_unit(o.compiled);
    drop_exe(o.exe);
    core::ptr::write_bytes(o, 0, 1);
}
// Deleting a program removes its name when the last glUseProgram user
// leaves. A pipeline can keep an executable alive even after name reuse.
unsafe fn leave_program(s: &State, old: u32) {
    if old != 0 {
        (*object(s, old)).refs -= 1;
        release(s, old);
    }
}

pub(super) unsafe fn release_directory(s: &mut State) {
    let objects = texture::word(s, OBJECTS);
    if objects == 0 { return; }
    for id in 1..LIMIT as u32 {
        let o = &mut *object(s, id);
        if o.kind != 0 {
            o.deleted = true;
            release(s, id);
        }
    }
    *texture::field(s, OBJECTS) = 0;
    give(objects);
}

#[no_mangle]
pub unsafe extern "C" fn release_glsl(s: &mut State) {
    let old = core::mem::take(&mut s[CURRENT]);
    s[ACTIVE] = 0;
    leave_program(s, old);
    if s[TABLE] != 0 {
        for pipeline in &mut (*(s[TABLE] as *mut Table)).pipeline_exes {
            pipeline.clear();
        }
        give(core::mem::take(&mut s[TABLE]));
    }
    // Shared storage is released by leave_group, including when its last
    // member never acquired a drawable or a WebGPU device.
    if s[OBJECTS] != 0 {
        release_directory(s);
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_create(s: &mut State, program: bool, kind: u32) -> u32 {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return 0;
    }
    if !program && !matches!(kind, VERTEX | FRAGMENT | COMPUTE) {
        fail(s, 0x500);
        return 0;
    }
    if texture::word(s, OBJECTS) == 0 {
        *texture::field(s, OBJECTS) = reserve(size_of::<Objects>());
    }
    if texture::word(s, OBJECTS) != 0 {
        for id in 1..LIMIT as u32 {
            let o = &mut *object(s, id);
            if o.kind == 0 {
                o.kind = if program { PROGRAM } else { kind };
                texture::mark_group_used(s);
                return id;
            }
        }
    }
    fail(s, MEMORY);
    0
}
#[no_mangle]
pub unsafe extern "C" fn glsl_is(s: &mut State, id: u32, program: bool) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return false;
    }
    object(s, id)
        .as_ref()
        .is_some_and(|o| o.kind != 0 && (o.kind == PROGRAM) == program)
}
#[no_mangle]
pub unsafe extern "C" fn glsl_delete(s: &mut State, id: u32, kind: u32) {
    if id == 0 {
        return;
    }
    if let Some(p) = lookup(s, id, kind) {
        (*p).deleted = true;
        release(s, id);
    }
}
#[no_mangle]
pub unsafe extern "C" fn glsl_attach(s: &mut State, id: u32, shader: u32, detach: bool) {
    let Some(p) = lookup(s, id, PR) else {
        return;
    };
    let Some(q) = lookup(s, shader, SH) else {
        return;
    };
    let o = &mut *p;
    let found = o.attached[..o.count].iter().position(|&k| k == shader);
    match (found, detach) {
        (Some(i), true) => {
            o.attached.copy_within(i + 1..o.count, i);
            o.count -= 1;
            (*q).refs -= 1;
            release(s, shader);
        }
        (None, false) if o.count < o.attached.len() => {
            o.attached[o.count] = shader;
            o.count += 1;
            (*q).refs += 1;
        }
        (None, false) => {
            fail(s, MEMORY);
        }
        _ => {
            fail(s, OP);
        }
    }
}
// Match readSpirv's structural checks at upload. Entry points, types and
// executable instructions are interpreted only at specialization time.
fn valid_spirv(words: &[u32]) -> bool {
    if words.len() < 5 || !matches!(words[0], 0x07230203 | 0x03022307) {
        return false;
    }
    let swapped = words[0] == 0x03022307;
    let mut at = 5;
    let mut function = false;
    let mut block = false;
    while at < words.len() {
        let first = if swapped { words[at].swap_bytes() } else { words[at] };
        let count = (first >> 16) as usize;
        if count == 0 || count > words.len() - at {
            return false;
        }
        match first as u16 {
            // Debug records, imports, declarations of capabilities, execution
            // modes and decorations may precede the first function label.
            0 | 2..=8 | 10 | 11 | 14..=17 | 71..=75 | 317 | 330..=332 => (),
            54 if !function => function = true,
            55 if function => (),
            56 if function => {
                function = false;
                block = false;
            }
            248 if function => block = true,
            54..=56 | 248 => return false,
            _ if function && !block => return false,
            _ => (),
        }
        at += count;
    }
    !function
}

// One immutable copy per upload, shared by all shaders in the list.
#[repr(C)]
struct Spirv {
    refs: usize,
    bytes: usize,
    // Native-endian module words follow the header.
}

unsafe fn release_spirv(ptr: u32) {
    if let Some(module) = (ptr as *mut Spirv).as_mut() {
        module.refs -= 1;
        if module.refs == 0 {
            give(ptr);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_shader_binary(
    s: &mut State, ids: *const u32, count: usize, format: u32, length: i32, bytes: usize,
) {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return;
    }
    if length < 0 || format != 0x9551 {
        fail(s, if length < 0 { VALUE } else { 0x500 });
        return;
    }
    let names = core::slice::from_raw_parts(ids, count);
    for &id in names {
        if lookup(s, id, SH).is_none() {
            return;
        }
    }
    let words = core::slice::from_raw_parts(ids.add(count), bytes / 4);
    if bytes % 4 != 0 || !valid_spirv(words) {
        fail(s, VALUE);
        return;
    }
    if names.is_empty() {
        return;
    }
    let ptr = reserve(size_of::<Spirv>() + bytes);
    if ptr == 0 {
        fail(s, MEMORY);
        return;
    }
    let module = ptr as *mut Spirv;
    module.write(Spirv { refs: 0, bytes });
    let dest = core::slice::from_raw_parts_mut(module.add(1).cast::<u32>(), words.len());
    dest.copy_from_slice(words);
    if words[0] == 0x03022307 {
        for word in dest { *word = word.swap_bytes(); }
    }
    for &id in names {
        let shader = &mut *object(s, id);
        if shader.spirv == ptr {
            continue; // Duplicate shader name.
        }
        release_spirv(shader.spirv);
        (*module).refs += 1;
        shader.spirv = ptr;
        give(shader.source);
        shader.source = 0;
        shader.bytes = 0;
        release_unit(shader.compiled);
        shader.compiled = 0;
        shader.message(b"");
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_specialize(
    s: &mut State, id: u32, args: *const u32, count: usize, bytes: usize,
) {
    let Some(p) = lookup(s, id, SH) else { return };
    let shader = &mut *p;
    if shader.spirv == 0 || shader.compiled != 0 {
        fail(s, OP);
        return;
    }
    let module = shader.spirv as *const Spirv;
    let words = core::slice::from_raw_parts(module.add(1).cast(), (*module).bytes / 4);
    let indices = core::slice::from_raw_parts(args, count);
    let values = core::slice::from_raw_parts(args.add(count), count);
    let name = core::slice::from_raw_parts(args.add(2 * count).cast(), bytes);
    let fragment = shader.kind == FRAGMENT;
    let entry = match syntax::spirv_entry(words, name, fragment, indices) {
        Ok(entry) => entry,
        Err(error) => { fail(s, error); return; }
    };
    let ptr = reserve(size_of::<Unit>());
    if ptr == 0 {
        fail(s, MEMORY);
        return;
    }
    let unit = &mut *(ptr as *mut Unit);
    match syntax::specialize(unit, words, entry, fragment, indices, values) {
        Ok(()) => {
            unit.refs = 1;
            shader.compiled = ptr;
            shader.message(b"");
        }
        Err(log) => {
            give(ptr);
            shader.message(log);
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_source(s: &mut State, id: u32, src: *const u8, n: i32) {
    if n < 0 {
        fail(s, VALUE);
        return;
    }
    let Some(p) = lookup(s, id, SH) else {
        return;
    };
    if n > 65536 {
        fail(s, MEMORY);
        return;
    }
    let ptr = if n == 0 { 0 } else { reserve(n as usize) };
    if n != 0 {
        if ptr == 0 {
            fail(s, MEMORY);
            return;
        }
        core::ptr::copy_nonoverlapping(src, ptr as *mut u8, n as usize);
    }
    let o = &mut *p;
    give(o.source);
    release_spirv(o.spirv);
    o.spirv = 0;
    o.source = ptr;
    o.bytes = n as u32;
}
#[no_mangle]
pub unsafe extern "C" fn glsl_compile(s: &mut State, id: u32) {
    let Some(p) = lookup(s, id, SH) else {
        return;
    };
    let o = &mut *p;
    if o.spirv != 0 {
        fail(s, OP);
        return;
    }
    let compiled = reserve(size_of::<Unit>());
    if compiled == 0 {
        fail(s, MEMORY);
        return;
    }
    release_unit(o.compiled);
    o.compiled = 0;
    let u = &mut *(compiled as *mut Unit);
    let result = if o.kind == COMPUTE {
        u.kernel = reserve(size_of::<compute::Kernel>());
        if u.kernel == 0 {
            give(compiled);
            fail(s, MEMORY);
            return;
        }
        let kernel = &mut *(u.kernel as *mut compute::Kernel);
        compute::compile(u, o.code(), kernel)
    } else {
        syntax::compile(u, o.code(), o.kind == FRAGMENT)
    };
    match result {
        Ok(()) => {
            u.refs = 1;
            o.compiled = compiled;
            o.message(b"");
        }
        Err(at) => {
            give(u.kernel);
            give(compiled);
            let line = 1 + o.code()[..at].iter().filter(|&&c| c == b'\n').count();
            o.log.fill(0);
            diagnostic(&mut o.log, b"ERROR: unsupported or invalid GLSL at line ", line, b"\n");
        }
    }
}
unsafe fn input<'a>(address: *const u8, bytes: usize) -> Option<&'a str> {
    core::str::from_utf8(core::slice::from_raw_parts(address, bytes)).ok()
}
#[no_mangle]
pub unsafe extern "C" fn glsl_bind(s: &mut State, id: u32, index: u32, src: *const u8, n: usize) {
    let Some(p) = lookup(s, id, PR) else {
        return;
    };
    if index >= 16 {
        fail(s, VALUE);
        return;
    }
    let Some(name) = input(src, n).and_then(label) else {
        fail(s, VALUE);
        return;
    };
    if name.starts_with(b"gl_") {
        fail(s, OP);
        return;
    }
    bind_name(s, &mut (*p).bindings, name, index, 0);
}
#[no_mangle]
pub unsafe extern "C" fn glsl_bind_frag(
    s: &mut State,
    id: u32,
    location: u32,
    index: u32,
    src: *const u8,
    n: usize,
) {
    let Some(p) = lookup(s, id, PR) else { return };
    if location >= 4 || index > 1 || (index == 1 && location != 0) {
        fail(s, VALUE);
        return;
    }
    let Some(text) = input(src, n) else { return };
    if text.starts_with("gl_") {
        fail(s, OP);
        return;
    }
    // Other strings are legal bindings but cannot match a live GLSL identifier.
    if let Some(name) = label(text) {
        bind_name(s, &mut (*p).frag_bindings, name, location, index as u8);
    }
}
unsafe fn bind_name(s: &mut State, ptr: &mut u32, name: Name, location: u32, index: u8) {
    if *ptr == 0 {
        *ptr = reserve(size_of::<Bindings>());
    }
    if *ptr == 0 {
        fail(s, MEMORY);
        return;
    }
    let bindings = &mut *(*ptr as *mut Bindings);
    if let Some(b) = bindings.iter_mut().find(|b| b.0 == name || b.0[0] == 0) {
        *b = (name, location, index);
    } else {
        fail(s, MEMORY);
    }
}
impl Executable {
    fn link_outputs(&mut self, unit: &Unit, bindings: Option<&Bindings>) -> Result<(), &'static [u8]> {
        let mut taken = [[false; 4]; 2];
        // Reserve all fixed ranges before first-fit allocation in declaration order.
        for automatic in [false, true] {
            for (slot, &symbol) in unit.symbols().iter().enumerate() {
                if symbol.kind != RESULT || (!symbol.used && symbol.location == 255) {
                    continue;
                }
                let fixed = if symbol.location != 255 {
                    Some((symbol.location as usize, symbol.output_index))
                } else {
                    bindings
                        .and_then(|b| b.iter().find(|b| b.0 == symbol.name))
                        .map(|b| (b.1 as usize, b.2))
                };
                if automatic != fixed.is_none() {
                    continue;
                }
                let size = symbol.size as usize;
                let (location, output_index) = fixed.unwrap_or_else(|| {
                    let free = taken[0].windows(size).position(|run| !run.contains(&true));
                    (free.unwrap_or(4), 0)
                });
                if output_index > 1 || location + size > 4 || (output_index == 1 && location + size > 1) {
                    return Err(b"fragment output past the 4 draw buffers");
                }
                let range = &mut taken[output_index as usize][location..location + size];
                if range.contains(&true) {
                    return Err(b"fragment output location conflict");
                }
                range.fill(true);
                self.outputs[self.output_count] = Entry {
                    symbol: Symbol { output_index, ..symbol },
                    location,
                    slot,
                };
                self.output_count += 1;
            }
        }
        Ok(())
    }
    pub fn has_outputs(&self) -> bool {
        self.output_count != 0 || (self.units[1] != 0 && self.unit(1).writes_data())
    }
    pub fn fragment_value(&self, location: usize) -> Option<(Ty, u16)> {
        let fragment = self.unit(1);
        if fragment.writes_data() {
            return Some((V4, *fragment.frag_data.get(location)?));
        }
        for entry in &self.outputs[..self.output_count] {
            if entry.symbol.output_index != 0 || location < entry.location {
                continue;
            }
            let k = location - entry.location;
            if k < entry.symbol.size as usize {
                return Some((entry.symbol.ty, fragment.outputs[entry.slot][k]));
            }
        }
        None
    }
}
impl Executable {
    fn link_counters(&mut self, unit: &Unit) -> Result<(), &'static [u8]> {
        self.counters.first = self.n;
        let mut elements = 0;
        for mut v in unit.symbols().iter().copied().filter(|v| v.kind == COUNTER && v.used) {
            elements += v.size as usize;
            let start = v.member.offset;
            let Some(end) = start.checked_add(4 * v.size as usize) else {
                return Err(b"atomic counter offset overflow");
            };
            if v.member.block != 0 || start % 4 != 0 || elements > 8 {
                return Err(b"invalid atomic counter layout or count");
            }
            for prior in self.entries(false) {
                let other = prior.symbol;
                if other.name == v.name { return Err(b"uniform type mismatch"); }
                if other.kind == COUNTER && other.member.offset < end
                    && start < other.member.offset + 4 * other.size as usize {
                    return Err(b"overlapping atomic counters");
                }
            }
            if self.n == MAX { return Err(b"too many uniforms"); }
            v.member.block = usize::MAX;
            v.array = v.size > 1;
            self.uniforms[self.n] = Entry { symbol: v, location: usize::MAX, slot: 0 };
            self.uniform_stages[self.n] = 2;
            self.n += 1;
            self.counters.count += 1;
            self.counters.bytes = self.counters.bytes.max(end as u32);
        }
        Ok(())
    }

    fn blocks(&self) -> &[LinkedBlock] {
        &self.blocks[..self.block_count]
    }

    // Default uniforms precede all block members. Array elements have distinct
    // binding points but share one set of reflected members.
    fn link_blocks(&mut self, mut slot: usize) -> Result<(), &'static [u8]> {
        for stage in 0..2 {
            if self.units[stage] == 0 { continue; }
            let unit = unsafe { &*(self.units[stage] as *const Unit) };
            let mut count = 0;
            let mut variables = 0;
            for &decl in &unit.blocks[..unit.block_count] {
                let fields = &unit.names[decl.first..decl.first + decl.members];
                if !fields.iter().any(|v| v.used) { continue; }
                if decl.storage {
                    // Only fragment storage blocks are available in a graphics program.
                    // Keep their resource indices independent from uniform blocks.
                    if stage != 1 || decl.count > self.storage.len() - self.storage_count {
                        return Err(b"shader storage block limit exceeded");
                    }
                    let base = self.storage_count;
                    for element in 0..decl.count {
                        self.storage[base + element] = LinkedBlock {
                            decl, first: variables, element, stages: if unit.kernel!=0 {32} else {2},
                            binding: decl.binding.map_or(0, |b| b + element),
                        };
                    }
                    self.storage_count += decl.count;
                    variables += decl.members;
                    for i in decl.first..decl.first + decl.members {
                        self.map[stage][i] = self.blocks.len() + base;
                    }
                    continue;
                }
                if decl.count > BLOCKS_PER_STAGE - count || decl.size > BLOCK_BYTES {
                    return Err(b"uniform block limit exceeded");
                }
                count += decl.count;
                let base = if let Some(k) = self.blocks().iter().position(|b| b.decl.name == decl.name) {
                    let prior = self.blocks[k];
                    let other = prior.decl;
                    if other.count != decl.count || other.array != decl.array
                        || other.members != decl.members || other.packing != decl.packing
                        || other.binding.is_some() != decl.binding.is_some()
                        || fields.iter().enumerate().any(|(i, v)| {
                            let old = self.uniforms[prior.first+i].symbol;
                            old.name != v.name || old.ty != v.ty || old.size != v.size
                                || old.array != v.array || old.member.offset != v.member.offset
                                || old.member.row_major != v.member.row_major
                        }) {
                        return Err(b"uniform block declaration mismatch");
                    }
                    k
                } else {
                    if self.n + fields.len() > MAX { return Err(b"too many uniforms"); }
                    let k = self.block_count;
                    for element in 0..decl.count {
                        self.blocks[k+element] = LinkedBlock { decl, first: self.n, element, stages: 0,
                            binding: decl.binding.map_or(0, |b| b + element) };
                    }
                    self.block_count += decl.count;
                    for mut symbol in fields.iter().copied() {
                        symbol.member.block = k;
                        self.uniforms[self.n] = Entry { symbol, location: usize::MAX, slot: 0 };
                        self.n += 1;
                    }
                    k
                };
                for b in &mut self.blocks[base..base+decl.count] { b.stages |= 1 << stage; }
                let first = self.blocks[base].first;
                for flags in &mut self.uniform_stages[first..first+decl.members] { *flags |= 1 << stage; }
                for i in decl.first..decl.first+decl.members { self.map[stage][i] = base; }
            }
            if count == 0 && variables == 0 { continue; }
            // Only gather values the compiled expressions actually read.
            for (i, op) in unit.code[..unit.end].iter().enumerate() {
                if op.op != READ { continue; }
                let d = op.data as usize;
                let v = unit.names[d & 255];
                if v.kind != MEMBER { continue; }
                let block = self.map[stage][d & 255] + (d >> 16);
                let offset = v.member.offset + ((d >> 8) & 255) * v.member.stride;
                if let Some(r) = self.reads[..self.read_count].iter().find(|r| r.block == block && r.offset == offset) {
                    self.read_slots[stage][i] = r.slot as u8;
                    continue;
                }
                if slot + v.ty.cols as usize > 128 { return Err(b"uniform store exceeds 128 vectors"); }
                self.read_slots[stage][i] = slot as u8;
                self.reads[self.read_count] = BlockRead { block, offset, slot, ty: v.ty,
                    row_major: v.member.row_major, matrix_stride: v.member.matrix_stride / 4 };
                self.read_count += 1;
                slot += v.ty.cols as usize;
            }
        }
        Ok(())
    }

    unsafe fn gather_blocks(&mut self, s: &mut State) -> bool {
        let storage = self.storage[..self.storage_count].iter().enumerate()
            .map(|(i, b)| (self.blocks.len() + i, b));
        for (index, b) in self.blocks[..self.block_count].iter().enumerate().chain(storage) {
            let Some(ptr) = buffer::shader_block(s, b.binding, b.decl.size as u32, b.decl.storage)
                else { return false; };
            for r in self.reads[..self.read_count].iter().filter(|r| r.block == index) {
                for c in 0..r.ty.cols as usize {
                    for row in 0..r.ty.rows as usize {
                        let word = if r.row_major { row * r.matrix_stride + c } else { c * r.matrix_stride + row };
                        self.data[4 * (r.slot + c) + row] = if ptr == 0 { 0 } else {
                            ((ptr as *const u32).add(r.offset / 4 + word)).read_unaligned()
                        };
                    }
                }
            }
        }
        true
    }
}

const INTERLEAVED: u32 = 0x8c8c;
const SEPARATE: u32 = 0x8c8d;
const FEEDBACK_VARYINGS: u32 = 0x92f4;

// Keep the next link's NUL-delimited names independent of the executable.
// A failed link must leave the previous varying queries intact.
#[no_mangle]
pub unsafe extern "C" fn glsl_feedback(
    s: &mut State, id: u32, mode: u32, count: usize, src: *const u8, bytes: usize,
) {
    let Some(p) = lookup(s, id, PR) else { return; };
    if !matches!(mode, INTERLEAVED | SEPARATE) {
        fail(s, BAD_ENUM);
        return;
    }
    if mode == SEPARATE && count > 4 {
        fail(s, VALUE);
        return;
    }
    let names = if bytes == 0 { 0 } else {
        let ptr = reserve(bytes);
        if ptr == 0 {
            fail(s, MEMORY);
            return;
        }
        core::ptr::copy_nonoverlapping(src, ptr as *mut u8, bytes);
        ptr
    };
    give((*p).feedback_names);
    (*p).feedback_names = names;
    (*p).feedback_bytes = bytes;
    (*p).separate = mode == SEPARATE;
}

#[derive(Clone, Copy)]
struct FeedbackVarying {
    name: u32,
    len: usize,
    ty: Option<Ty>, // None for gl_SkipComponents and gl_NextBuffer.
    size: u8,
    buffer: usize,
    offset: u32,
}
impl FeedbackVarying {
    fn name(&self) -> &[u8] {
        unsafe { core::slice::from_raw_parts(self.name as *const u8, self.len) }
    }
}

struct FeedbackLayout {
    storage: u32,
    count: usize,
    separate: bool,
    strides: [u32; 4],
    buffers: usize,
}
impl FeedbackLayout {
    fn variables(&self, buffer: usize) -> impl Iterator<Item = u32> + '_ {
        self.varyings().iter().enumerate()
            .filter(move |(_, v)| v.buffer == buffer && v.ty.is_some())
            .map(|(index, _)| index as u32)
    }

    fn varyings(&self) -> &[FeedbackVarying] {
        if self.count == 0 { return &[]; }
        unsafe { core::slice::from_raw_parts(self.storage as *const FeedbackVarying, self.count) }
    }

    // Shader offsets take precedence over the pending API list. A buffer
    // or stride alone does not select an output for capture.
    unsafe fn declared(&mut self, vertex: &Unit) -> Result<(), &'static [u8]> {
        let outputs = || vertex.symbols().iter().filter(|v| v.kind == OUT);
        let count = outputs().filter(|v| v.xfb.offset.is_some()).count();
        if count == 0 { return Ok(()); }

        self.storage = reserve(count * size_of::<FeedbackVarying>());
        if self.storage == 0 { return Err(b"no space for transform feedback varyings"); }
        let records = core::slice::from_raw_parts_mut(self.storage as *mut FeedbackVarying, count);
        let defaults = vertex.output_layout;
        let mut strides = [None; 4];
        if let Some(buffer) = defaults.buffer.filter(|&b| b < 4) {
            strides[buffer] = defaults.stride;
        }
        for v in outputs() {
            let buffer = v.xfb.buffer.or(defaults.buffer).unwrap_or(0);
            if buffer < 4 && v.xfb.stride.is_some() {
                strides[buffer] = v.xfb.stride;
            }
            let Some(offset) = v.xfb.offset else { continue; };
            if buffer >= 4 || offset % 4 != 0 {
                return Err(b"invalid transform feedback buffer or offset");
            }
            // The executable retains this compiled unit for its whole lifetime.
            let name = short(&v.name);
            // At most MAX symbols. Insert in query order as we go.
            let at = records[..self.count].partition_point(|v| (v.buffer, v.offset) < (buffer, offset));
            records.copy_within(at..self.count, at + 1);
            records[at] = FeedbackVarying {
                name: name.as_ptr() as u32, len: name.len(), ty: Some(v.ty),
                size: v.size, buffer, offset,
            };
            self.count += 1;
        }
        for v in records {
            let end = &mut self.strides[v.buffer];
            if v.offset < *end { return Err(b"overlapping transform feedback outputs"); }
            let bytes = 4 * v.ty.unwrap().rows as u32 * v.size as u32;
            *end = v.offset.checked_add(bytes).ok_or(&b"transform feedback offset overflow"[..])?;
            self.buffers = v.buffer + 1;
        }
        for (end, stride) in self.strides.iter_mut().zip(strides) {
            if *end == 0 { continue; }
            let stride = stride.unwrap_or(*end);
            if stride < *end || stride % 4 != 0 {
                return Err(b"invalid transform feedback stride");
            }
            *end = stride;
        }
        Ok(())
    }

    unsafe fn link(&mut self, o: &Object, vertex: &Unit) -> Result<(), &'static [u8]> {
        // At most four 64-component buffers and three separators can fit.
        let bytes = o.feedback_bytes;
        let src = core::slice::from_raw_parts(o.feedback_names as *const u8, bytes);
        let count = src.iter().filter(|&&c| c == 0).count();
        if count > 4 * 64 + 3 { return Err(b"too many transform feedback varyings"); }
        let records = count * size_of::<FeedbackVarying>();
        self.storage = reserve(records + bytes);
        if self.storage == 0 { return Err(b"no space for transform feedback varyings"); }
        let names = (self.storage as *mut u8).add(records);
        core::ptr::copy_nonoverlapping(src.as_ptr(), names, bytes);
        let text = input(names, bytes).ok_or(&b"invalid feedback name"[..])?;
        self.separate = o.separate;
        self.buffers = 1;
        for name in text.split_terminator('\0') {
            let buffer = if self.separate { self.count } else { self.buffers - 1 };
            let next = name == "gl_NextBuffer";
            let skip = match name {
                "gl_SkipComponents1" => 1,
                "gl_SkipComponents2" => 2,
                "gl_SkipComponents3" => 3,
                "gl_SkipComponents4" => 4,
                _ => 0,
            };
            let (ty, size, words) = if next || skip != 0 {
                if self.separate { return Err(b"feedback gaps require interleaved buffers"); }
                (None, skip, skip as u32)
            } else {
                if self.varyings().iter().any(|v| v.name() == name.as_bytes()) {
                    return Err(b"transform feedback varying is named twice");
                }
                // Only built-ins referenced by the stage are in JS's output
                // map. The live vertex grammar has scalar and vector outputs.
                let ty = match name {
                    "gl_Position" if vertex.builtins.contains(&Some("gl_Position")) => V4,
                    _ => {
                        let Some(v) = vertex.symbols().iter()
                            .find(|v| v.kind == OUT && short(&v.name) == name.as_bytes())
                        else { return Err(b"transform feedback varying is not a vertex output"); };
                        v.ty
                    }
                };
                (Some(ty), 1, ty.rows as u32)
            };
            self.buffers = buffer + 1 + next as usize;
            if self.buffers > 4 { return Err(b"too many transform feedback buffers"); }
            let offset = if next { 0 } else { self.strides[buffer] };
            self.strides[buffer] += words * 4;
            let limit = if self.separate { 16 } else { 256 };
            if self.strides[buffer] > limit {
                return Err(b"too many transform feedback components");
            }
            (self.storage as *mut FeedbackVarying).add(self.count).write(FeedbackVarying {
                name: name.as_ptr() as u32, len: name.len(), ty, size, buffer, offset,
            });
            self.count += 1;
        }
        Ok(())
    }
}

unsafe fn build(s: &State, o: &Object, e: &mut Executable) -> Result<(), &'static [u8]> {
    for &id in &o.attached[..o.count] {
        let sh = &*object(s, id);
        if sh.compiled == 0 {
            return Err(b"shader not compiled");
        }
        // A compute program owns its own immutable unit. Reuse the
        // storage-capable stage's resource linker and reflection tables.
        if sh.kind == COMPUTE {
            if o.count != 1 {return Err(b"compute and graphics stages cannot be mixed");}
            let u = &*(sh.compiled as *const Unit);
            let Some(k) = (u.kernel as *const compute::Kernel).as_ref() else {return Err(b"unsupported compute module")};
            if !k.declared || k.group.iter().product::<u32>() > 256 {
                return Err(b"missing or oversized compute work group");
            }
        }
        let stage = (sh.kind != VERTEX) as usize;
        if e.units[stage] != 0 {
            return Err(b"multiple main functions");
        }
        e.units[stage] = sh.compiled;
        (*(sh.compiled as *mut Unit)).refs += 1;
    }
    if e.units == [0, 0] {
        return Err(b"no compiled stage");
    }
    link_units(e, Some(o), &mut [0; 64])
}

unsafe fn link_units(e: &mut Executable, program: Option<&Object>,
    conflict: &mut Name) -> Result<(), &'static [u8]> {
    // Pipeline links use shader declarations without program API bindings.
    let (bindings, frag_bindings) = program.map_or((0, 0), |o| (o.bindings, o.frag_bindings));
    if e.units[0] != 0 {
        let vertex = &*(e.units[0] as *const Unit);
        e.feedback.declared(vertex)?;
        if let Some(o) = program.filter(|o| e.feedback.count == 0 && o.feedback_names != 0) {
            e.feedback.link(o, vertex)?;
        }
    }
    if !e.units.contains(&0) {
        let v = e.unit(0);
        let f = e.unit(1);
        if f.uses_color && v.color == 0 || f.tex_mask & !v.tex_mask != 0 {
            return Err(b"missing vertex output");
        }
    }
    let mut slot = 0;
    let mut location = 0;
    let mut varying = 0;
    let mut fixed_attrs = 0;
    let mut mask = 0u32;
    for stage in 0..2 {
        if e.units[stage] == 0 {
            continue;
        }
        let unit = &*(e.units[stage] as *const Unit);
        e.stage_info[stage] = unit.stage_info(&mut e.subroutine_slots[stage])?;
        if stage == 1 {
            if unit.writes_data() && unit.result != 0 {
                return Err(b"fragment shader writes both gl_FragColor and gl_FragData");
            }
            e.link_outputs(unit, (frag_bindings as *const Bindings).as_ref())?;
        }
        for (i, &v) in unit.symbols().iter().enumerate() {
            match v.kind {
                COUNTER if v.used && stage == 0 => return Err(b"vertex atomic counters unsupported"),
                UNIFORM if v.used => {
                    if let Some(k) = e.entries(false).iter().position(|p| p.symbol.name == v.name) {
                        e.uniform_stages[k] |= 1 << stage;
                        let prior = e.uniforms[k];
                        let a = prior.symbol;
                        if v.ty != a.ty || v.size != a.size || v.array != a.array {
                            *conflict = v.name;
                            return Err(b"uniform type mismatch");
                        }
                        let at = prior.slot;
                        if let Some(init) = v.initial {
                            if a.initial.is_some_and(|x| x != init) {
                                return Err(b"uniform initializer mismatch");
                            }
                            e.data[4 * at..4 * at + 4].copy_from_slice(&init);
                        }
                        e.map[stage][i] = at;
                        continue;
                    }
                    if slot >= 128 {
                        return Err(b"uniform store exceeds 128 vectors");
                    }
                    if let Some(init) = v.initial {
                        e.data[4 * slot..4 * slot + 4].copy_from_slice(&init);
                    }
                    if e.n == MAX {
                        return Err(b"too many uniforms");
                    }
                    if v.ty.base >= IMAGE {
                        if e.samples >= 8 {
                            return Err(b"too many samplers");
                        }
                        if v.ty.base == CUBE_MAP {
                            e.cubes |= 1 << e.samples;
                        }
                        e.samplers[e.samples] = slot;
                        e.samples += 1;
                    }
                    e.uniform_stages[e.n] = if unit.kernel!=0 {32} else {1 << stage};
                    e.uniforms[e.n] = Entry {
                        symbol: v,
                        location,
                        slot,
                    };
                    e.n += 1;
                    e.map[stage][i] = slot;
                    location += v.size as usize;
                    slot += v.size as usize * v.ty.cols as usize;
                    if slot > 128 {
                        return Err(b"uniform store exceeds 128 vectors");
                    }
                }
                ATTRIB if v.used => {
                    let mut loc = v.location as usize;
                    if loc == 255 && bindings != 0 {
                        let b = &*(bindings as *const Bindings);
                        if let Some(x) = b.iter().find(|x| x.0 == v.name) {
                            loc = x.1 as usize;
                        }
                    }
                    if loc != 255 {
                        if mask & (1 << loc) != 0 {
                            return Err(b"attribute location conflict");
                        }
                        mask |= 1 << loc;
                    }
                    if e.a == 16 {
                        return Err(b"too many attributes");
                    }
                    // The JS linker lists explicitly placed inputs before automatic ones.
                    let at = if loc == 255 {
                        e.a
                    } else {
                        e.attrs.copy_within(fixed_attrs..e.a, fixed_attrs + 1);
                        fixed_attrs += 1;
                        fixed_attrs - 1
                    };
                    e.attrs[at] = Entry {
                        symbol: v,
                        location: loc,
                        slot: i,
                    };
                    e.a += 1;
                }
                OUT if v.assigned != 0 => {
                    while unit.tex_mask & (1 << varying) != 0 {
                        varying += 1;
                    }
                    if varying >= 8 {
                        return Err(b"too many varyings");
                    }
                    e.map[stage][i] = varying;
                    varying += 1;
                }
                IN if v.used => {
                    if e.units[0] == 0 {
                        return Err(b"missing vertex varying");
                    }
                    let Some(k) = e.unit(0).symbols().iter().position(|a| {
                        a.kind == OUT && a.name == v.name && a.ty == v.ty && a.assigned != 0
                    }) else {
                        return Err(b"missing or incompatible varying");
                    };
                    e.map[stage][i] = e.map[0][k];
                }
                _ => (),
            }
        }
    }
    if e.units[0] != 0 {
        mask |= e.unit(0).attribute_mask;
    }
    for a in &mut e.attrs[..e.a] {
        if a.location == 255 {
            a.location = mask.trailing_ones() as usize;
            if a.location >= 16 {
                return Err(b"too many attributes");
            }
            mask |= 1 << a.location;
        }
        e.map[0][a.slot] = a.location;
    }
    e.link_blocks(slot)?;
    if e.units[1] != 0 { e.link_counters(&*(e.units[1] as *const Unit))?; }
    Ok(())
}
unsafe fn update_link(s: &mut State, id: u32, old: u32, new: u32, staged: bool) {
    if id == s[CURRENT] { s[ACTIVE] = new; }
    if !staged || s[TABLE] == 0 { return; }
    for pipeline in &mut (*(s[TABLE] as *mut Table)).pipeline_exes {
        if pipeline.active == old { pipeline.active = new; }
        if pipeline.stages.contains(&old) {
            pipeline.invalidate();
            for exe in &mut pipeline.stages {
                if *exe == old { *exe = new; }
            }
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_link(s: &mut State, id: u32) {
    if id != 0 && id == s[CURRENT] && buffer::feedback_running(s) { fail(s, OP); return; }
    reset_choices(s);
    let Some(p) = lookup(s, id, PR) else {
        return;
    };
    let o = &mut *p;
    let attached = &o.attached[..o.count];
    let binaries = attached.iter().filter(|&&id| (*object(s, id)).spirv != 0).count();
    if binaries != 0 && (binaries != o.count || attached.iter().any(|&id| (*object(s, id)).compiled == 0)) {
        o.valid = false;
        o.linked = false;
        if binaries != o.count {
            o.message(b"ERROR: SPIR-V shaders and shaders from source are attached together\n");
        } else {
            // Only report shaders that still lack a compiled unit.
            o.log.fill(0);
            let mut at = 0;
            for &id in attached {
                if (*object(s, id)).compiled != 0 { continue; }
                at += diagnostic(&mut o.log[at..], b"ERROR: shader ", id as usize,
                    b" is not compiled\n");
            }
        }
        return;
    }
    let ptr = reserve(size_of::<Executable>());
    if ptr == 0 {
        o.linked = false;
        o.valid = false;
        o.message(b"no space for executable");
        fail(s, MEMORY);
        return;
    }
    let e = &mut *(ptr as *mut Executable);
    e.refs = 1;
    e.program = id;
    o.valid = false;
    if let Err(msg) = build(s, o, e) {
        drop_exe(ptr);
        o.message(msg);
        o.linked = false;
        // Reflection still sees the last executable until replacement or deletion.
        return;
    }
    e.serial = next_serial(s);
    // Current contexts and staged programs retain different things. All
    // references to the previous executable must move before it is freed.
    let staged = o.exe != 0 && (*(o.exe as *const Executable)).refs > 1;
    update_link(s, id, o.exe, ptr, staged);
    texture::for_each_member(s, |peer| update_link(peer, id, o.exe, ptr, staged));
    if staged {
        let old = &mut *(o.exe as *mut Executable);
        e.refs = old.refs;
        old.refs = 1;
    }
    drop_exe(o.exe);
    o.exe = ptr;
    o.linked = true;
    o.message(b"");
}
#[no_mangle]
pub unsafe extern "C" fn glsl_create_shader_program(
    s: &mut State, kind: u32, src: *const u8, n: i32,
) -> u32 {
    if n < 0 {
        fail(s, if s[immediate::ACTIVE] != 0 { OP } else { VALUE });
        return 0;
    }
    let shader = glsl_create(s, false, kind);
    if shader == 0 {
        return 0;
    }
    glsl_source(s, shader, src, n);
    let sh = object(s, shader);
    if (*sh).bytes != n as u32 {
        glsl_delete(s, shader, SH);
        return 0;
    }
    glsl_compile(s, shader);
    let program = glsl_create(s, true, 0);
    if program != 0 {
        let p = object(s, program);
        (*p).separable = true;
        if (*sh).compiled != 0 {
            // The executable retains the compiled unit after detachment.
            glsl_attach(s, program, shader, false);
            glsl_link(s, program);
            glsl_attach(s, program, shader, true);
        } else {
            // Compilation failure still returns a program with the shader diagnostic.
            (*p).log = (*sh).log;
        }
    }
    glsl_delete(s, shader, SH);
    program
}
#[no_mangle]
pub unsafe extern "C" fn glsl_validate(s: &mut State, id: u32) {
    let Some(p) = lookup(s, id, PR) else {
        return;
    };
    let o = &mut *p;
    o.valid = o.linked && (&*(o.exe as *const Executable)).valid_samplers();
    if !o.linked {
        o.message(b"program is not linked");
    } else if !o.valid {
        o.message(b"conflicting or unsupported sampler units");
    } else {
        o.message(b"");
    }
}
pub unsafe fn use_program(s: &mut State, id: u32) {
    if buffer::feedback_running(s) { fail(s, OP); return; }
    reset_choices(s);
    let ptr = if id == 0 {
        0
    } else {
        let Some(p) = lookup(s, id, PR) else {
            return;
        };
        if !(*p).linked {
            fail(s, OP);
            return;
        }
        (*p).exe
    };
    let old = s[CURRENT];
    s[CURRENT] = id;
    s[ACTIVE] = ptr;
    if old != id {
        if id != 0 { (*object(s, id)).refs += 1; }
        leave_program(s, old);
    }
}
fn bound(s: &State) -> Option<&Pipeline> {
    let t = unsafe { (s[TABLE] as *const Table).as_ref()? };
    Some(&t.pipeline_exes[t.bound_pipeline as usize])
}

pub fn running(s: &State) -> bool {
    s[CURRENT] != 0 || bound(s).is_some_and(|p| p.stages != [0, 0])
}

pub unsafe fn feedback_strides(s: &mut State) -> Option<&[u32; 4]> {
    // Begin may precede the pipeline's first draw or validation.
    if s[CURRENT] == 0 {
        let t = (s[TABLE] as *mut Table).as_mut()?;
        let p = &mut t.pipeline_exes[t.bound_pipeline as usize];
        if p.stages[0] == 0 || !link_pipeline(s, p) { return None; }
    }
    let layout = &active(s)?.feedback;
    (layout.count != 0).then_some(&layout.strides)
}

pub fn active(s: &State) -> Option<&Executable> {
    let ptr = if s[CURRENT] != 0 { s[ACTIVE] } else { bound(s)?.combined };
    unsafe { (ptr as *const Executable).as_ref() }
}

// Validation links the named pipeline without changing bindings or gathering
// uniforms. Only a draw reports a failed link as INVALID_OPERATION.
unsafe fn link_pipeline(s: &mut State, p: &mut Pipeline) -> bool {
    if p.combined != 0 { return true; }
    let owners = p.stages.map(|ptr| (ptr as *const Executable).as_ref());
    let ptr = reserve(size_of::<Executable>());
    if ptr == 0 { fail(s, MEMORY); return false; }
    let e = &mut *(ptr as *mut Executable);
    e.refs = 1;
    for (stage, owner) in owners.iter().enumerate() {
        if let Some(src) = owner {
            e.units[stage] = src.units[stage];
            if e.units[stage] != 0 { (*(e.units[stage] as *mut Unit)).refs += 1; }
        }
    }
    let mut conflict = [0; 64];
    if let Err(message) = link_units(e, None, &mut conflict) {
        drop_exe(ptr);
        if conflict[0] != 0 {
            p.error(s, &[b"ERROR: uniform '", short(&conflict),
                b"' has a different type in the two shaders\n"]);
        } else {
            p.error(s, &[b"ERROR: ", message, b"\n"]);
        }
        return false;
    }
    // Keep the locations assigned when each separable program linked.
    if let Some(v) = owners[0] {
        for attr in v.entries(true) { e.map[0][attr.slot] = attr.location; }
    }
    if let Some(f) = owners[1] {
        e.outputs = f.outputs;
        e.output_count = f.output_count;
    }
    e.serial = next_serial(s);
    p.combined = ptr;
    p.clear_log();
    true
}

unsafe fn pipeline_draw(s: &mut State) -> u32 {
    let t = &mut *(s[TABLE] as *mut Table);
    let p = &mut t.pipeline_exes[t.bound_pipeline as usize];
    if !link_pipeline(s, p) {
        fail(s, OP);
        return 0;
    }
    let owners = p.stages.map(|ptr| (ptr as *const Executable).as_ref());
    let e = &mut *(p.combined as *mut Executable);
    // Copy vertex last so it owns any uniforms shared by both stages.
    for (stage, owner) in owners.iter().enumerate().rev() {
        let Some(src) = owner.filter(|src| src.units[stage] != 0) else { continue };
        for (i, v) in src.unit(stage).symbols().iter().enumerate() {
            if v.kind != UNIFORM || !v.used { continue; }
            let dst = e.map[stage][i];
            let from = 4 * src.map[stage][i];
            let n = 4 * v.size as usize * v.ty.cols as usize;
            e.data[4*dst..4*dst+n].copy_from_slice(&src.data[from..from+n]);
        }
        if stage == 1 {
            for (dst, from) in e.storage[..e.storage_count].iter_mut().zip(&src.storage[..src.storage_count]) {
                dst.binding = from.binding;
            }
        }
        for block in &mut e.blocks[..e.block_count] {
            if block.stages.trailing_zeros() as usize != stage { continue; }
            if let Some(b) = src.blocks().iter().find(|b|
                b.decl.name == block.decl.name && b.element == block.element) {
                block.binding = b.binding;
            }
        }
    }
    p.combined
}
pub fn reads_vertex_id(s: &State) -> bool {
    let Some(e) = active(s).filter(|e| e.units[0] != 0) else {
        return false;
    };
    let unit = e.unit(0);
    unit.code[1..unit.end]
        .iter()
        .any(|v| v.op == DRAW_PARAMETER && v.data == 0)
}

pub const START: usize = WORDS;
pub fn word(s: &State, i: usize) -> u32 {
    active(s).unwrap().data[i]
}
// Samplers and subroutine choices affect shader text. Keep ordinary uniform writes
// out of the pipeline key. All active data is gathered at draw time.
pub unsafe fn select(s: &mut State) -> bool {
    let ptr = if s[CURRENT] != 0 { s[ACTIVE] } else { pipeline_draw(s) };
    let Some(e) = (ptr as *mut Executable).as_mut() else { return false; };
    // Counter calls are reflected, but have no storage binding in WGSL yet.
    if e.kernel().is_some() || e.counters.count != 0 || !e.valid_samplers() {
        fail(s, OP);
        return false;
    }
    if !e.gather_blocks(s) { return false; }
    let mut units = 0u32;
    for i in 0..e.samples {
        units |= e.data[4 * e.samplers[i]] << (i * 4);
    }
    let serial = 0x80000000 | e.serial;
    let v = e.units[0] != 0;
    let f = e.units[1] != 0;
    s[PROGRAM_V] = if v { serial } else { 0 };
    s[PROGRAM_F] = if f { serial } else { 0 };
    s[UNITS_KEY] = units;
    s[5841] = 0;
    s[5843] = 0;
    true
}
pub const UNITS_KEY: usize = 5849;

unsafe fn linked(s: &mut State, id: u32) -> Option<*mut Executable> {
    let p = lookup(s, id, PR)?;
    if !(*p).linked {
        fail(s, OP);
        return None;
    }
    Some((*p).exe as *mut Executable)
}
#[no_mangle]
// Bridge selectors: uniform, attribute, fragment location, fragment index.
pub unsafe extern "C" fn glsl_location(
    s: &mut State,
    id: u32,
    kind: u32,
    src: *const u8,
    n: usize,
) -> i32 {
    let Some(e) = linked(s, id) else {
        return -1;
    };
    let Some(text) = input(src, n) else {
        return -1;
    };
    location_of(&*e, kind, text)
}

fn location_of(exe: &Executable, kind: u32, text: &str) -> i32 {
    let (base, index) = if let Some((a, b)) = text.split_once('[') {
        let Some(k) = b.strip_suffix(']').and_then(|v| {
            if v.bytes().all(|c| c.is_ascii_digit()) {
                v.parse::<usize>().ok()
            } else {
                None
            }
        }) else {
            return -1;
        };
        (a, Some(k))
    } else {
        (text, None)
    };
    let entries = if kind >= 2 {
        &exe.outputs[..exe.output_count]
    } else {
        exe.entries(kind == 1)
    };
    for entry in entries {
        if !matches!(entry.symbol.kind, MEMBER | COUNTER) && short(&entry.symbol.name) == base.as_bytes() {
            let i = index.unwrap_or(0);
            if i >= entry.symbol.size as usize || index.is_some() && !entry.symbol.array {
                return -1;
            }
            return if kind == 3 {
                entry.symbol.output_index as i32
            } else {
                (entry.location + i) as i32
            };
        }
    }
    -1
}
// Program interface queries use only a successful current link, unlike
// glGetActiveUniform, which can still inspect the last executable.
const UNIFORMS: u32 = 0x92e1;
const INPUTS: u32 = 0x92e3;
const OUTPUTS: u32 = 0x92e4;
const BUFFER_VARIABLES: u32 = 0x92e5;
const STORAGE_BLOCKS: u32 = 0x92e6;
const COUNTERS: u32 = 0x92c0;
const FEEDBACK_BUFFERS: u32 = 0x8c8e;
const BAD_ENUM: u32 = 0x500;

fn member_property(member: Option<Member>, field: u32) -> i32 {
    let Some(m) = member else { return if field == 4 { 0 } else { -1 }; };
    match field {
        0 => m.block as i32,
        1 => m.offset as i32,
        2 => m.stride as i32,
        3 => m.matrix_stride as i32,
        _ => m.row_major as i32,
    }
}

enum SpecialResource<'a> {
    Varying(&'a FeedbackVarying),
    Buffer(&'a FeedbackLayout, usize),
    Counters(CounterBuffer),
    Storage(&'a LinkedBlock),
}

struct Resource<'a> {
    special: Option<SpecialResource<'a>>,
    member: Option<Member>,
    base: &'a [u8],
    ty: Ty,
    size: u8,
    array: bool,
    location: i32,
    index: i32,
    stages: u8,
}

impl<'a> Resource<'a> {
    fn variable(symbol: &'a Symbol, stages: u8) -> Self {
        Self {
            special: None,
            member: matches!(symbol.kind, MEMBER | COUNTER).then_some(symbol.member),
            base: short(&symbol.name),
            ty: symbol.ty,
            size: symbol.size,
            array: symbol.array,
            location: -1,
            index: -1,
            stages,
        }
    }

    fn builtin(name: &'static str, stages: u8) -> Self {
        let array = name == "gl_TexCoord";
        Self {
            special: None,
            member: None,
            base: name.as_bytes(),
            ty: V4,
            size: if array { 8 } else { 1 },
            array,
            location: -1,
            index: -1,
            stages,
        }
    }

    fn name_length(&self) -> usize {
        self.base.len() + 3 * self.array as usize + 1
    }

    unsafe fn write_name(&self, out: *mut u8) -> usize {
        core::ptr::copy_nonoverlapping(self.base.as_ptr(), out, self.base.len());
        if let Some(SpecialResource::Storage(b)) = self.special {
            return b.name(core::slice::from_raw_parts_mut(out, 67));
        }
        if self.array {
            core::ptr::copy_nonoverlapping(b"[0]".as_ptr(), out.add(self.base.len()), 3);
        }
        self.name_length() - 1
    }

    fn gl_type(&self) -> u32 {
        match self.special {
            Some(SpecialResource::Varying(v)) => v.ty.map_or(0, Ty::gl),
            _ => self.ty.gl(),
        }
    }

    fn property(&self, interface: u32, key: u32) -> Option<i32> {
        if let Some(SpecialResource::Varying(v)) = self.special {
            return Some(match key {
                0x92f9 => self.name_length() as i32,
                0x92fa => self.gl_type() as i32,
                0x92fb => self.size as i32,
                0x92fc => v.offset as i32,
                0x934b => v.buffer as i32,
                _ => return None,
            });
        }
        Some(match key {
            0x92f9 => self.name_length() as i32,
            0x92fa => self.ty.gl() as i32,
            0x92fb => self.size as i32,
            0x92fc..=0x9300 if matches!(interface, UNIFORMS | BUFFER_VARIABLES) =>
                member_property(self.member, match key {
                    0x92fc => 1, // OFFSET precedes BLOCK_INDEX in the resource API.
                    0x92fd => 0,
                    _ => key - 0x92fc,
                }),
            0x930c if interface == BUFFER_VARIABLES => self.size as i32,
            0x930d if interface == BUFFER_VARIABLES => self.member?.stride as i32,
            0x9301 if interface == UNIFORMS => if self.ty.base == ATOMIC { 0 } else { -1 },
            0x9306 => (self.stages & 1) as i32,
            0x930a => ((self.stages >> 1) & 1) as i32,
            0x930b => ((self.stages >> 5) & 1) as i32,
            0x9307..=0x9309 => 0,
            0x930e if interface != BUFFER_VARIABLES => self.location,
            0x930f if interface == OUTPUTS => self.index,
            0x92e7 | 0x934a if matches!(interface, INPUTS | OUTPUTS) => 0,
            _ => return None,
        })
    }
}

impl Executable {
    fn resources(&self, interface: u32) -> impl Iterator<Item = Resource<'_>> {
        let entries = match interface {
            UNIFORMS => self.entries(false),
            INPUTS => self.entries(true),
            OUTPUTS => &self.outputs[..self.output_count],
            _ => &[],
        };
        let linked = entries.iter().enumerate().map(move |(k, entry)| {
            let stages = match interface {
                UNIFORMS => self.uniform_stages[k],
                INPUTS => 1,
                _ => 2,
            };
            Resource {
                location: entry.location as i32,
                index: entry.symbol.output_index as i32,
                ..Resource::variable(&entry.symbol, stages)
            }
        });

        // A single-stage program exposes its unpaired varyings and built-ins.
        let vertex = (self.units[0] != 0).then(|| self.unit(0));
        let fragment = (self.units[1] != 0).then(|| self.unit(1));
        let boundary = match interface {
            OUTPUTS if fragment.is_none() => vertex,
            INPUTS if vertex.is_none() => fragment,
            _ => None,
        };
        let stages = if interface == OUTPUTS { 1 } else { 2 };
        let varyings = boundary.into_iter().flat_map(Unit::symbols)
            .filter(|v| v.kind == OUT && v.assigned != 0 || v.kind == IN && v.used)
            .map(move |v| Resource::variable(v, stages));
        let builtins = boundary.into_iter().flat_map(|u| u.builtins.iter().flatten())
            .map(move |name| Resource::builtin(name, stages));
        let color = (interface == OUTPUTS && fragment.is_some_and(|u| u.result != 0))
            .then(|| Resource::builtin("gl_FragColor", 2));
        let mask = if interface == INPUTS { vertex.map_or(0, |v| v.attribute_mask) } else { 0 };
        let attributes = [
            (0, "gl_Vertex"), (3, "gl_Color"), (8, "gl_MultiTexCoord0"),
            (9, "gl_MultiTexCoord1"), (10, "gl_MultiTexCoord2"), (11, "gl_MultiTexCoord3"),
            (12, "gl_MultiTexCoord4"), (13, "gl_MultiTexCoord5"), (14, "gl_MultiTexCoord6"),
            (15, "gl_MultiTexCoord7"),
        ].into_iter().filter(move |(k, _)| mask & (1 << k) != 0)
            .map(|(_, name)| Resource::builtin(name, 1));
        let feedback = &self.feedback;
        let captured = (interface == FEEDBACK_VARYINGS).then_some(feedback)
            .into_iter().flat_map(FeedbackLayout::varyings)
            .map(|v| Resource {
                special: Some(SpecialResource::Varying(v)),
                base: v.name(),
                size: v.size,
                ..Resource::builtin("", 0)
            });
        let buffers = (0..if interface == FEEDBACK_BUFFERS { feedback.buffers } else { 0 })
            .map(move |i| Resource {
                special: Some(SpecialResource::Buffer(feedback, i)),
                ..Resource::builtin("", 0)
            });
        let counters = (interface == COUNTERS && self.counters.count != 0).then(|| Resource {
            special: Some(SpecialResource::Counters(self.counters)),
            ..Resource::builtin("", 0)
        });
        let storage = &self.storage[..self.storage_count];
        let blocks = storage.iter().filter(move |_| interface == STORAGE_BLOCKS)
            .map(|b| Resource {
                special: Some(SpecialResource::Storage(b)),
                base: short(&b.decl.name), array: b.decl.array,
                ..Resource::builtin("", 2)
            });
        let variables = storage.iter().enumerate()
            .filter(move |(_, b)| interface == BUFFER_VARIABLES && b.element == 0)
            .flat_map(move |(i, b)| {
                let start = b.decl.first;
                self.unit(1).names[start..start + b.decl.members].iter().map(move |v| {
                    let mut r = Resource::variable(v, b.stages);
                    r.member.as_mut().unwrap().block = i;
                    r
                })
            });
        linked.chain(blocks).chain(variables).chain(counters).chain(varyings).chain(builtins).chain(color).chain(attributes)
            .chain(captured).chain(buffers)
    }
}

unsafe fn resource_list<'a>(
    s: &mut State,
    id: u32,
    interface: u32,
    named: bool,
) -> Option<impl Iterator<Item = Resource<'a>>> {
    let program = &*lookup(s, id, PR)?;
    match interface {
        COUNTERS | FEEDBACK_BUFFERS if !named => (),
        0x92e1..=0x92e6 | 0x92e8..=0x92f4 => (),
        _ => {
            fail(s, BAD_ENUM);
            return None;
        }
    }
    let exe = program.linked.then(|| &*(program.exe as *const Executable));
    Some(exe.into_iter().flat_map(move |e| e.resources(interface)))
}

fn shader_stage(s: &mut State, kind: u32) -> Option<usize> {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return None;
    }
    let stage = match kind {
        VERTEX => 0,
        FRAGMENT => 1,
        0x8e88 | 0x8e87 | 0x8dd9 | 0x91b9 => 2,
        _ => {
            fail(s, BAD_ENUM);
            return None;
        }
    };
    Some(stage)
}

unsafe fn program_stage(s: &mut State, id: u32, kind: u32) -> Option<(*mut Object, usize)> {
    let stage = shader_stage(s, kind)?;
    Some((lookup(s, id, PR)?, stage))
}

unsafe fn reset_choices(s: &State) {
    let ptr = if s[CURRENT] != 0 { s[ACTIVE] } else { bound(s).map_or(0, |p| p.combined) };
    if let Some(e) = (ptr as *mut Executable).as_mut() {
        e.choices = [None, None];
    }
}

// A linked program fixes the order and number of active uniforms. Pack
// their function indices only, ignoring holes and reusing earlier variants.
pub fn choice_key(s: &mut State, mut end: usize) -> usize {
    let Some(e) = active(s) else { return end };
    if e.stage_info.iter().all(|info| info[1] == 0) { return end; }
    let mut key = [0u32; 2 * MAX / 4];
    let mut n = 0;
    for stage in 0..2 {
        if e.stage_info[stage][1] == 0 { continue; }
        for (i, _) in e.unit(stage).subroutine_symbols(SUB_UNIFORM) {
            let f = e.implementation(stage, i).unwrap();
            key[n / 4] |= (e.subroutine_slots[stage][f] as u32) << (8 * (n % 4));
            n += 1;
        }
    }
    for &word in &key[..n.div_ceil(4)] {
        s[end] = word;
        end += 1;
    }
    end
}

unsafe fn current_stage(s: &mut State, kind: u32) -> Option<(*mut Executable, usize)> {
    let stage = shader_stage(s, kind)?;
    if s[CURRENT] != 0 && s[ACTIVE] != 0 {
        return Some((s[ACTIVE] as *mut Executable, stage));
    }
    if let Some(t) = (s[TABLE] as *mut Table).as_mut() {
        let p = &mut t.pipeline_exes[t.bound_pipeline as usize];
        if p.stages != [0, 0] && link_pipeline(s, p) {
            return Some((p.combined as *mut Executable, stage));
        }
    }
    fail(s, OP);
    None
}

impl Executable {
    pub fn implementation(&self, stage: usize, uniform: usize) -> Option<usize> {
        let slots = &self.subroutine_slots[stage];
        let choice = self.choices[stage].as_ref().map(|v| v[slots[uniform] as usize]);
        self.unit(stage).compatible_subroutines(uniform)
            .find(|&i| choice.is_none_or(|index| slots[i] == index as u16))
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_choose_subroutines(
    s: &mut State, kind: u32, src: *const u32, count: usize,
) {
    let Some((ptr, stage)) = current_stage(s, kind) else { return };
    let e = &mut *ptr;
    let locations = e.stage_info.get(stage).map_or(0, |info| info[2] as usize);
    if count != locations {
        fail(s, VALUE);
        return;
    }
    if count == 0 { return; }
    let indices = core::slice::from_raw_parts(src, count);
    let unit = e.unit(stage);
    let slots = &e.subroutine_slots[stage];
    // Even holes between explicit locations must name real functions.
    let mut valid = [false; 256];
    for (i, _) in unit.subroutine_symbols(IMPLEMENTATION) {
        valid[slots[i] as usize] = true;
    }
    if indices.iter().any(|&v| valid.get(v as usize) != Some(&true)) {
        fail(s, VALUE);
        return;
    }
    for (i, _) in unit.subroutine_symbols(SUB_UNIFORM) {
        let index = indices[slots[i] as usize];
        if !unit.compatible_subroutines(i).any(|f| slots[f] as u32 == index) {
            fail(s, OP);
            return;
        }
    }
    let mut choices = [0; 1024];
    for (dst, &index) in choices.iter_mut().zip(indices) { *dst = index as u8; }
    e.choices[stage] = Some(choices);
}

#[no_mangle]
pub unsafe extern "C" fn glsl_chosen_subroutine(s: &mut State, kind: u32, location: usize) -> i32 {
    let Some((ptr, stage)) = current_stage(s, kind) else { return -1 };
    let e = &*ptr;
    if location >= e.stage_info.get(stage).map_or(0, |info| info[2] as usize) {
        fail(s, VALUE);
        return -1;
    }
    if let Some(indices) = &e.choices[stage] { return indices[location] as i32; }
    let slots = &e.subroutine_slots[stage];
    e.unit(stage).subroutine_symbols(SUB_UNIFORM)
        .find(|&(i, _)| slots[i] as usize == location)
        .and_then(|(i, _)| e.implementation(stage, i))
        .map_or(0, |f| slots[f] as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_subroutine_slot(
    s: &mut State, id: u32, kind: u32, uniform: bool, src: *const u8, len: usize,
) -> i32 {
    let Some((p, stage)) = program_stage(s, id, kind) else { return -1 };
    let Some((unit, slots)) = (*p).subroutine_stage(stage) else { return -1 };
    let name = core::slice::from_raw_parts(src, len);
    let symbol = if uniform { SUB_UNIFORM } else { IMPLEMENTATION };
    unit.subroutine_symbols(symbol)
        .find(|(_, v)| short(&v.name) == name)
        .map_or(-1, |(i, _)| slots[i] as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_subroutine_name(
    s: &mut State, id: u32, kind: u32, uniform: bool, index: usize, out: *mut u8,
) -> i32 {
    let Some((p, stage)) = program_stage(s, id, kind) else { return -1 };
    let entry = (*p).subroutine_stage(stage).and_then(|(unit, slots)| {
        // Uniforms use active declaration order, even with explicit locations.
        // Functions use their assigned indices, which can have gaps.
        if uniform {
            unit.subroutine_symbols(SUB_UNIFORM).nth(index)
        } else {
            unit.subroutine_symbols(IMPLEMENTATION).find(|&(i, _)| slots[i] as usize == index)
        }
    });
    let Some((_, symbol)) = entry else {
        fail(s, VALUE);
        return -1;
    };
    let name = short(&symbol.name);
    core::ptr::copy_nonoverlapping(name.as_ptr(), out, name.len());
    name.len() as i32
}

#[no_mangle]
pub unsafe extern "C" fn glsl_subroutine_uniform(
    s: &mut State, id: u32, kind: u32, index: usize, key: u32, out: *mut u32,
) -> i32 {
    let Some((p, stage)) = program_stage(s, id, kind) else { return -1 };
    let entry = (*p).subroutine_stage(stage).and_then(|(unit, slots)| {
        let (i, symbol) = unit.subroutine_symbols(SUB_UNIFORM).nth(index)?;
        Some((unit, slots, i, symbol))
    });
    let Some((unit, slots, i, symbol)) = entry else {
        fail(s, VALUE);
        return -1;
    };
    *out = match key {
        0x8e4a => unit.compatible_subroutines(i).count() as u32,
        0x8e4b => {
            // Return assigned indices in declaration order, including unused functions.
            let mut count = 0;
            for f in unit.compatible_subroutines(i) {
                *out.add(count) = slots[f] as u32;
                count += 1;
            }
            return count as i32;
        }
        0x8a38 => 1, // UNIFORM_SIZE
        0x8a39 => short(&symbol.name).len() as u32 + 1,
        _ => {
            fail(s, BAD_ENUM);
            return -1;
        }
    };
    1
}

#[no_mangle]
pub unsafe extern "C" fn glsl_stage_info(s: &mut State, id: u32, kind: u32, key: u32) -> i32 {
    let Some((p, stage)) = program_stage(s, id, kind) else { return -1 };
    let field = match key {
        0x8de5 => 0, // ACTIVE_SUBROUTINES
        0x8de6 => 1, // ACTIVE_SUBROUTINE_UNIFORMS
        0x8e47 => 2, // ACTIVE_SUBROUTINE_UNIFORM_LOCATIONS
        0x8e48 => 3, // ACTIVE_SUBROUTINE_MAX_LENGTH
        0x8e49 => 4, // ACTIVE_SUBROUTINE_UNIFORM_MAX_LENGTH
        _ => {
            fail(s, BAD_ENUM);
            return -1;
        }
    };
    if !(*p).linked || stage >= 2 { return 0; }
    let exe = &*((*p).exe as *const Executable);
    exe.stage_info[stage][field]
}

#[no_mangle]
pub unsafe extern "C" fn glsl_interface(s: &mut State, id: u32, interface: u32, key: u32) -> i32 {
    let Some(list) = resource_list(s, id, interface, false) else {
        return -1;
    };
    match key {
        0x92f5 => list.count() as i32,
        0x92f6 if !matches!(interface, COUNTERS | FEEDBACK_BUFFERS) =>
            list.map(|r| r.name_length()).max().unwrap_or(0) as i32,
        0x92f7 if matches!(interface, FEEDBACK_BUFFERS | COUNTERS | STORAGE_BLOCKS) =>
            list.map(|r| match r.special {
                Some(SpecialResource::Buffer(layout, i)) => layout.variables(i).count() as i32,
                Some(SpecialResource::Counters(c)) => c.count as i32,
                Some(SpecialResource::Storage(b)) => b.decl.members as i32,
                _ => 0,
            }).max().unwrap_or(0),
        0x92f7 if interface == 0x92e2 => 0,
        0x92f8 if matches!(interface, 0x92ee..=0x92f3) => 0,
        _ => {
            fail(s, if matches!(key, 0x92f6..=0x92f8) { OP } else { BAD_ENUM });
            -1
        }
    }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_index(
    s: &mut State, id: u32, interface: u32, src: *const u8, len: usize,
) -> i32 {
    let Some(mut list) = resource_list(s, id, interface, true) else {
        return -1;
    };
    let name = core::slice::from_raw_parts(src, len);
    list.position(|r| {
        if let Some(SpecialResource::Storage(b)) = r.special {
            let mut buf = [0; 67];
            let n = b.name(&mut buf);
            return name == &buf[..n] || (b.element == 0 && name == r.base);
        }
        name == r.base || (r.array && name.strip_suffix(b"[0]") == Some(r.base))
    })
        .map_or(-1, |k| k as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_name(
    s: &mut State, id: u32, interface: u32, index: usize, size: i32, out: *mut u8,
) -> i32 {
    let Some(mut list) = resource_list(s, id, interface, true) else {
        return -1;
    };
    let Some(r) = list.nth(index).filter(|_| size >= 0) else {
        fail(s, VALUE);
        return -1;
    };
    r.write_name(out) as i32
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_properties(
    s: &mut State, id: u32, interface: u32, index: usize, data: *mut u32, count: usize, size: i32,
) -> i32 {
    let Some(mut list) = resource_list(s, id, interface, false) else {
        return -1;
    };
    let Some(r) = list.nth(index).filter(|_| count != 0 && size >= 0) else {
        fail(s, VALUE);
        return -1;
    };
    let props = core::slice::from_raw_parts_mut(data, count);
    // Unknown enums take precedence over inapplicable properties, even beyond size.
    if props.iter().any(|&p| !matches!(p, 0x92f9..=0x930f | 0x92e7 | 0x8e4a..=0x8e4b | 0x934a..=0x934c)) {
        fail(s, BAD_ENUM);
        return -1;
    }
    if matches!(interface, FEEDBACK_BUFFERS | COUNTERS | STORAGE_BLOCKS) {
        // ACTIVE_VARIABLES can return multiple indices. The bridge reserves
        // space after the properties for up to 64 variables per buffer.
        let mut written = 0;
        let mut push = |value| {
            if written < size {
                *data.add(count + written as usize) = value;
                written += 1;
            }
        };
        for &key in props.iter() {
            use SpecialResource::{Buffer, Counters, Storage};
            match (&r.special, key) {
                (Some(Buffer(_, i)), 0x9302) => push(*i as u32),
                (Some(Buffer(layout, i)), 0x9304) => push(layout.variables(*i).count() as u32),
                (Some(Buffer(layout, i)), 0x9305) => layout.variables(*i).for_each(&mut push),
                (Some(Buffer(layout, i)), 0x934c) => push(layout.strides[*i]),
                (Some(Counters(_)), 0x9302) => push(0),
                (Some(Counters(c)), 0x9303) => push(c.bytes),
                (Some(Counters(c)), 0x9304) => push(c.count as u32),
                (Some(Counters(c)), 0x9305) => c.variables().for_each(&mut push),
                (Some(Storage(b)), 0x92f9) => push((b.name_length() + 1) as u32),
                (Some(Storage(b)), 0x9302) => push(b.binding as u32),
                (Some(Storage(b)), 0x9303) => push(b.decl.size as u32),
                (Some(Storage(b)), 0x9304) => push(b.decl.members as u32),
                (Some(Storage(b)), 0x9305) =>
                    (b.first..b.first + b.decl.members).for_each(|i| push(i as u32)),
                (Some(Storage(b)), 0x930b) => push((b.stages >> 5) as u32),
                (Some(Storage(b)), 0x930a) => push(((b.stages >> 1) & 1) as u32),
                (Some(Counters(_)), 0x930a) => push(1),
                (Some(Storage(_) | Counters(_)), 0x9306..=0x9309 | 0x930b) => push(0),
                _ => { fail(s, OP); return -1; }
            }
        }
        core::ptr::copy(data.add(count), data, written as usize);
        return written;
    }
    for key in props {
        let Some(value) = r.property(interface, *key) else {
            fail(s, OP);
            return -1;
        };
        *key = value as u32;
    }
    size.min(count as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_location(
    s: &mut State, id: u32, interface: u32, index: bool, src: *const u8, len: usize,
) -> i32 {
    let Some(p) = lookup(s, id, PR) else {
        return -1;
    };
    let kind = match interface {
        OUTPUTS => 2 + index as u32,
        INPUTS if !index => 1,
        UNIFORMS if !index => 0,
        0x92ee..=0x92f3 if !index => 4,
        _ => {
            fail(s, BAD_ENUM);
            return -1;
        }
    };
    if !(*p).linked {
        fail(s, OP);
        return -1;
    }
    let Some(text) = input(src, len) else {
        return -1;
    };
    if kind == 4 || text.starts_with("gl_") {
        return -1;
    }
    location_of(&*((*p).exe as *const Executable), kind, text)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_read(s: &mut State, id: u32, location: usize, out: *mut u32) -> u32 {
    let Some(ptr) = linked(s, id) else {
        return 0;
    };
    let e = &*ptr;
    let Some((item, k)) = e.find(location) else {
        fail(s, OP);
        return 0;
    };
    let t = item.symbol.ty;
    let mut n = 0;
    for col in 0..t.cols as usize {
        for r in 0..t.rows as usize {
            *out.add(n) = e.data[4 * (item.slot + k * t.cols as usize + col) + r];
            n += 1;
        }
    }
    (n as u32) | ((t.stored().base as u32) << 8)
}
impl Object {
    // Legacy reflection keeps the last executable after a failed link.
    // Fragment-only PROGRAM_INPUT resources are not vertex attributes.
    unsafe fn active(&self, attr: bool) -> impl Iterator<Item = Resource<'_>> {
        (self.exe as *const Executable)
            .as_ref()
            .filter(|e| !attr || e.units[0] != 0)
            .into_iter()
            .flat_map(move |e| e.resources(if attr { INPUTS } else { UNIFORMS }))
    }

    unsafe fn entries(&self, attr: bool) -> &[Entry] {
        (self.exe as *const Executable)
            .as_ref()
            .map_or(&[], |e| e.entries(attr))
    }

    unsafe fn blocks(&self) -> &[LinkedBlock] {
        (self.exe as *const Executable).as_ref().map_or(&[], Executable::blocks)
    }
}

unsafe fn block_of(s: &mut State, id: u32, index: usize) -> Option<&mut LinkedBlock> {
    let program = &*lookup(s, id, PR)?;
    let block = (program.exe as *mut Executable).as_mut()
        .and_then(|e| e.blocks[..e.block_count].get_mut(index));
    if block.is_none() { fail(s, VALUE); }
    block
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_index(s: &mut State, id: u32, src: *const u8, len: usize) -> i32 {
    let Some(p) = lookup(s, id, PR) else { return -1; };
    if !(*p).linked || len == 0 { return -1; }
    let name = core::slice::from_raw_parts(src, len);
    let mut buf = [0; 67];
    (*p).blocks().iter().position(|b| {
        let n = b.name(&mut buf);
        name == &buf[..n] || (b.element == 0 && name == short(&b.decl.name))
    }).map_or(-1, |k| k as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_name(s: &mut State, id: u32, index: usize, out: *mut u8) -> usize {
    let Some(b) = block_of(s, id, index) else { return 0; };
    b.name(core::slice::from_raw_parts_mut(out, 67))
}

#[no_mangle]
pub unsafe extern "C" fn glsl_storage_binding(s: &mut State, id: u32, index: usize, binding: usize) {
    let Some(p) = lookup(s, id, PR) else { return; };
    let Some(e) = ((*p).exe as *mut Executable).as_mut() else { fail(s, VALUE); return; };
    if index >= e.storage_count || binding >= e.storage.len() { fail(s, VALUE); return; }
    e.storage[index].binding = binding;
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_binding(s: &mut State, id: u32, index: usize, binding: usize) {
    let Some(b) = block_of(s, id, index) else { return; };
    if binding >= 24 { fail(s, VALUE); return; }
    b.binding = binding;
}

#[no_mangle]
pub unsafe extern "C" fn glsl_counter_query(
    s: &mut State, id: u32, index: usize, key: u32, out: *mut u32,
) -> usize {
    let Some(p) = lookup(s, id, PR) else { return 0; };
    let Some(e) = ((*p).exe as *const Executable).as_ref()
        .filter(|e| (*p).linked && index == 0 && e.counters.count != 0) else {
        fail(s, VALUE);
        return 0;
    };
    *out = match key {
        0x92c1 => 0,
        0x92c4 => e.counters.bytes,
        0x92c5 => e.counters.count as u32,
        0x92c6 => {
            for (k, i) in e.counters.variables().enumerate() { *out.add(k) = i; }
            return e.counters.count;
        }
        0x92cb => 1,
        0x92c7..=0x92ca | 0x90ed => 0,
        _ => { fail(s, BAD_ENUM); return 0; }
    };
    1
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_query(s: &mut State, id: u32, index: usize, key: u32, out: *mut u32) -> usize {
    let Some(b) = block_of(s, id, index) else { return 0; };
    *out = match key {
        0x8a3f => b.binding as u32,
        0x8a40 => b.decl.size as u32,
        0x8a41 => (b.name_length() + 1) as u32,
        0x8a42 => b.decl.members as u32,
        0x8a43 => {
            for k in 0..b.decl.members { *out.add(k) = (b.first + k) as u32; }
            return b.decl.members;
        }
        0x8a44 => (b.stages & 1) as u32,
        0x8a46 => (b.stages >> 1) as u32,
        0x8a45 | 0x84f0 | 0x84f1 | 0x90ec => 0,
        _ => { fail(s, BAD_ENUM); return 0; }
    };
    1
}

// -2 rejects the entire request. A missing name is a valid INVALID_INDEX (-1).
#[no_mangle]
pub unsafe extern "C" fn glsl_uniform_index(
    s: &mut State,
    id: u32,
    src: *const u8,
    len: usize,
) -> i32 {
    let Some(p) = lookup(s, id, PR) else {
        return -2;
    };
    if !(*p).linked || len == 0 {
        return -1;
    }
    let name = core::slice::from_raw_parts(src, len);
    (*p).entries(false)
        .iter()
        .position(|x| {
            let base = short(&x.symbol.name);
            name == base || (x.symbol.array && name.strip_suffix(b"[0]") == Some(base))
        })
        .map_or(-1, |i| i as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_uniform_properties(
    s: &mut State,
    id: u32,
    key: u32,
    data: *mut u32,
    count: usize,
) -> bool {
    let Some(p) = lookup(s, id, PR) else {
        return false;
    };
    let entries = (*p).entries(false);
    let indices = core::slice::from_raw_parts_mut(data, count);
    if indices.iter().any(|&i| i as usize >= entries.len()) {
        fail(s, VALUE);
        return false;
    }
    match key {
        0x8a37 => indices
            .iter_mut()
            .for_each(|i| *i = entries[*i as usize].symbol.ty.gl()),
        0x8a38 => indices
            .iter_mut()
            .for_each(|i| *i = entries[*i as usize].symbol.size as u32),
        0x8a39 => indices
            .iter_mut()
            .for_each(|i| *i = (entries[*i as usize].name_length() + 1) as u32),
        0x8a3a..=0x8a3e => indices.iter_mut().for_each(|i| {
            let v = entries[*i as usize].symbol;
            let member = matches!(v.kind, MEMBER | COUNTER).then_some(v.member);
            *i = member_property(member, key - 0x8a3a) as u32;
        }),
        0x92da => indices.iter_mut().for_each(|i| {
            *i = if entries[*i as usize].symbol.kind == COUNTER { 0 } else { u32::MAX };
        }),
        _ => {
            fail(s, 0x500);
            return false;
        }
    }
    true
}

#[no_mangle]
pub unsafe extern "C" fn glsl_entry(
    s: &mut State,
    id: u32,
    kind: u32,
    index: usize,
    out: *mut u32,
) -> usize {
    let Some(p) = lookup(s, id, PR) else {
        return 0;
    };
    let entry = if kind == 2 {
        ((*p).exe as *const Executable).as_ref()
            .and_then(|e| e.resources(FEEDBACK_VARYINGS).nth(index))
    } else {
        (*p).active(kind != 0).nth(index)
    };
    let Some(x) = entry else {
        fail(s, VALUE);
        return 0;
    };
    *out = x.gl_type();
    *out.add(1) = x.size as u32;
    x.write_name(out.add(2).cast())
}
#[no_mangle]
pub unsafe extern "C" fn glsl_attached(s: &mut State, id: u32, out: *mut u32) -> i32 {
    let Some(p) = lookup(s, id, PR) else {
        return -1;
    };
    let o = &*p;
    core::ptr::copy_nonoverlapping(o.attached.as_ptr(), out, o.count);
    o.count as i32
}
#[no_mangle]
pub unsafe extern "C" fn glsl_string(
    s: &mut State,
    id: u32,
    kind: u32,
    source: bool,
    out: *mut u8,
) -> i32 {
    let Some(p) = lookup(s, id, kind) else {
        return -1;
    };
    let o = &*p;
    let text = if source { o.code() } else { o.text() };
    core::ptr::copy_nonoverlapping(text.as_ptr(), out, text.len());
    text.len() as i32
}
#[no_mangle]
pub unsafe extern "C" fn glsl_handle(s: &mut State, key: u32) -> u32 {
    if key != PROGRAM {
        fail(s, 0x500);
        return 0;
    }
    s[CURRENT]
}
#[no_mangle]
pub unsafe extern "C" fn glsl_parameter(s: &mut State, id: u32, key: u32, value: u32) {
    let Some(p) = lookup(s, id, PR) else {
        return;
    };
    let flag = match key {
        0x8257 => &mut (*p).retrievable,
        0x8258 => &mut (*p).separable,
        _ => {
            fail(s, 0x500);
            return;
        }
    };
    if value > 1 {
        fail(s, VALUE);
        return;
    }
    *flag = value != 0;
}

// As in the JS renderer, no program binary formats are advertised. Neither
// read nor write touches a guest buffer or replaces the program executable.
#[no_mangle]
pub unsafe extern "C" fn glsl_binary(s: &mut State, id: u32, upload: bool) {
    if lookup(s, id, PR).is_some() {
        fail(s, if upload { 0x500 } else { OP });
    }
}
#[no_mangle]
pub extern "C" fn glsl_release_compiler(s: &mut State) {
    // The compiler is resident. This hint still obeys begin/end validation.
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
    }
}
#[no_mangle]
pub extern "C" fn glsl_precision(s: &mut State, stage: u32, key: u32) -> bool {
    if s[immediate::ACTIVE] != 0 {
        fail(s, OP);
        return false;
    }
    let format = match (stage, key) {
        (VERTEX | FRAGMENT, 0x8df0..=0x8df2) => [127, 127, 23],
        (VERTEX | FRAGMENT, 0x8df3..=0x8df5) => [31, 30, 0],
        _ => {
            fail(s, 0x500);
            return false;
        }
    };
    s[read_state::RESULT..read_state::RESULT + 3].copy_from_slice(&format);
    true
}
#[no_mangle]
pub unsafe extern "C" fn glsl_query(s: &mut State, id: u32, kind: u32, key: u32) -> bool {
    let Some(p) = lookup(s, id, kind) else {
        return false;
    };
    let o = &*p;
    let program = o.kind == PROGRAM;
    let value = match key {
        0x8b4e if kind == 0 => {
            if program {
                PROGRAM
            } else {
                0x8b48
            }
        }
        0x8b4f if !program => o.kind,
        0x8b4f if kind == 0 => {
            fail(s, OP);
            return false;
        }
        0x8b80 => o.deleted as u32,
        0x9552 if !program => (o.spirv != 0) as u32,
        0x8b81 if !program => (o.compiled != 0) as u32,
        0x8257 if program => o.retrievable as u32,
        0x8258 if program => o.separable as u32,
        0x8741 if program => 0,
        0x8267 if program => {
            let Some(k) = (o.exe as *const Executable).as_ref()
                .filter(|_|o.linked).and_then(Executable::kernel) else {
                fail(s, OP);
                return false;
            };
            s[read_state::RESULT..read_state::RESULT+3].copy_from_slice(&k.group);
            return true;
        }
        0x8b82 if program => o.linked as u32,
        0x8b83 if program => o.valid as u32,
        0x8b84 => {
            if o.log[0] == 0 {
                0
            } else {
                o.text().len() as u32 + 1
            }
        }
        0x8a35 if program => o.blocks().iter().map(|b| b.name_length() + 1).max().unwrap_or(0) as u32,
        0x8a36 if program => o.blocks().len() as u32,
        0x8b85 if program => o.count as u32,
        0x8c76 | 0x8c7f | 0x8c83 if program => {
            let feedback = (o.exe as *const Executable).as_ref().map(|e| &e.feedback);
            match key {
                0x8c76 => feedback.into_iter().flat_map(FeedbackLayout::varyings)
                    .map(|v| v.len + 1).max().unwrap_or(0) as u32,
                0x8c7f if feedback.is_some_and(|f| f.separate) => SEPARATE,
                0x8c7f => INTERLEAVED,
                _ => feedback.map_or(0, |f| f.count as u32),
            }
        }
        0x92d9 if program => (o.exe as *const Executable).as_ref()
            .is_some_and(|e| e.counters.count != 0) as u32,
        0x8b88 if !program => o.bytes + (o.bytes != 0) as u32,
        0x9552 if !program => 0,
        0x8b86 | 0x8b87 | 0x8b89 | 0x8b8a if program => {
            let list = o.active(key >= 0x8b89);
            if matches!(key, 0x8b86 | 0x8b89) {
                list.count() as u32
            } else {
                list.map(|x| x.name_length()).max().unwrap_or(0) as u32
            }
        }
        _ => {
            fail(s, 0x500);
            return false;
        }
    };
    s[read_state::RESULT] = value;
    true
}

unsafe fn write(
    s: &mut State,
    ptr: u32,
    loc: i32,
    count: i32,
    t: Ty,
    transpose: bool,
    data: &[u32],
) -> bool {
    if s[immediate::ACTIVE] != 0 {
        return fail(s, OP);
    }
    if count < 0 {
        return fail(s, VALUE);
    }
    if ptr == 0 {
        return fail(s, OP);
    }
    if loc == -1 {
        return true;
    }
    let e = &mut *(ptr as *mut Executable);
    let Some((entry, start)) = e.find(loc as usize) else {
        return fail(s, OP);
    };
    let v = entry.symbol;
    if v.ty.cols != t.cols
        || v.ty.rows != t.rows
        || count > 1 && v.size == 1
        || !(t.base == v.ty.base
            || v.ty.base == BOOL && t.base <= UINT
            || v.ty.base >= IMAGE && t.base == INT)
    {
        return fail(s, OP);
    }
    let cols = t.cols as usize;
    let rows = t.rows as usize;
    let n = (count as usize).min(v.size as usize - start);
    let words = if t.base == DOUBLE { 2 } else { 1 };
    if data.len() < n * cols * rows * words {
        return false;
    }
    if v.ty.base >= IMAGE && n != 0 && data[0] >= 16 {
        return fail(s, VALUE);
    }
    for k in 0..n {
        for c in 0..cols {
            for r in 0..rows {
                let index = k * cols * rows
                    + if transpose {
                        r * cols + c
                    } else {
                        c * rows + r
                    };
                let x = if t.base == DOUBLE {
                    let lo = data[2 * index] as u64;
                    let hi = data[2 * index + 1] as u64;
                    (f64::from_bits(lo | (hi << 32)) as f32).to_bits()
                } else {
                    data[index]
                };
                e.data[4 * (entry.slot + (start + k) * cols + c) + r] = if v.ty.base != BOOL {
                    x
                } else if t.base == FLOAT {
                    (f32::from_bits(x) != 0.) as u32
                } else {
                    (x != 0) as u32
                };
            }
        }
    }
    true
}
// Only implicit uniform writes use the pipeline selection.
unsafe fn uniform_target(s: &State) -> u32 {
    if s[CURRENT] != 0 || s[TABLE] == 0 { return s[ACTIVE]; }
    let t = &*(s[TABLE] as *const Table);
    t.pipeline_exes[t.bound_pipeline as usize].active
}

#[no_mangle]
pub unsafe extern "C" fn glsl_write(
    s: &mut State,
    named: bool,
    id: u32,
    loc: i32,
    count: i32,
    base: u8,
    cols: u8,
    rows: u8,
    transpose: bool,
    at: *const u32,
    len: usize,
) {
    let exe = if named {
        let Some(e) = linked(s, id) else {
            return;
        };
        e as u32
    } else {
        uniform_target(s)
    };
    if !write(
        s,
        exe,
        loc,
        count,
        Ty { base, cols, rows },
        transpose,
        core::slice::from_raw_parts(at, len),
    ) {
        fail(s, VALUE);
    }
}
pub unsafe fn command(s: &mut State, op: u32, p: &[u32]) -> bool {
    if p.is_empty() {
        return false;
    }
    if matches!(op, glUseProgram | glUseProgramObjectARB) {
        use_program(s, p[0]);
        return true;
    }
    let (base, cols, rows, offset) = match op {
        glUniform1f | glUniform1fARB => (FLOAT, 1, 1, 1),
        glUniform1fv | glUniform1fvARB => (FLOAT, 1, 1, 3),
        glUniform1i | glUniform1iARB => (INT, 1, 1, 1),
        glUniform1iv | glUniform1ivARB => (INT, 1, 1, 3),
        glUniform2f | glUniform2fARB => (FLOAT, 1, 2, 1),
        glUniform2fv | glUniform2fvARB => (FLOAT, 1, 2, 3),
        glUniform2i | glUniform2iARB => (INT, 1, 2, 1),
        glUniform2iv | glUniform2ivARB => (INT, 1, 2, 3),
        glUniform3f | glUniform3fARB => (FLOAT, 1, 3, 1),
        glUniform3fv | glUniform3fvARB => (FLOAT, 1, 3, 3),
        glUniform3i | glUniform3iARB => (INT, 1, 3, 1),
        glUniform3iv | glUniform3ivARB => (INT, 1, 3, 3),
        glUniform4f | glUniform4fARB => (FLOAT, 1, 4, 1),
        glUniform4fv | glUniform4fvARB => (FLOAT, 1, 4, 3),
        glUniform4i | glUniform4iARB => (INT, 1, 4, 1),
        glUniform4iv | glUniform4ivARB => (INT, 1, 4, 3),
        glUniformMatrix2fv | glUniformMatrix2fvARB => (FLOAT, 2, 2, 4),
        glUniformMatrix2x3fv => (FLOAT, 2, 3, 4),
        glUniformMatrix2x4fv => (FLOAT, 2, 4, 4),
        glUniformMatrix3x2fv => (FLOAT, 3, 2, 4),
        glUniformMatrix3fv | glUniformMatrix3fvARB => (FLOAT, 3, 3, 4),
        glUniformMatrix3x4fv => (FLOAT, 3, 4, 4),
        glUniformMatrix4x2fv => (FLOAT, 4, 2, 4),
        glUniformMatrix4x3fv => (FLOAT, 4, 3, 4),
        glUniformMatrix4fv | glUniformMatrix4fvARB => (FLOAT, 4, 4, 4),
        _ => return false,
    };
    if p.len() < offset {
        return false;
    }
    let count = if offset == 1 { 1 } else { p[1] as i32 };
    let values = &p[offset..];
    if count > 0 && count as usize > values.len() / (cols as usize * rows as usize) {
        return false;
    }
    write(
        s,
        uniform_target(s),
        p[0] as i32,
        count,
        Ty { base, cols, rows },
        offset == 4 && p[2] & 255 != 0,
        values,
    )
}

impl Executable {
    fn kernel(&self)->Option<&compute::Kernel>{
        unsafe {
            let u = (self.units[1] as *const Unit).as_ref()?;
            (u.kernel as *const compute::Kernel).as_ref()
        }
    }
}

// 94 names a synchronous packet. The adapter must copy its data or submit
// all commands referring to it before the source memory can be recycled.
#[no_mangle]
pub unsafe extern "C" fn dispatch_compute(
    s:&mut State, indirect:bool, x:u32, y:u32, z:u32,
) {
    if !enter(s) {return;}
    if indirect && ((x as i32)<0 || x%4!=0) { fail(s,VALUE);return; }
    let Some(e)=(s[ACTIVE] as *const Executable).as_ref() else {fail(s,OP);return;};
    let Some(k)=e.kernel() else {fail(s,OP);return;};
    let grid = if indirect {
        let id=s[buffer::PLAN+6];
        if !buffer::command_range(s,id as usize,x,12) {return;}
        [id,x,0]
    } else {
        if x>65535 || y>65535 || z>65535 {fail(s,VALUE);return;}
        if x==0 || y==0 || z==0 {return;}
        [x,y,z]
    };
    drain(s);
    buffer::mapped::refresh_all(s);
    let mut packet=[0u32;9+8*4];
    packet[..3].copy_from_slice(&grid);
    packet[3]=k.text.as_ptr() as u32;
    packet[4]=k.length as u32;
    packet[5]=e.serial;
    packet[6]=e.data.as_ptr() as u32;
    packet[7]=k.uniform_count as u32 * 16;
    packet[8]=e.storage_count as u32;
    for (i,b) in e.storage[..e.storage_count].iter().enumerate(){
        let id=buffer::indexed_value(s,b.binding,0x90d3).unwrap_or(0);
        let offset=buffer::indexed_value(s,b.binding,0x90d4).unwrap_or(0);
        let range=buffer::indexed_value(s,b.binding,0x90d5).unwrap_or(0);
        let bytes=buffer::store_length(s,id as usize).unwrap_or(0).saturating_sub(offset);
        let size=if range==0 {bytes} else {bytes.min(range)} & !3;
        let least=(b.decl.size as u32).max(4);
        let entry=if size<least || offset%256!=0 { [0,0,least,0] }
            else { [id,offset,size,0] };
        if entry[0] != 0 { buffer::device_write(s, id as usize); }
        packet[9+i*4..13+i*4].copy_from_slice(&entry);
    }
    emit(94,packet.as_ptr(),packet.len() as u32,indirect as u32);
}
