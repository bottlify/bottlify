/*
 * Copyright © 2026 Bottlify Project
 * Licensed under the Mozilla Public License, version 2.0
 * See LICENSE for details
 */

//! The elementary functions a constant expression may call, by their series. The compiler's own
//! have tables that no module loaded at an address of its run's can reach. A result is rounded
//! to a float after, so the last bits of a double are not looked after.

use core::f64::consts::{FRAC_2_PI, LN_2, SQRT_2};

/// ln 2 and half a pi in parts, the first with so few digits that its product with a small
/// integer is exact.
const LN_2_PARTS: [f64; 2] = [0.693_147_180_369_123_816_49, 1.908_214_929_270_587_7e-10];
const HALF_PI_PARTS: [f64; 3] =
    [1.570_796_326_734_125_614_17, 6.077_100_506_303_966e-11, 2.022_266_248_795_950_6e-21];

fn floor(x: f64) -> f64 {
    let whole = x as i64 as f64;
    if whole > x { whole - 1. } else { whole }
}

/// 2 to the power of an integer in a double's range.
fn two_to(k: i64) -> f64 {
    f64::from_bits(((k + 1023) as u64) << 52)
}

pub fn exp(x: f64) -> f64 {
    if x.is_nan() {
        return x;
    }
    if x > 709.79 {
        return f64::INFINITY;
    }
    if x < -745.2 {
        return 0.;
    }
    let k = floor(x / LN_2 + 0.5);
    let r = x - k * LN_2_PARTS[0] - k * LN_2_PARTS[1];
    let sum = (1..=14).rev().fold(1., |sum, n| 1. + sum * r / n as f64);
    // In two steps: the whole power may be past a double's range where the result is not.
    let half = k as i64 / 2;
    sum * two_to(half) * two_to(k as i64 - half)
}

pub fn log(x: f64) -> f64 {
    if x.is_nan() || x < 0. {
        return f64::NAN;
    }
    if x == 0. {
        return f64::NEG_INFINITY;
    }
    if x.is_infinite() {
        return x;
    }
    let small = x < f64::MIN_POSITIVE;
    let bits = (if small { x * two_to(54) } else { x }).to_bits();
    let mut k = (bits >> 52) as i64 - 1023 - if small { 54 } else { 0 };
    let mut m = f64::from_bits(bits & ((1 << 52) - 1) | 1023 << 52);
    if m > SQRT_2 {
        m /= 2.;
        k += 1;
    }
    let s = (m - 1.) / (m + 1.);
    let square = s * s;
    let sum = (0..13).rev().fold(0., |sum, n| sum * square + 1. / (2 * n + 1) as f64);
    k as f64 * LN_2_PARTS[0] + (2. * s * sum + k as f64 * LN_2_PARTS[1])
}

/// The sine of x and `quarter` quarters of a turn.
fn turned(x: f64, quarter: i64) -> f64 {
    if !x.is_finite() {
        return f64::NAN;
    }
    let n = floor(x * FRAC_2_PI + 0.5);
    let r = HALF_PI_PARTS.iter().fold(x, |r, part| r - n * part);
    let quarter = (n as i64 + quarter) & 3;
    let first = (quarter + 1) & 1;
    // The series of the sine from r, of the cosine from 1: each term the one before by -r^2
    // over the next two numbers.
    let sum = (1..=9).rev().fold(1., |sum, k| {
        let n = (2 * k + first) as f64;
        1. - sum * r * r / (n * (n - 1.))
    });
    let value = if first == 1 { r * sum } else { sum };
    if quarter & 2 == 0 { value } else { -value }
}

pub fn sin(x: f64) -> f64 {
    turned(x, 0)
}

pub fn cos(x: f64) -> f64 {
    turned(x, 1)
}

pub fn pow(x: f64, y: f64) -> f64 {
    let whole = floor(y) == y && y.abs() < 1e15;
    if whole && y.abs() <= 64. {
        let (mut n, mut by, mut value) = (y.abs() as u32, x, 1.);
        while n != 0 {
            if n & 1 != 0 {
                value *= by;
            }
            by *= by;
            n >>= 1;
        }
        return if y < 0. { 1. / value } else { value };
    }
    if x < 0. && !whole {
        return f64::NAN;
    }
    if x == 0. {
        return if y > 0. { 0. } else { f64::INFINITY };
    }
    let value = exp(y * log(x.abs()));
    if x < 0. && y as i64 & 1 != 0 { -value } else { value }
}
