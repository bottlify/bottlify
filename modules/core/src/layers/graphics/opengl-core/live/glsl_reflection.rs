/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! What a program is told of its shaders and programs: one list of resources an interface has,
//! which the calls of every version read.
use super::*;
use shader_language::builtins::Role;
use shader_language::link::{slots, LinkedStage, Stages, Subroutines};
use shader_language::shader::Storage;
use shader_language::types::{self, Base, Dim, Texture, Type};

pub(super) const INTERLEAVED: u32 = 0x8c8c;
pub(super) const SEPARATE: u32 = 0x8c8d;

// The interfaces of 4.3, section 7.3.1.
const UNIFORM: u32 = 0x92e1;
const UNIFORM_BLOCK: u32 = 0x92e2;
const INPUT: u32 = 0x92e3;
const OUTPUT: u32 = 0x92e4;
const BUFFER_VARIABLE: u32 = 0x92e5;
const STORAGE_BLOCK: u32 = 0x92e6;
const SUBROUTINE: u32 = 0x92e8;
const SUBROUTINE_UNIFORM: u32 = 0x92ee;
const CAPTURED: u32 = 0x92f4;
const COUNTER_BUFFER: u32 = 0x92c0;
const FEEDBACK_BUFFER: u32 = 0x8c8e;

// Properties of a resource.
const NAME_LENGTH: u32 = 0x92f9;
const TYPE: u32 = 0x92fa;
const ARRAY_SIZE: u32 = 0x92fb;
const OFFSET: u32 = 0x92fc;
const BLOCK_INDEX: u32 = 0x92fd;
const ARRAY_STRIDE: u32 = 0x92fe;
const MATRIX_STRIDE: u32 = 0x92ff;
const IS_ROW_MAJOR: u32 = 0x9300;
const COUNTER_BUFFER_INDEX: u32 = 0x9301;
const BUFFER_BINDING: u32 = 0x9302;
const DATA_SIZE: u32 = 0x9303;
const VARIABLES: u32 = 0x9304;
const ACTIVE_VARIABLES: u32 = 0x9305;
const REFERENCED: u32 = 0x9306; // by the vertex stage, then by each in order
const TOP_SIZE: u32 = 0x930c;
const TOP_STRIDE: u32 = 0x930d;
const LOCATION: u32 = 0x930e;
const LOCATION_INDEX: u32 = 0x930f;
const PER_PATCH: u32 = 0x92e7;
const COMPATIBLE_COUNT: u32 = 0x8e4a;
const COMPATIBLE: u32 = 0x8e4b;
const COMPONENT: u32 = 0x934a;
const FEEDBACK_INDEX: u32 = 0x934b;
const FEEDBACK_STRIDE: u32 = 0x934c;

fn is_property(key: u32) -> bool {
    matches!(key, NAME_LENGTH..=LOCATION_INDEX | PER_PATCH | COMPATIBLE_COUNT | COMPATIBLE
        | COMPONENT..=FEEDBACK_STRIDE)
}

/// The enumerant of a type, 0 for none it has.
fn enumerant(ty: &Type) -> u32 {
    let at = |base: u32, size: u8| base + size as u32 - 2;
    match *ty {
        Type::Scalar(base) => match base {
            Base::Float => 0x1406,
            Base::Int => 0x1404,
            Base::Uint => 0x1405,
            Base::Bool => 0x8b56,
            Base::Double => 0x140a,
        },
        Type::Vector(base, size) => match base {
            Base::Float => at(0x8b50, size),
            Base::Int => at(0x8b53, size),
            Base::Uint => at(0x8dc6, size),
            Base::Bool => at(0x8b57, size),
            Base::Double => at(0x8ffc, size),
        },
        Type::Matrix { base, cols, rows } => {
            let (square, other) =
                if base == Base::Double { (0x8f46, 0x8f49) } else { (0x8b5a, 0x8b65) };
            if cols == rows {
                return at(square, cols);
            }
            let shapes = [(2, 3), (2, 4), (3, 2), (3, 4), (4, 2), (4, 3)];
            other + shapes.iter().position(|&one| one == (cols, rows)).unwrap_or(0) as u32
        }
        Type::Atomic => 0x92db,
        Type::Sampler(texture) => sampler(texture),
        Type::Image(texture) => {
            let shapes = [
                (Dim::D1, false, false),
                (Dim::D2, false, false),
                (Dim::D3, false, false),
                (Dim::Rect, false, false),
                (Dim::Cube, false, false),
                (Dim::Buffer, false, false),
                (Dim::D1, false, true),
                (Dim::D2, false, true),
                (Dim::Cube, false, true),
                (Dim::D2, true, false),
                (Dim::D2, true, true),
            ];
            let wanted = (texture.dim, texture.ms, texture.array);
            let at = shapes.iter().position(|&one| one == wanted).unwrap_or(0) as u32;
            0x904c + at + sampled(texture, [0, 11, 22])
        }
        _ => 0,
    }
}

fn sampled(texture: Texture, of: [u32; 3]) -> u32 {
    match texture.sampled {
        Base::Int => of[1],
        Base::Uint => of[2],
        _ => of[0],
    }
}

fn sampler(texture: Texture) -> u32 {
    let Texture { dim, shadow, array, ms, .. } = texture;
    if shadow {
        return match (dim, array) {
            (Dim::D1, false) => 0x8b61,
            (Dim::D2, false) => 0x8b62,
            (Dim::Rect, _) => 0x8b64,
            (Dim::D1, true) => 0x8dc3,
            (Dim::D2, true) => 0x8dc4,
            (_, false) => 0x8dc5,
            _ => 0x900d,
        };
    }
    let kinds = match (dim, array, ms) {
        (Dim::D1, false, _) => [0x8b5d, 0x8dc9, 0x8dd1],
        (Dim::D2, false, false) => [0x8b5e, 0x8dca, 0x8dd2],
        (Dim::D3, ..) => [0x8b5f, 0x8dcb, 0x8dd3],
        (Dim::Cube, false, _) => [0x8b60, 0x8dcc, 0x8dd4],
        (Dim::Rect, ..) => [0x8b63, 0x8dcd, 0x8dd5],
        (Dim::D1, true, _) => [0x8dc0, 0x8dce, 0x8dd6],
        (Dim::D2, true, false) => [0x8dc1, 0x8dcf, 0x8dd7],
        (Dim::Buffer, ..) => [0x8dc2, 0x8dd0, 0x8dd8],
        (Dim::D2, false, true) => [0x9108, 0x9109, 0x910a],
        (Dim::D2, true, true) => [0x910b, 0x910c, 0x910d],
        (Dim::Cube, true, _) => [0x900c, 0x900e, 0x900f],
    };
    sampled(texture, kinds)
}

/// What a name with an element names: `a[2]` is `a`, 2.
fn element_of(name: &str) -> Option<(&str, Option<u32>)> {
    let Some(rest) = name.strip_suffix(']') else { return Some((name, None)) };
    let Some((base, digits)) = rest.rsplit_once('[') else { return Some((name, None)) };
    if digits.is_empty() || !digits.bytes().all(|b| b.is_ascii_digit()) {
        return Some((name, None));
    }
    if base.is_empty() { None } else { Some((base, Some(digits.parse().ok()?))) }
}

/// An active resource: its name, None for one of a nameless interface, and its properties.
struct Resource {
    name: Option<String>,
    properties: Vec<(u32, Vec<i32>)>,
}

impl Resource {
    fn new(name: Option<String>, properties: &[(u32, i32)]) -> Resource {
        let length = name.iter().map(|name| (NAME_LENGTH, vec![name.len() as i32 + 1]));
        let others = properties.iter().map(|&(key, value)| (key, vec![value]));
        Resource { properties: length.chain(others).collect(), name }
    }

    fn with(mut self, key: u32, values: Vec<i32>) -> Resource {
        self.properties.push((key, values));
        self
    }

    fn referenced(mut self, stages: Stages) -> Resource {
        let each = (0..6).map(|k| (REFERENCED + k, vec![(stages >> k & 1) as i32]));
        self.properties.extend(each);
        self
    }

    /// A block's or a buffer's variables, by their places.
    fn holding(self, held: Vec<i32>) -> Resource {
        self.with(VARIABLES, vec![held.len() as i32]).with(ACTIVE_VARIABLES, held)
    }

    fn get(&self, key: u32) -> Option<&[i32]> {
        self.properties.iter().find(|one| one.0 == key).map(|one| &*one.1)
    }

    fn one(&self, key: u32) -> i32 {
        self.get(key).and_then(|all| all.first().copied()).unwrap_or(0)
    }

    fn name(&self) -> &str {
        self.name.as_deref().unwrap_or("")
    }
}

fn bit(stage: Stage) -> Stages {
    1 << stage as u8
}

fn listed(name: &str, array: bool) -> String {
    format!("{name}{}", if array { "[0]" } else { "" })
}

/// A type as a resource lists it: an array's element and length, 1 for anything else.
fn element(ty: &Type) -> (&Type, i32) {
    match ty {
        Type::Array(made) => (&made.0, made.1 as i32),
        _ => (ty, 1),
    }
}

/// A stage's own inputs or outputs, which a program has whose first stage is not the vertex one,
/// or whose last is not the fragment one: those declared, then the built-in ones.
fn own(stage: &LinkedStage, out: bool) -> Vec<Resource> {
    let side = if out { Storage::Out } else { Storage::In };
    let legacy = out == (stage.stage == Stage::Vertex);
    let role = if out { Role::Out } else { Role::In };
    let add = |name: &str, ty: &Type, location: i32, component: i32| {
        let (inner, size) = element(ty);
        let made = Resource::new(Some(listed(name, ty.is_array())), &[
            (TYPE, enumerant(inner) as i32),
            (ARRAY_SIZE, size),
            (LOCATION, location),
            (PER_PATCH, 0),
            (COMPONENT, component),
        ]);
        let made = made.referenced(bit(stage.stage));
        if out { made.with(LOCATION_INDEX, vec![-1]) } else { made }
    };
    let declared = stage.globals().map(|(_, symbol)| symbol).filter(|symbol| {
        (symbol.storage == side || (legacy && symbol.storage == Storage::Varying))
            && symbol.block.is_none()
            && stage.uses(&symbol.name)
    });
    let declared = declared.map(|symbol| {
        let layout = |name| symbol.layout(name).map(|at| at as i32);
        let component = layout("component").unwrap_or(0);
        add(&symbol.name, &symbol.ty, layout("location").unwrap_or(-1), component)
    });
    let mut seen: Vec<&str> = Vec::new();
    let mut builtins = Vec::new();
    for shader in &stage.shaders {
        for &id in &shader.builtins {
            let symbol = &shader.symbols[id];
            if symbol.builtin == Some(role)
                && stage.uses(&symbol.name)
                && !seen.contains(&&*symbol.name)
            {
                seen.push(&symbol.name);
                builtins.push(add(&symbol.name, &symbol.ty, -1, 0));
            }
        }
    }
    declared.chain(builtins).collect()
}

/// A counter's buffer by its binding.
fn counter_buffers(program: &Program) -> Vec<u32> {
    let mut all: Vec<u32> = program.counters.iter().map(|one| one.binding).collect();
    all.sort_unstable();
    all.dedup();
    all
}

/// The blocks' variables, an array of blocks' once.
fn buffer_variables(program: &Program) -> Vec<(link::BlockUniform, i32, i32)> {
    let mut all = Vec::new();
    for (k, block) in program.storage_blocks.iter().enumerate().filter(|one| one.1.element == 0) {
        let prefix = block.instance.as_ref().map_or(String::new(), |_| format!("{}.", block.block));
        for member in &block.members {
            let top = match &member.ty {
                Type::Array(made) => (made.1 as i32, member.place.array_stride as i32),
                _ => (1, 0),
            };
            let mut leaves = Vec::new();
            let name = format!("{prefix}{}", member.name);
            let (at, row) = (member.offset, member.place.row_major);
            link::variables(name, &member.ty, at, row, block.packing, k as u32, &mut leaves);
            all.extend(leaves.into_iter().map(|leaf| (leaf, top.0, top.1)));
        }
    }
    all
}

impl Executable {
    /// The uniforms a program lists (3.1 section 2.11.4): those of its own, its blocks', then
    /// its counters, which have no location.
    fn uniforms(&self) -> Vec<Resource> {
        let program = &self.linked;
        let mut all = Vec::new();
        let add = |name, ty, size: u32, [block, offset, stride, across, row, counter]: [i32; 6],
                   location: i32, stages| {
            Resource::new(Some(name), &[
                (TYPE, enumerant(ty) as i32),
                (ARRAY_SIZE, size as i32),
                (OFFSET, offset),
                (BLOCK_INDEX, block),
                (ARRAY_STRIDE, stride),
                (MATRIX_STRIDE, across),
                (IS_ROW_MAJOR, row),
                (COUNTER_BUFFER_INDEX, counter),
                (LOCATION, location),
            ]).referenced(stages)
        };
        for one in &program.uniforms {
            let stages = program.stages.iter().flatten()
                .filter(|stage| stage.uses(&one.root))
                .fold(0, |mask, stage| mask | bit(stage.stage));
            let name = listed(&one.base, one.array);
            let none = [-1, -1, -1, -1, 0, -1];
            all.push(add(name, &one.ty, one.size, none, one.location as i32, stages));
        }
        for one in &program.block_uniforms {
            let (stride, across) = (one.array_stride as i32, one.matrix_stride as i32);
            let place =
                [one.block as i32, one.offset as i32, stride, across, one.row_major as i32, -1];
            let stages = program.blocks[one.block as usize].stages;
            all.push(add(one.name.clone(), &one.ty, one.size, place, -1, stages));
        }
        let buffers = counter_buffers(program);
        for one in &program.counters {
            let at = buffers.iter().position(|&b| b == one.binding).unwrap_or(0) as i32;
            let many = one.count > 1;
            let place = [-1, one.offset as i32, if many { 4 } else { 0 }, -1, 0, at];
            let name = listed(&one.name, many);
            all.push(add(name, &Type::Atomic, one.count, place, -1, one.stages));
        }
        all
    }

    fn uniform_blocks(&self) -> Vec<Resource> {
        let program = &self.linked;
        let first = program.uniforms.len();
        program.blocks.iter().enumerate().map(|(k, block)| {
            let held = program.block_uniforms.iter().enumerate()
                .filter(|(_, one)| program.blocks[one.block as usize].block == block.block)
                .map(|(at, _)| (first + at) as i32)
                .collect();
            Resource::new(Some(block.name.clone()), &[
                (BUFFER_BINDING, self.blocks[k] as i32),
                (DATA_SIZE, block.size as i32),
            ]).holding(held).referenced(block.stages)
        }).collect()
    }

    fn attributes(&self) -> Vec<Resource> {
        let program = &self.linked;
        let add = |name: &str, ty: &Type, location: i32| {
            let (inner, size) = element(ty);
            Resource::new(Some(listed(name, ty.is_array())), &[
                (TYPE, enumerant(inner) as i32),
                (ARRAY_SIZE, size),
                (LOCATION, location),
                (PER_PATCH, 0),
                (COMPONENT, 0),
            ]).referenced(bit(Stage::Vertex))
        };
        let own = program.attributes.iter().map(|one| add(&one.name, &one.ty, one.location as i32));
        let fixed = program.builtin_attributes.iter().map(|name| {
            let ty = match &**name {
                "gl_Normal" => types::VEC3,
                "gl_FogCoord" => types::FLOAT,
                _ => types::VEC4,
            };
            add(name, &ty, -1)
        });
        own.chain(fixed).collect()
    }

    fn inputs(&self) -> Vec<Resource> {
        if self.has(Stage::Vertex) {
            return self.attributes();
        }
        self.linked.stages.iter().flatten().next().map_or(Vec::new(), |stage| own(stage, false))
    }

    fn outputs(&self) -> Vec<Resource> {
        let program = &self.linked;
        let Some(fragment) = program.stage(Stage::Fragment) else {
            let last = program.stages.iter().flatten().next_back();
            return last.filter(|one| one.stage != Stage::Compute)
                .map_or(Vec::new(), |stage| own(stage, true));
        };
        let declared = program.outputs.iter().map(|one| {
            let (inner, size) = element(&one.ty);
            Resource::new(Some(listed(&one.name, one.ty.is_array())), &[
                (TYPE, enumerant(inner) as i32),
                (ARRAY_SIZE, size),
                (LOCATION, one.location as i32),
                (LOCATION_INDEX, one.index as i32),
                (PER_PATCH, 0),
                (COMPONENT, 0),
            ]).referenced(bit(Stage::Fragment))
        });
        let builtin = own(fragment, true).into_iter().filter(|one| one.name().starts_with("gl_"));
        declared.chain(builtin).collect()
    }

    fn captured(&self) -> Vec<Resource> {
        let feedback = self.linked.feedback.iter();
        feedback.flat_map(|one| &one.captured).map(|one| {
            // An array is captured whole, a gap by its components.
            let ty = one.ty.as_ref().map_or(0, |ty| enumerant(ty.innermost()));
            Resource::new(Some(one.name.clone()), &[
                (TYPE, ty as i32),
                (ARRAY_SIZE, one.size as i32),
                (OFFSET, 4 * one.word as i32),
                (FEEDBACK_INDEX, one.buffer as i32),
            ])
        }).collect()
    }

    fn feedback_buffers(&self) -> Vec<Resource> {
        let Some(feedback) = &self.linked.feedback else { return Vec::new() };
        feedback.strides.iter().enumerate().map(|(k, words)| {
            let held = feedback.captured.iter().enumerate()
                .filter(|(_, one)| one.buffer == k as u32 && one.ty.is_some())
                .map(|(at, _)| at as i32)
                .collect();
            Resource::new(None, &[
                (BUFFER_BINDING, k as i32),
                (FEEDBACK_STRIDE, 4 * *words as i32),
            ]).holding(held)
        }).collect()
    }

    fn counter_buffers(&self) -> Vec<Resource> {
        let program = &self.linked;
        let first = program.uniforms.len() + program.block_uniforms.len();
        counter_buffers(program).into_iter().map(|binding| {
            let own = program.counters.iter().enumerate().filter(|one| one.1.binding == binding);
            let size = own.clone().map(|(_, one)| one.offset + 4 * one.count).max().unwrap_or(0);
            let stages = own.clone().fold(0, |mask, (_, one)| mask | one.stages);
            Resource::new(None, &[(BUFFER_BINDING, binding as i32), (DATA_SIZE, size as i32)])
                .holding(own.map(|(at, _)| (first + at) as i32).collect())
                .referenced(stages)
        }).collect()
    }

    fn variables(&self) -> Vec<Resource> {
        buffer_variables(&self.linked).into_iter().map(|(one, size, stride)| {
            Resource::new(Some(one.name), &[
                (TYPE, enumerant(&one.ty) as i32),
                (ARRAY_SIZE, one.size as i32),
                (OFFSET, one.offset as i32),
                (BLOCK_INDEX, one.block as i32),
                (ARRAY_STRIDE, one.array_stride as i32),
                (MATRIX_STRIDE, one.matrix_stride as i32),
                (IS_ROW_MAJOR, one.row_major as i32),
                (TOP_SIZE, size),
                (TOP_STRIDE, stride),
            ]).referenced(self.linked.storage_blocks[one.block as usize].stages)
        }).collect()
    }

    fn storage_blocks(&self) -> Vec<Resource> {
        let variables = buffer_variables(&self.linked);
        self.linked.storage_blocks.iter().enumerate().map(|(k, block)| {
            // An array of blocks lists its variables with its first.
            let first = k as u32 - block.element;
            let held = variables.iter().enumerate()
                .filter(|(_, one)| one.0.block == first)
                .map(|(at, _)| at as i32)
                .collect();
            Resource::new(Some(block.name.clone()), &[
                (BUFFER_BINDING, self.storage[k] as i32),
                // A last member sized at run time counts one element (4.3 section 7.6.2.2).
                (DATA_SIZE, (block.size + block.open_stride()) as i32),
            ]).holding(held).referenced(block.stages)
        }).collect()
    }

    fn subroutines(&self, stage: usize, uniforms: bool) -> Vec<Resource> {
        let Some(table) = self.linked.subroutines.get(stage) else { return Vec::new() };
        if uniforms {
            return table.uniforms.iter().map(|one| {
                let compatible = one.compatible.iter().map(|&k| k as i32).collect();
                Resource::new(Some((*one.name).into()), &[
                    (ARRAY_SIZE, 1),
                    (COMPATIBLE_COUNT, one.compatible.len() as i32),
                    (LOCATION, one.location as i32),
                ]).with(COMPATIBLE, compatible)
            }).collect();
        }
        let mut all: Vec<_> = table.functions.iter().collect();
        all.sort_by_key(|one| one.2);
        all.into_iter().map(|one| Resource::new(Some((*one.0).into()), &[])).collect()
    }

    fn resources(&self, interface: u32) -> Vec<Resource> {
        match interface {
            UNIFORM => self.uniforms(),
            UNIFORM_BLOCK => self.uniform_blocks(),
            INPUT => self.inputs(),
            OUTPUT => self.outputs(),
            BUFFER_VARIABLE => self.variables(),
            STORAGE_BLOCK => self.storage_blocks(),
            CAPTURED => self.captured(),
            COUNTER_BUFFER => self.counter_buffers(),
            FEEDBACK_BUFFER => self.feedback_buffers(),
            SUBROUTINE_UNIFORM.. => {
                self.subroutines((interface - SUBROUTINE_UNIFORM) as usize, true)
            }
            _ => self.subroutines((interface - SUBROUTINE) as usize, false),
        }
    }
}

fn named(interface: u32) -> bool {
    !matches!(interface, COUNTER_BUFFER | FEEDBACK_BUFFER)
}

/// The resources of a program's interface, none of one whose last link failed.
unsafe fn resources(s: &mut State, id: u32, interface: u32) -> Option<Vec<Resource>> {
    let program = lookup(s, id, PR)?;
    let known = matches!(interface, UNIFORM..=STORAGE_BLOCK | SUBROUTINE..=CAPTURED);
    if !known && named(interface) {
        fail(s, ENUM);
        return None;
    }
    let exe = program.executable().filter(|_| program.linked);
    Some(exe.map_or(Vec::new(), |exe| exe.resources(interface)))
}

fn bytes_of(name: &str, out: *mut u8) -> i32 {
    told(name, out)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_interface(s: &mut State, id: u32, interface: u32, key: u32) -> i32 {
    let Some(all) = resources(s, id, interface) else { return -1 };
    let most = |key: u32| all.iter().map(|one| one.one(key)).max().unwrap_or(0);
    let holders = [UNIFORM_BLOCK, COUNTER_BUFFER, STORAGE_BLOCK, FEEDBACK_BUFFER];
    match key {
        0x92f5 => all.len() as i32,
        0x92f6 if named(interface) => most(NAME_LENGTH),
        0x92f7 if holders.contains(&interface) => most(VARIABLES),
        0x92f8 if matches!(interface, SUBROUTINE_UNIFORM..=0x92f3) => most(COMPATIBLE_COUNT),
        _ => {
            fail(s, if matches!(key, 0x92f6..=0x92f8) { OP } else { ENUM });
            -1
        }
    }
}

/// Where a name is among resources: its own, or an array's without its `[0]`.
fn position(all: &[Resource], name: &str) -> i32 {
    let exact = all.iter().position(|one| one.name() == name);
    let found = exact.or_else(|| {
        all.iter().position(|one| one.name().strip_suffix("[0]") == Some(name))
    });
    found.map_or(-1, |k| k as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_index(
    s: &mut State, id: u32, interface: u32, at: *const u8, n: usize,
) -> i32 {
    if !named(interface) {
        if lookup(s, id, PR).is_some() {
            fail(s, ENUM);
        }
        return -1;
    }
    resources(s, id, interface).map_or(-1, |all| position(&all, &text(input(at, n))))
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_name(
    s: &mut State, id: u32, interface: u32, index: usize, size: i32, out: *mut u8,
) -> i32 {
    let Some(all) = resources(s, id, interface) else { return -1 };
    if !named(interface) {
        fail(s, ENUM);
        return -1;
    }
    let Some(one) = all.get(index).filter(|_| size >= 0) else {
        fail(s, VALUE);
        return -1;
    };
    bytes_of(one.name(), out)
}

/// Each property's values in turn over the properties asked for, as many as `size` takes.
#[no_mangle]
pub unsafe extern "C" fn glsl_resource_properties(
    s: &mut State, id: u32, interface: u32, index: usize, data: *mut i32, count: usize, size: i32,
) -> i32 {
    let Some(all) = resources(s, id, interface) else { return -1 };
    let Some(one) = all.get(index).filter(|_| count != 0 && size >= 0) else {
        fail(s, VALUE);
        return -1;
    };
    let keys: Vec<u32> = (0..count).map(|k| *data.add(k) as u32).collect();
    if keys.iter().any(|&key| !is_property(key)) {
        fail(s, ENUM);
        return -1;
    }
    let mut values = Vec::new();
    for key in keys {
        let Some(found) = one.get(key) else {
            fail(s, OP);
            return -1;
        };
        values.extend_from_slice(found);
    }
    values.truncate(size as usize);
    core::ptr::copy_nonoverlapping(values.as_ptr(), data, values.len());
    values.len() as i32
}

/// What a name's location is of: a uniform's, an attribute's, an output's, its index.
const OF_UNIFORM: u32 = 0;
const OF_ATTRIBUTE: u32 = 1;
const OF_OUTPUT: u32 = 2;
const OF_INDEX: u32 = 3;

fn location(program: &Program, kind: u32, name: &str) -> i32 {
    let Some((base, index)) = element_of(name) else { return -1 };
    let k = index.unwrap_or(0);
    if kind == OF_ATTRIBUTE {
        let Some(one) = program.attributes.iter().find(|one| &*one.name == base) else { return -1 };
        let (inner, size) = element(&one.ty);
        let none = k >= size as u32 || index.is_some() && !one.ty.is_array();
        return if none { -1 } else { (one.location + k * slots(inner)) as i32 };
    }
    let (at, size, array) = if kind == OF_UNIFORM {
        let Some(one) = program.uniforms.iter().find(|one| one.base == base) else { return -1 };
        (one.location, one.size, one.array)
    } else {
        let Some(one) = program.outputs.iter().find(|one| &*one.name == base) else { return -1 };
        if kind == OF_INDEX {
            return one.index as i32;
        }
        (one.location, element(&one.ty).1 as u32, one.ty.is_array())
    };
    if k >= size || index.is_some() && !array { -1 } else { (at + k) as i32 }
}

#[no_mangle]
pub unsafe extern "C" fn glsl_location(
    s: &mut State, id: u32, kind: u32, at: *const u8, n: usize,
) -> i32 {
    linked(s, id).map_or(-1, |exe| location(&exe.linked, kind, &text(input(at, n))))
}

#[no_mangle]
pub unsafe extern "C" fn glsl_resource_location(
    s: &mut State, id: u32, interface: u32, index: bool, at: *const u8, n: usize,
) -> i32 {
    if lookup(s, id, PR).is_none() {
        return -1;
    }
    let kind = match interface {
        OUTPUT => OF_OUTPUT + index as u32,
        INPUT if !index => OF_ATTRIBUTE,
        UNIFORM if !index => OF_UNIFORM,
        SUBROUTINE_UNIFORM..=0x92f3 if !index => u32::MAX,
        _ => {
            fail(s, ENUM);
            return -1;
        }
    };
    let Some(exe) = linked(s, id) else { return -1 };
    let name = text(input(at, n));
    if kind == u32::MAX {
        let all = exe.resources(interface);
        return all.iter().find(|one| one.name() == name).map_or(-1, |one| one.one(LOCATION));
    }
    location(&exe.linked, kind, &name)
}

pub(super) fn log_length(log: &str) -> u32 {
    if log.is_empty() { 0 } else { log.chars().count() as u32 + 1 }
}

/// A log or a source: its bytes to `out`, where there is one, and how many.
#[no_mangle]
pub unsafe extern "C" fn glsl_string(
    s: &mut State, id: u32, kind: u32, source: bool, out: *mut u8,
) -> i32 {
    let Some(one) = lookup(s, id, kind) else { return -1 };
    if out.is_null() {
        return if source { one.source.len() } else { one.log.chars().count() } as i32;
    }
    if source {
        core::ptr::copy_nonoverlapping(one.source.as_ptr(), out, one.source.len());
        return one.source.len() as i32;
    }
    bytes_of(&one.log, out)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_query(s: &mut State, id: u32, kind: u32, key: u32) -> bool {
    let Some(one) = lookup(s, id, kind) else { return false };
    let program = one.kind == PROGRAM;
    let exe = one.executable().map(|exe| &*exe);
    let longest = |all: Vec<Resource>| {
        all.iter().map(|one| one.one(NAME_LENGTH)).max().unwrap_or(0) as u32
    };
    let list = |interface: u32| exe.map_or(Vec::new(), |exe| match interface {
        INPUT => exe.attributes(),
        _ => exe.resources(interface),
    });
    let value = match key {
        0x8b4e if kind == 0 => if program { PROGRAM } else { 0x8b48 },
        0x8b4f if !program => one.kind,
        0x8b4f if kind == 0 => {
            fail(s, OP);
            return false;
        }
        0x8b80 => one.deleted as u32,
        0x8b84 => log_length(&one.log),
        0x9552 if !program => one.spirv.is_some() as u32,
        0x8b81 if !program => one.compiled.is_some() as u32,
        0x8b88 if !program => {
            one.source.len() as u32 + !one.source.is_empty() as u32
        }
        0x8257 if program => one.retrievable as u32,
        0x8258 if program => one.separable as u32,
        0x8741 if program => 0,
        0x8267 if program => {
            let size = exe.filter(|_| one.linked).and_then(|exe| exe.linked.local_size);
            let Some(size) = size else {
                fail(s, OP);
                return false;
            };
            s[read_state::RESULT..read_state::RESULT + 3].copy_from_slice(&size);
            return true;
        }
        0x8b82 if program => one.linked as u32,
        0x8b83 if program => one.valid as u32,
        0x8b85 if program => one.attached.len() as u32,
        0x8a35 if program => longest(list(UNIFORM_BLOCK)),
        0x8a36 if program => exe.map_or(0, |exe| exe.linked.blocks.len()) as u32,
        0x8c76 if program => longest(list(CAPTURED)),
        0x8c7f if program => {
            let feedback = exe.and_then(|exe| exe.linked.feedback.as_ref());
            if feedback.is_some_and(|one| one.separate) { SEPARATE } else { INTERLEAVED }
        }
        0x8c83 if program => list(CAPTURED).len() as u32,
        0x92d9 if program => list(COUNTER_BUFFER).len() as u32,
        0x8b86 if program => list(UNIFORM).len() as u32,
        0x8b87 if program => longest(list(UNIFORM)),
        0x8b89 if program => list(INPUT).len() as u32,
        0x8b8a if program => longest(list(INPUT)),
        _ => {
            fail(s, ENUM);
            return false;
        }
    };
    s[read_state::RESULT] = value;
    true
}

/// A resource the calls before 4.3 list, whatever the last link made of the program: a uniform
/// (0), an attribute (1), a varying captured (2).
#[no_mangle]
pub unsafe extern "C" fn glsl_entry(
    s: &mut State, id: u32, kind: u32, index: usize, out: *mut u32,
) -> usize {
    let Some(program) = lookup(s, id, PR) else { return 0 };
    let all = program.executable().map_or(Vec::new(), |exe| match kind {
        0 => exe.uniforms(),
        1 => exe.attributes(),
        _ => exe.captured(),
    });
    let Some(one) = all.get(index) else {
        fail(s, VALUE);
        return 0;
    };
    *out = one.one(TYPE) as u32;
    *out.add(1) = one.one(ARRAY_SIZE) as u32;
    bytes_of(one.name(), out.add(2).cast()) as usize
}

#[no_mangle]
pub unsafe extern "C" fn glsl_attached(s: &mut State, id: u32, out: *mut u32) -> i32 {
    let Some(program) = lookup(s, id, PR) else { return -1 };
    let all = &program.attached;
    core::ptr::copy_nonoverlapping(all.as_ptr(), out, all.len());
    all.len() as i32
}

#[no_mangle]
pub unsafe extern "C" fn glsl_handle(s: &mut State, key: u32) -> u32 {
    if key != PROGRAM {
        fail(s, ENUM);
        return 0;
    }
    s[CURRENT]
}

#[no_mangle]
pub extern "C" fn glsl_precision(s: &mut State, stage: u32, key: u32) -> bool {
    if !enter(s) {
        return false;
    }
    let format = match (stage, key) {
        (VERTEX | FRAGMENT, 0x8df0..=0x8df2) => [127, 127, 23],
        (VERTEX | FRAGMENT, 0x8df3..=0x8df5) => [31, 30, 0],
        _ => {
            fail(s, ENUM);
            return false;
        }
    };
    s[read_state::RESULT..read_state::RESULT + 3].copy_from_slice(&format);
    true
}

// Uniform blocks (3.1 section 2.11.4).

/// A program's uniform blocks, and the one of an index, or INVALID_VALUE.
unsafe fn block_of(s: &mut State, id: u32, index: usize) -> Option<&'static mut Executable> {
    let exe = lookup(s, id, PR)?.executable().filter(|exe| index < exe.linked.blocks.len());
    if exe.is_none() {
        fail(s, VALUE);
    }
    exe
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_index(s: &mut State, id: u32, at: *const u8, n: usize) -> i32 {
    let Some(program) = lookup(s, id, PR) else { return -1 };
    let exe = program.executable().filter(|_| program.linked);
    let name = text(input(at, n));
    exe.and_then(|exe| {
        let all = &exe.linked.blocks;
        let exact = all.iter().position(|one| one.name == name);
        exact.or_else(|| all.iter().position(|one| one.element == 0 && *one.block == *name))
    }).map_or(-1, |k| k as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_name(
    s: &mut State, id: u32, index: usize, out: *mut u8,
) -> i32 {
    block_of(s, id, index).map_or(0, |exe| bytes_of(&exe.linked.blocks[index].name, out))
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_binding(s: &mut State, id: u32, index: usize, binding: u32) {
    let Some(exe) = block_of(s, id, index) else { return };
    if binding >= 24 {
        fail(s, VALUE);
        return;
    }
    exe.blocks[index] = binding;
}

#[no_mangle]
pub unsafe extern "C" fn glsl_storage_binding(s: &mut State, id: u32, index: usize, binding: u32) {
    let Some(program) = lookup(s, id, PR) else { return };
    match program.executable() {
        Some(exe) if index < exe.storage.len() && binding < 8 => exe.storage[index] = binding,
        _ => {
            fail(s, VALUE);
        }
    }
}

/// Writes a property's values, and answers how many; an unknown one is INVALID_ENUM.
unsafe fn answer(s: &mut State, one: &Resource, key: Option<u32>, out: *mut i32) -> usize {
    let Some(found) = key.and_then(|key| one.get(key)) else {
        fail(s, ENUM);
        return 0;
    };
    core::ptr::copy_nonoverlapping(found.as_ptr(), out, found.len());
    found.len()
}

#[no_mangle]
pub unsafe extern "C" fn glsl_block_query(
    s: &mut State, id: u32, index: usize, key: u32, out: *mut i32,
) -> usize {
    let Some(exe) = block_of(s, id, index) else { return 0 };
    let property = Some(match key {
        0x8a3f => BUFFER_BINDING,
        0x8a40 => DATA_SIZE,
        0x8a41 => NAME_LENGTH,
        0x8a42 => VARIABLES,
        0x8a43 => ACTIVE_VARIABLES,
        0x8a44 => REFERENCED,
        0x84f0 => REFERENCED + 1,
        0x84f1 => REFERENCED + 2,
        0x8a45 => REFERENCED + 3,
        0x8a46 => REFERENCED + 4,
        0x90ec => REFERENCED + 5,
        _ => 0,
    });
    answer(s, &exe.uniform_blocks()[index], property, out)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_counter_query(
    s: &mut State, id: u32, index: usize, key: u32, out: *mut i32,
) -> usize {
    let Some(program) = lookup(s, id, PR) else { return 0 };
    let exe = program.executable().filter(|_| program.linked);
    let all = exe.map_or(Vec::new(), |exe| exe.counter_buffers());
    let Some(one) = all.get(index) else {
        fail(s, VALUE);
        return 0;
    };
    let property = Some(match key {
        0x92c1 => BUFFER_BINDING,
        0x92c4 => DATA_SIZE,
        0x92c5 => VARIABLES,
        0x92c6 => ACTIVE_VARIABLES,
        0x92c7..=0x92cb => REFERENCED + key - 0x92c7,
        0x90ed => REFERENCED + 5,
        _ => 0,
    });
    answer(s, one, property, out)
}

/// A uniform's place among the active ones, -1 for a name that is none, -2 for a program that
/// is none.
#[no_mangle]
pub unsafe extern "C" fn glsl_uniform_index(
    s: &mut State, id: u32, at: *const u8, n: usize,
) -> i32 {
    let Some(program) = lookup(s, id, PR) else { return -2 };
    let exe = program.executable().filter(|_| program.linked);
    exe.map_or(-1, |exe| position(&exe.uniforms(), &text(input(at, n))))
}

/// A property of each uniform a list of places names, over the list.
#[no_mangle]
pub unsafe extern "C" fn glsl_uniform_properties(
    s: &mut State, id: u32, key: u32, data: *mut i32, count: usize,
) -> bool {
    let Some(program) = lookup(s, id, PR) else { return false };
    let all = program.executable().map_or(Vec::new(), |exe| exe.uniforms());
    let list = core::slice::from_raw_parts_mut(data, count);
    if list.iter().any(|&k| k as u32 as usize >= all.len()) {
        fail(s, VALUE);
        return false;
    }
    let property = match key {
        0x8a37 => TYPE,
        0x8a38 => ARRAY_SIZE,
        0x8a39 => NAME_LENGTH,
        0x8a3a => BLOCK_INDEX,
        0x8a3b => OFFSET,
        0x8a3c => ARRAY_STRIDE,
        0x8a3d => MATRIX_STRIDE,
        0x8a3e => IS_ROW_MAJOR,
        0x92da => COUNTER_BUFFER_INDEX,
        _ => {
            fail(s, ENUM);
            return false;
        }
    };
    list.iter_mut().for_each(|k| *k = all[*k as usize].one(property));
    true
}

// Subroutines (4.0 section 2.11.7).

fn stage_of(s: &mut State, kind: u32) -> Option<Stage> {
    if !enter(s) {
        return None;
    }
    Some(match kind {
        VERTEX => Stage::Vertex,
        FRAGMENT => Stage::Fragment,
        COMPUTE => Stage::Compute,
        0x8e88 => Stage::TessControl,
        0x8e87 => Stage::TessEvaluation,
        0x8dd9 => Stage::Geometry,
        _ => {
            fail(s, ENUM);
            return None;
        }
    })
}

/// A stage's functions and uniforms of a program, None for one that is not linked.
unsafe fn table_of(
    s: &mut State, id: u32, kind: u32,
) -> Option<Option<&'static Subroutines>> {
    let stage = stage_of(s, kind)?;
    let program = lookup(s, id, PR)?;
    let exe = program.executable().filter(|_| program.linked);
    Some(exe.map(|exe| &exe.linked.subroutines[stage as usize]))
}

#[no_mangle]
pub unsafe extern "C" fn glsl_choose_subroutines(
    s: &mut State, kind: u32, at: *const u32, count: usize,
) {
    if listed::keep(s, Listed::Subroutines, &[kind], at.cast(), 4 * count) { return; }
    let Some(stage) = stage_of(s, kind) else { return };
    let Some(exe) = ready(s) else {
        fail(s, OP);
        return;
    };
    let indices = core::slice::from_raw_parts(at, count);
    let table = &exe.linked.subroutines[stage as usize];
    let known = |index: &u32| table.functions.iter().any(|one| one.2 == *index);
    if count != table.locations as usize || !indices.iter().all(known) {
        fail(s, VALUE);
        return;
    }
    let fits = |one: &link::SubroutineUniform| {
        one.compatible.contains(&indices[one.location as usize])
    };
    if !table.uniforms.iter().all(fits) {
        fail(s, OP);
        return;
    }
    exe.choices[stage as usize] = (count != 0).then(|| indices.to_vec());
}

#[no_mangle]
pub unsafe extern "C" fn glsl_chosen_subroutine(s: &mut State, kind: u32, location: u32) -> i32 {
    let Some(stage) = stage_of(s, kind) else { return -1 };
    let Some(exe) = ready(s) else {
        fail(s, OP);
        return -1;
    };
    let table = &exe.linked.subroutines[stage as usize];
    if location >= table.locations {
        fail(s, VALUE);
        return -1;
    }
    if let Some(all) = &exe.choices[stage as usize] {
        return all[location as usize] as i32;
    }
    // Never chosen: what a draw calls, its type's first.
    let uniform = table.uniforms.iter().find(|one| one.location == location);
    uniform.and_then(|one| one.compatible.first()).map_or(0, |&k| k as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_subroutine_slot(
    s: &mut State, id: u32, kind: u32, uniform: bool, at: *const u8, n: usize,
) -> i32 {
    let Some(Some(table)) = table_of(s, id, kind) else { return -1 };
    let name = text(input(at, n));
    let found = if uniform {
        table.uniforms.iter().find(|one| *one.name == *name).map(|one| one.location)
    } else {
        table.functions.iter().find(|one| *one.0 == *name).map(|one| one.2)
    };
    found.map_or(-1, |k| k as i32)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_subroutine_name(
    s: &mut State, id: u32, kind: u32, uniform: bool, index: usize, out: *mut u8,
) -> i32 {
    let Some(table) = table_of(s, id, kind) else { return -1 };
    // A uniform is listed in the order declared, a function by its index, which may leave gaps.
    let found = table.and_then(|table| if uniform {
        table.uniforms.get(index).map(|one| &one.name)
    } else {
        table.functions.iter().find(|one| one.2 as usize == index).map(|one| &one.0)
    });
    let Some(name) = found else {
        fail(s, VALUE);
        return -1;
    };
    bytes_of(name, out)
}

#[no_mangle]
pub unsafe extern "C" fn glsl_subroutine_uniform(
    s: &mut State, id: u32, kind: u32, index: usize, key: u32, out: *mut u32,
) -> i32 {
    let Some(table) = table_of(s, id, kind) else { return -1 };
    let Some(one) = table.and_then(|table| table.uniforms.get(index)) else {
        fail(s, VALUE);
        return -1;
    };
    *out = match key {
        COMPATIBLE_COUNT => one.compatible.len() as u32,
        COMPATIBLE => {
            core::ptr::copy_nonoverlapping(one.compatible.as_ptr(), out, one.compatible.len());
            return one.compatible.len() as i32;
        }
        0x8a38 => 1,
        0x8a39 => one.name.len() as u32 + 1,
        _ => {
            fail(s, ENUM);
            return -1;
        }
    };
    1
}

#[no_mangle]
pub unsafe extern "C" fn glsl_stage_info(s: &mut State, id: u32, kind: u32, key: u32) -> i32 {
    let Some(table) = table_of(s, id, kind) else { return -1 };
    if !matches!(key, 0x8de5 | 0x8de6 | 0x8e47..=0x8e49) {
        fail(s, ENUM);
        return -1;
    }
    let Some(table) = table else { return 0 };
    let (functions, uniforms) = (&table.functions, &table.uniforms);
    match key {
        0x8de5 => functions.len() as i32,
        0x8de6 => uniforms.len() as i32,
        0x8e47 => table.locations as i32,
        0x8e48 => functions.iter().map(|one| one.0.len() as i32 + 1).max().unwrap_or(0),
        _ => uniforms.iter().map(|one| one.name.len() as i32 + 1).max().unwrap_or(0),
    }
}
