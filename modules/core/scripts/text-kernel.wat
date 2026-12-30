;; Copyright © 2026 Bottlify Project. Mozilla Public License, version 2.0.
;; Read only. The caller validates ranges and resolves physical frames.
;; No data segments, heap, stack in linear memory, or per-call imports for ASCII.
(module
  (import "run" "memory" (memory MEMORY shared))
  (import "run" "upper" (func $upper (param i32) (result i32)))

  (func $unit (param $at ADDRESS) (param $width i32) (result i32)
    (if (result i32) (i32.eq (local.get $width) (i32.const 2))
      (then (i32.load16_u align=1 (local.get $at)))
      (else (i32.load8_u (local.get $at)))))

  (func $fold (param $u i32) (param $width i32) (param $ignore i32) (result i32)
    (if (i32.eqz (local.get $ignore)) (then (return (local.get $u))))
    (if (i32.lt_u (i32.sub (local.get $u) (i32.const 97)) (i32.const 26))
      (then (return (i32.sub (local.get $u) (i32.const 32)))))
    ;; RtlUpperChar changes ASCII only. UTF-16 uses the existing Windows case table.
    (if (i32.and (i32.eq (local.get $width) (i32.const 2))
                 (i32.ge_u (local.get $u) (i32.const 128)))
      (then (return (call $upper (local.get $u)))))
    (local.get $u))

  ;; Number of bytes before the terminator, or the full span. Whole units only.
  (func (export "scan") (param $a NUMBER) (param $bytes i32) (param $width i32) (result i32)
    (local $p ADDRESS) (local $n i32)
    local.get $a CONVERT local.set $p
    (loop $more
      (if (i32.ge_u (local.get $n) (local.get $bytes)) (then (return (local.get $bytes))))
      (if (i32.eqz (call $unit (local.get $p) (local.get $width))) (then (return (local.get $n))))
      local.get $p local.get $width EXTEND ADDRESS.add local.set $p
      (local.set $n (i32.add (local.get $n) (local.get $width)))
      (br $more))
    unreachable)

  ;; Return the exact difference, not just its sign. Embedded NUL is data.
  (func (export "compare") (param $a NUMBER) (param $b NUMBER) (param $bytes i32)
    (param $width i32) (param $ignore i32) (result i32)
    (local $p ADDRESS) (local $q ADDRESS) (local $delta i32)
    local.get $a CONVERT local.set $p
    local.get $b CONVERT local.set $q
    (loop $more
      (if (i32.eqz (local.get $bytes)) (then (return (i32.const 0))))
      (local.set $delta (i32.sub
        (call $fold (call $unit (local.get $p) (local.get $width)) (local.get $width) (local.get $ignore))
        (call $fold (call $unit (local.get $q) (local.get $width)) (local.get $width) (local.get $ignore))))
      (if (local.get $delta) (then (return (local.get $delta))))
      local.get $p local.get $width EXTEND ADDRESS.add local.set $p
      local.get $q local.get $width EXTEND ADDRESS.add local.set $q
      (local.set $bytes (i32.sub (local.get $bytes) (local.get $width)))
      (br $more))
    unreachable)

  (func (export "hash") (param $a NUMBER) (param $bytes i32)
    (param $h i32) (param $ignore i32) (result i32)
    (local $p ADDRESS)
    local.get $a CONVERT local.set $p
    (loop $more
      (if (i32.eqz (local.get $bytes)) (then (return (local.get $h))))
      (local.set $h (i32.add (i32.mul (local.get $h) (i32.const 65599))
        (call $fold (i32.load16_u align=1 (local.get $p)) (i32.const 2) (local.get $ignore))))
      (local.set $p (ADDRESS.add (local.get $p) (ADDRESS.const 2)))
      (local.set $bytes (i32.sub (local.get $bytes) (i32.const 2)))
      (br $more))
    unreachable))
