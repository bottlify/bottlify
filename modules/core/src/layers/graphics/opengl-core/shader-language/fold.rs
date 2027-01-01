/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The arithmetic of constant expressions: in doubles, each result made the value of its type.

use super::prelude::*;
use super::shader::Constant;
use super::tree::Op;
use super::types::Base;

// The compiler's own library has these on a target without one of C.
extern "C" {
    fn sin(x: f64) -> f64;
    fn cos(x: f64) -> f64;
    fn exp(x: f64) -> f64;
    fn log(x: f64) -> f64;
    fn pow(x: f64, y: f64) -> f64;
    fn floor(x: f64) -> f64;
    fn ceil(x: f64) -> f64;
    fn trunc(x: f64) -> f64;
    fn sqrt(x: f64) -> f64;
}

/// A number as the 32 bits an integer of it has, modulo their range.
pub fn to_bits(value: f64) -> u32 {
    if !value.is_finite() {
        return 0;
    }
    const RANGE: f64 = 4294967296.;
    let rest = unsafe { trunc(value) } % RANGE;
    (if rest < 0. { rest + RANGE } else { rest }) as u32
}

pub fn cast(value: f64, base: Base) -> f64 {
    match base {
        Base::Float => value as f32 as f64,
        Base::Double => value,
        Base::Int => to_bits(value) as i32 as f64,
        Base::Uint => to_bits(value) as f64,
        Base::Bool => (value != 0.) as u32 as f64,
    }
}

/// Component by component, a scalar standing for each of the other's.
fn zip(a: &[f64], b: &[f64], op: impl Fn(f64, f64) -> f64) -> Vec<f64> {
    let at = |side: &[f64], k: usize| if side.len() == 1 { side[0] } else { side[k] };
    (0..a.len().max(b.len())).map(|k| op(at(a, k), at(b, k))).collect()
}

/// An arithmetic or bitwise operator over two constants of a base.
pub fn binary(op: Op, base: Base, a: &[f64], b: &[f64]) -> Constant {
    let integer = matches!(base, Base::Int | Base::Uint);
    let bits = |x: f64, y: f64| (to_bits(x), to_bits(y));
    let made = zip(a, b, |x, y| {
        let (u, v) = bits(x, y);
        let whole = match op {
            Op::Mul if integer => u.wrapping_mul(v),
            Op::And => u & v,
            Op::Or => u | v,
            Op::Xor => u ^ v,
            Op::Shl => u.wrapping_shl(v),
            Op::Shr if base == Base::Uint => u.wrapping_shr(v),
            Op::Shr => (u as i32).wrapping_shr(v) as u32,
            _ => {
                let value = match op {
                    Op::Add => x + y,
                    Op::Sub => x - y,
                    Op::Mul => x * y,
                    Op::Div if integer && y == 0. => 0.,
                    Op::Div => x / y,
                    _ if y == 0. => 0.,
                    _ => x % y,
                };
                return cast(value, base);
            }
        };
        cast(whole as f64, base)
    });
    made.into()
}

/// The few built-in functions a constant expression is seen to use.
pub fn call(name: &str, args: &[&[f64]], base: Base) -> Option<Constant> {
    if base == Base::Bool {
        return None;
    }
    let pi = core::f64::consts::PI;
    let one = |x: f64| unsafe {
        Some(match name {
            "abs" => x.abs(),
            "floor" => floor(x),
            "ceil" => ceil(x),
            "sqrt" => sqrt(x),
            "sin" => sin(x),
            "cos" => cos(x),
            "exp" => exp(x),
            "log" => log(x),
            "trunc" => trunc(x),
            "radians" => x * pi / 180.,
            "degrees" => x * 180. / pi,
            _ => return None,
        })
    };
    let made = match (name, args) {
        ("min", [a, b]) => zip(a, b, f64::min),
        ("max", [a, b]) => zip(a, b, f64::max),
        ("pow", [a, b]) => zip(a, b, |x, y| unsafe { pow(x, y) }),
        ("clamp", [x, low, high]) => zip(&zip(x, low, f64::max), high, f64::min),
        ("length", [a]) => {
            let most = a.iter().fold(0f64, |most, x| most.max(x.abs()));
            let sum: f64 = a.iter().map(|x| (x / most) * (x / most)).sum();
            vec![if most == 0. { 0. } else { most * unsafe { sqrt(sum) } }]
        }
        (_, [a]) => a.iter().map(|&x| one(x)).collect::<Option<Vec<f64>>>()?,
        _ => return None,
    };
    Some(made.into_iter().map(|value| cast(value, base)).collect())
}
