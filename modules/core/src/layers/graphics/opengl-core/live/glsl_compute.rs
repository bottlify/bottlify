/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! Compute stages keep the same immutable units, block reflection and
//! uniform store as graphics stages. Only hardware binding is left to JS.
use super::*;
// Append only validated tokens and decimal values to the bounded output.
trait Part { fn put(self,c:&mut Kernel)->Result<(),()>; }
impl Part for &str {fn put(self,c:&mut Kernel)->Result<(),()>{c.write_str(self)}}
impl Part for usize {fn put(self,c:&mut Kernel)->Result<(),()>{
    if self>=10 {(self/10).put(c)?;}
    c.write_char((b'0'+(self%10) as u8) as char)
}}
macro_rules! out {
    ($c:ident, $($x:expr),+) => {{ $( ($x).put($c).ok()?; )+ }}
}

const CS_VARIABLE:u8 = 14;
pub struct Kernel {
    atomic_members: u64,
    pub group: [u32;3],
    pub declared: bool,
    pub uniform_count: usize,
    pub length: usize,
    pub text: [u8;32768],
}
impl Kernel {
    fn write_char(&mut self, value:char)->Result<(),()>{
        *self.text.get_mut(self.length).ok_or(())?=value as u8;
        self.length+=1;
        Ok(())
    }
    fn write_str(&mut self, s: &str) -> Result<(),()> {
        let next = self.length + s.len();
        self.text.get_mut(self.length..next).ok_or(())?.copy_from_slice(s.as_bytes());
        self.length = next;
        Ok(())
    }
}
fn atomic(op:&str)->bool{
    matches!(op,"atomicAdd"|"atomicMin"|"atomicMax"|"atomicAnd"|"atomicOr"|"atomicXor"|"atomicExchange")
}
fn spelling(t:Ty)->Option<&'static str>{
    if t.cols != 1 {return None;}
    [
        ["f32","vec2f","vec3f","vec4f"],
        ["i32","vec2i","vec3i","vec4i"],
        ["u32","vec2u","vec3u","vec4u"],
    ].get(t.base as usize)?.get(t.rows as usize-1).copied()
}
fn word(name:&Name)->Option<&str>{
    core::str::from_utf8(short(name)).ok()
}
fn field(v:&Symbol)->Option<&str>{
    word(&v.name)?.rsplit('.').next()
}

impl Parser<'_, '_> {
    fn kernel(&mut self,c:&mut Kernel)->Option<()> {
        self.next()?;
        if self.token=="#" {
            self.next()?;
            self.take("version")?;
            self.next()?.parse::<u32>().ok()?;
            if self.token=="core" {self.next()?;}
        }
        let mut shared_bytes = 0usize;
        c.group=[1;3];
        while self.token!="void" {
            let mut binding=None;
            let mut local=false;
            let mut compact=false;
            if self.token=="layout" {
                self.next()?;
                self.take("(")?;
                loop {
                    let key=self.next()?;
                    if key=="std430" {compact=true;}
                    else {
                        self.take("=")?;
                        let n=self.next()?.parse::<usize>().ok()?;
                        match key {
                            "binding"=>binding=Some(n),
                            "local_size_x" | "local_size_y" | "local_size_z"=>{
                                let i=(key.as_bytes()[11]-b'x') as usize;
                                if n==0 || n>[256,256,64][i] {return None;}
                                c.group[i]=n as u32;
                                local=true;
                            }
                            _=>return None,
                        }
                    }
                    if self.token!="," {break;}
                    self.next()?;
                }
                self.take(")")?;
            }
            if local {
                self.take("in")?;
                self.take(";")?;
                c.declared=true;
                continue;
            }
            while matches!(self.token,"readonly"|"writeonly"|"coherent"|"restrict") {self.next()?;}
            match self.next()? {
                "buffer"=>{
                    if !compact {return None;}
                    let name=self.next()?;
                    let k=self.unit.block_count;
                    if k>=8 {return None;}
                    self.interface_block(name,4,binding,false,true)?;
                    let b=self.unit.blocks[k];
                    if b.array {return None;}
                    out!(c, "struct Block", k, " {\n");
                    for j in b.first..b.first+b.members {
                        let v=&mut self.unit.names[j];
                        v.used=true;
                        let mut t=spelling(v.ty)?;
                        if c.atomic_members & (1u64<<j)!=0 {
                            t=match t {"i32"=>"atomic<i32>","u32"=>"atomic<u32>",_=>return None};
                        }
                        out!(c, "m_", field(v)?, ": ");
                        if !v.array {out!(c, t);}
                        else if v.size==0 {
                            if j+1!=b.first+b.members {return None;}
                            out!(c, "array<", t, ">");
                        } else {out!(c, "array<", t, ", ", v.size as usize, ">");}
                        out!(c, ",\n");
                    }
                    out!(c, "}\n@group(0) @binding(", k, ") var<storage, read_write> b", k, ": Block", k, ";\n");
                }
                "uniform"=>{
                    let t=ty(self.next()?)?;
                    spelling(t)?;
                    let n=self.next()?;
                    let index=self.unit.declare(n,UNIFORM,t,1,false,255)?;
                    self.unit.names[index].used=true;
                    self.unit.names[index].assigned=c.uniform_count as u16;
                    c.uniform_count+=1;
                    self.take(";")?;
                }
                "shared"=>{
                    let t=ty(self.next()?)?;
                    let name=self.next()?;
                    let k=self.unit.declare(name,CS_VARIABLE,t,1,false,255)?;
                    self.take("[")?;
                    let count=self.next()?.parse::<usize>().ok()?;
                    if count==0 || count>4096 {return None;}
                    shared_bytes+=count*if t.rows==3 {16}else{t.rows as usize*4};
                    if shared_bytes>16384 {return None;}
                    self.take("]")?;
                    self.take(";")?;
                    out!(c, "var<workgroup> l", k, ": array<", spelling(t)?, ", ", count, ">;\n");
                }
                _=>return None,
            }
        }
        self.take("void")?;
        self.take("main")?;
        self.take("(")?;
        if self.token=="void" {self.next()?;}
        self.take(")")?;
        if c.uniform_count!=0 {
            out!(c, "@group(0) @binding(8) var<uniform> u: array<vec4u, ", c.uniform_count, ">;\n");
        }
        out!(c, "@compute @workgroup_size(", c.group[0] as usize, ", ", c.group[1] as usize, ", ", c.group[2] as usize, ")\n");
        c.write_str("fn computeMain(@builtin(global_invocation_id) gid: vec3u,
            @builtin(local_invocation_id) lid: vec3u, @builtin(local_invocation_index) li: u32,
            @builtin(workgroup_id) wid: vec3u, @builtin(num_workgroups) groups: vec3u) ").ok()?;
        self.statements(c,0)?;
        self.token.is_empty().then_some(())
    }
    fn statements(&mut self,c:&mut Kernel,depth:u32)->Option<()> {
        if depth>=24 {return None;}
        self.take("{")?;
        c.write_str("{\n").ok()?;
        while self.token!="}" {
            if self.token=="if" {
                self.next()?;
                self.take("(")?;
                c.write_str("if (").ok()?;
                self.expression(c,0)?;
                self.take(")")?;
                c.write_char(')').ok()?;
                self.statements(c,depth+1)?;
                if self.token=="else" {
                    self.next()?;
                    c.write_str("else ").ok()?;
                    self.statements(c,depth+1)?;
                }
                continue;
            }
            match self.token {
                "memoryBarrierShared"|"barrier"|"memoryBarrierBuffer"=>{
                    let barrier=if self.next()?=="memoryBarrierBuffer" {"storageBarrier"}else{"workgroupBarrier"};
                    self.take("(")?;
                    self.take(")")?;
                    out!(c, barrier, "()");
                }
                t if atomic(t)=>{self.atomic_call(c,0)?;}
                "return"=>{self.next()?;c.write_str("return").ok()?;}
                _=>{
                    if let Some(t)=ty(self.token) {
                        self.next()?;
                        let n=self.next()?;
                        let k=self.unit.declare(n,CS_VARIABLE,t,1,false,255)?;
                        out!(c, "var l", k, ": ", spelling(t)?);
                        if self.token=="=" {
                            self.next()?;
                            c.write_str(" = ").ok()?;
                            self.expression(c,0)?;
                        }
                    } else {
                        let id=self.variable(c,true)?;
                        if c.atomic_members & (1u64<<id)!=0 {return None;}
                        self.suffix(c,0)?;
                        let op=match self.next()? {
                            "="=>"=","*="=>"*=",
                            x @ ("+"|"-"|"/"|"%"|"&"|"|"|"^")=>{
                                self.take("=")?;
                                c.write_str(x).ok()?;
                                "="
                            }
                            _=>return None,
                        };
                        out!(c, op, " ");
                        self.expression(c,0)?;
                    }
                }
            }
            self.take(";")?;
            c.write_str(";\n").ok()?;
        }
        self.take("}")?;
        c.write_str("}\n").ok()?;
        Some(())
    }
    fn variable(&mut self,c:&mut Kernel,write:bool)->Option<usize> {
        let token=self.next()?;
        let n=label(token)?;
        if let Some(k)=self.unit.blocks[..self.unit.block_count].iter().position(|b|b.instance==n) {
            self.take(".")?;
            let member=self.next()?;
            let b=self.unit.blocks[k];
            let index=self.unit.names[b.first..b.first+b.members].iter().position(|v|field(v)==Some(member))?;
            out!(c, "b", k, ".m_", member);
            return Some(b.first+index);
        } else {
            let k=self.unit.index(token)?;
            let v=self.unit.names[k];
            match v.kind {
                CS_VARIABLE=>out!(c, "l", k),
                MEMBER=>out!(c, "b", v.member.block, ".m_", field(&v)?),
                UNIFORM if !write=>{
                    let sw=&"xyzw"[..v.ty.rows as usize];
                    out!(c, "bitcast<", spelling(v.ty)?, ">(u[", v.assigned as usize, "].", sw, ")");
                }
                _=>return None,
            }
            return Some(k);
        }
    }
    fn atomic_call(&mut self,c:&mut Kernel,depth:u32)->Option<()>{
        let op=self.next()?;
        self.take("(")?;
        out!(c,op,"(&");
        let id=self.variable(c,true)?;
        let v=self.unit.names[id];
        if v.kind!=MEMBER || v.ty.rows!=1 || !matches!(v.ty.base,INT|UINT) {return None;}
        c.atomic_members|=1u64<<id;
        self.suffix(c,depth)?;
        self.take(",")?;
        c.write_str(", ").ok()?;
        self.expression(c,depth+1)?;
        self.take(")")?;
        c.write_char(')').ok()?;
        Some(())
    }
    fn expression(&mut self,c:&mut Kernel,depth:u32)->Option<()> {
        if depth>=32 {return None;}
        loop {
            while matches!(self.token,"!"|"-"|"~"|"+") {
                let t=self.next()?;
                if t!="+" {out!(c, t, " ");}
            }
            let t=self.token;
            let builtin=match t {
                "gl_GlobalInvocationID"=>"gid","gl_LocalInvocationID"=>"lid",
                "gl_LocalInvocationIndex"=>"li","gl_WorkGroupID"=>"wid","gl_NumWorkGroups"=>"groups",
                _=>"",
            };
            let constructor=ty(t).and_then(spelling);
            if atomic(t) {self.atomic_call(c,depth)?;}
            else if t=="(" || constructor.is_some() || matches!(t,"abs"|"min"|"max"|"clamp"|"mix"|"sin"|"cos"|"sqrt"|"dot"|"floor"|"ceil"|"round"|"normalize"|"length"|"pow"|"exp"|"log") {
                if t!="(" {
                    c.write_str(constructor.unwrap_or(t)).ok()?;
                    self.next()?;
                }
                self.take("(")?;
                c.write_char('(').ok()?;
                loop {
                    self.expression(c,depth+1)?;
                    if self.token!="," {break;}
                    self.next()?;
                    c.write_str(", ").ok()?;
                }
                self.take(")")?;
                c.write_char(')').ok()?;
            } else if !builtin.is_empty() {
                self.next()?;
                c.write_str(builtin).ok()?;
            } else if t=="gl_WorkGroupSize" {
                self.next()?;
                out!(c, "vec3u(", c.group[0] as usize, "u, ", c.group[1] as usize, "u, ", c.group[2] as usize, "u)");
            } else if t.parse::<f32>().is_ok_and(f32::is_finite) && t.as_bytes().first().is_some_and(|x|x.is_ascii_digit()||*x==b'.') {
                self.next()?;
                c.write_str(t).ok()?;
                if matches!(self.token,"u"|"U"|"f") {
                    let suffix=if self.next()?=="f" {'f'}else{'u'};
                    c.write_char(suffix).ok()?;
                }
            } else {
                let start=c.length;
                let id=self.variable(c,false)?;
                if c.atomic_members & (1u64<<id)!=0 {return None;}
                if self.token=="."&&self.rest.trim_start().starts_with("length") {
                    self.take(".")?;
                    self.take("length")?;
                    self.take("(")?;
                    self.take(")")?;
                    let prefix="i32(arrayLength(&";
                    if c.length+prefix.len()+2>c.text.len() {return None;}
                    c.text.copy_within(start..c.length,start+prefix.len());
                    c.text[start..start+prefix.len()].copy_from_slice(prefix.as_bytes());
                    c.length+=prefix.len();
                    c.write_str("))").ok()?;
                }
            }
            self.suffix(c,depth)?;
            if !matches!(self.token,"+"|"-"|"*"|"/"|"%"|"&"|"|"|"^"|"=="|"!="|"<"|">"|"<="|">="|"&&") {break;}
            out!(c, " ", self.next()?, " ");
        }
        Some(())
    }
    fn suffix(&mut self,c:&mut Kernel,depth:u32)->Option<()> {
        while matches!(self.token,"["|".") {
            if self.next()?=="[" {
                c.write_char('[').ok()?;
                self.expression(c,depth+1)?;
                self.take("]")?;
                c.write_char(']').ok()?;
            } else {
                let f=self.next()?;
                if f.is_empty()||f.len()>4||!f.bytes().all(|b|b"xyzwrgba".contains(&b)) {return None;}
                out!(c, ".", f);
            }
        }
        Some(())
    }
}
pub fn compile(unit:&mut Unit,source:&[u8],c:&mut Kernel)->Result<(),usize>{
    if !source.is_ascii() {return Err(0);}
    let mut p=Parser {rest:core::str::from_utf8(source).unwrap(),token:"",unit,frag:false};
    p.kernel(c).ok_or_else(||source.len()-p.rest.len())?;
    // Atomics qualify the field, not just one call. Repeat lowering only
    // when an intrinsic requires its scalar's type to change to atomic<T>.
    if c.atomic_members!=0 {
        c.length=0;
        c.uniform_count=0;
        p.unit.len=0;
        p.unit.block_count=0;
        p.rest=core::str::from_utf8(source).unwrap();
        p.token="";
        p.kernel(c).ok_or_else(||source.len()-p.rest.len())?;
    }
    Ok(())
}
