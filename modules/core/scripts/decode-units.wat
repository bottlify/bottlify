;; Copyright © 2026 Bottlify Project. Mozilla Public License, version 2.0.
;; Read only. The caller passes at most 8192 complete UTF-16 units from a single frame.
;; Reuse one Wasm array and up to 64 short results, scoped to this run's memory.
(module
  (type $words (array (mut i16)))
  (import "run" "memory" (memory MEMORY shared))
  (import "wasm:js-string" "fromCharCodeArray"
    (func $string (param (ref null $words) i32 i32) (result (ref extern))))
  (import "wasm:js-string" "length" (func $length (param externref) (result i32)))
  (import "wasm:js-string" "charCodeAt"
    (func $unit (param externref i32) (result i32)))
  (global $scratch (ref $words) (array.new_default $words (i32.const 8192)))
  (table $previous 64 64 externref)

  ;; A hit requires every code unit to match. Buffer addresses are reused by the guest.
  (func $same (param $s externref) (param $count i32) (result i32)
    (local $i i32)
    (if (ref.is_null (local.get $s)) (then (return (i32.const 0))))
    (if (i32.ne (call $length (local.get $s)) (local.get $count)) (then (return (i32.const 0))))
    (loop $check
      (if (i32.eq (local.get $i) (local.get $count)) (then (return (i32.const 1))))
      (if (i32.ne (array.get_u $words (global.get $scratch) (local.get $i))
                  (call $unit (local.get $s) (local.get $i)))
        (then (return (i32.const 0))))
      (local.set $i (i32.add (local.get $i) (i32.const 1)))
      (br $check))
    unreachable)

  (func (export "decode") (param $address NUMBER) (param $count i32) (result externref)
    (local $p ADDRESS) (local $i i32) (local $u i32) (local $key i32) (local $s externref)
    (local.set $p POINTER)
    (block $done
      (loop $load
        (br_if $done (i32.eq (local.get $i) (local.get $count)))
        (local.set $u (i32.load16_u align=1 (local.get $p)))
        (array.set $words (global.get $scratch) (local.get $i) (local.get $u))
        (local.set $key (i32.add (i32.mul (local.get $key) (i32.const 31)) (local.get $u)))
        (local.set $p (ADDRESS.add (local.get $p) (ADDRESS.const 2)))
        (local.set $i (i32.add (local.get $i) (i32.const 1)))
        (br $load)))
    (if (i32.gt_u (local.get $count) (i32.const 256))
      (then (return (call $string (global.get $scratch) (i32.const 0) (local.get $count)))))
    ;; Two ways per bucket. Alternating names with the same hash should
    ;; cost two strings, not one fresh string on every lookup.
    (local.set $key (i32.shr_u (i32.mul (local.get $key) (i32.const 2654435761)) (i32.const 27)))
    (local.set $s (table.get $previous (local.get $key)))
    (if (call $same (local.get $s) (local.get $count)) (then (return (local.get $s))))
    (local.set $i (i32.add (local.get $key) (i32.const 32)))
    (local.set $s (table.get $previous (local.get $i)))
    (if (i32.eqz (call $same (local.get $s) (local.get $count)))
      (then (local.set $s (call $string (global.get $scratch) (i32.const 0) (local.get $count)))))
    (table.set $previous (local.get $i) (table.get $previous (local.get $key)))
    (table.set $previous (local.get $key) (local.get $s))
    (local.get $s)))
