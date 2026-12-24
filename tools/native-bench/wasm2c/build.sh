#!/bin/sh
# Backend B: rt.wasm and a project's module, translated by WABT's wasm2c and optimized by clang/LLVM as one
# program (LTO), so the project's calls into rt_* can be inlined. A measurement, not a shipping design.
#
# usage: tools/native-bench/wasm2c/build.sh OUTDIR
#   Needs WABT's wasm2c (exception handling is on by default; rt.wasm's SIMD goes through WABT's third_party/simde),
#   clang + lld, node, and cargo for MATH=jsmath.
#   OUTDIR comes from `fastwarp-run --engine engine/dist compile project.json OUTDIR`
#   (project.wasm, image.bin, info.json, base.txt). Writes OUTDIR/fw-b$SUFFIX; run it as `OUTDIR/fw-b OUTDIR`.
#   It prints the same JSON line as `fastwarp-run flag-dump` (green-flag scripts run one after another).
#
# Environment (defaults in brackets):
#   WABT     WABT checkout with build/wasm2c          [/home/claude/work/wabt]
#   CC       C compiler                               [clang-18, else clang]
#   OPT      optimization flags                       [-O2]
#   MARCH    e.g. -march=native                       []
#   LTO      full | thin | none                       [full]
#   MATH     jsmath: the engine's jsmath.rs, bit-exact with backend A (built from jsmath-shim/ with cargo)
#            libm:   the C library                                 [jsmath]
#   SEGUE    1: wasm2c's segue (memory base in the GS segment, x86-64 Linux)   [0]
#   SUFFIX   appended to the executable's name        []
#   CACHE    wasm2c output and objects for rt.wasm and the wasm2c runtime  [/home/claude/work/w2c-cache]
# Memory accesses stay bounds checked (wasm2c's default: guard pages + signal handler); nothing here turns
# that off.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
out=${1:?usage: build.sh OUTDIR}
WABT=${WABT:-/home/claude/work/wabt}
W2C="$WABT/build/wasm2c"
RTDIR="$WABT/wasm2c"
SIMDE="$WABT/third_party/simde"
CC=${CC:-$(command -v clang-18 || command -v clang)}
OPT=${OPT:--O2}
MARCH=${MARCH:-}
LTO=${LTO:-full}
MATH=${MATH:-jsmath}
SEGUE=${SEGUE:-0}
SUFFIX=${SUFFIX:-}
CACHE=${CACHE:-/home/claude/work/w2c-cache}
RTWASM=${RTWASM:-$root/engine/dist/rt.wasm}

[ -x "$W2C" ] || { echo "no wasm2c at $W2C; build it with:
  git clone --recursive https://github.com/WebAssembly/wabt \"$WABT\" && cmake -S \"$WABT\" -B \"$WABT/build\" -DCMAKE_BUILD_TYPE=Release -DBUILD_TESTS=OFF -DBUILD_LIBWASM=OFF && make -C \"$WABT/build\" -j4 wasm2c" >&2; exit 2; }
for f in project.wasm image.bin base.txt info.json; do [ -f "$out/$f" ] || { echo "$out/$f missing" >&2; exit 2; }; done

case $LTO in full) LTOF=-flto ;; thin) LTOF=-flto=thin ;; none) LTOF= ;; *) echo "LTO=$LTO?" >&2; exit 2 ;; esac
DEFS=
[ "$SEGUE" = 1 ] && DEFS="-DWASM_RT_ALLOW_SEGUE=1 -mfsgsbase"
CFLAGS="$OPT $MARCH $LTOF $DEFS -fno-strict-aliasing -w"
now() { date +%s.%N; }

# rt.wasm and the wasm2c runtime are the same for every project: translate and compile them once per flags.
key=$( (sha256sum "$RTWASM" | cut -c1-16; echo "$CC $CFLAGS"; sha256sum "$W2C" | cut -c1-16) | sha256sum | cut -c1-16)
rtc="$CACHE/rt-$(sha256sum "$RTWASM" | cut -c1-16)"
obj="$CACHE/obj-$key"
mkdir -p "$rtc" "$obj"
[ -f "$rtc/rt.c" ] || "$W2C" "$RTWASM" -n rt -o "$rtc/rt.c"
t0=$(now)
for f in rt:"$rtc/rt.c" wasm-rt-impl:"$RTDIR/wasm-rt-impl.c" wasm-rt-mem-impl:"$RTDIR/wasm-rt-mem-impl.c" wasm-rt-exceptions-impl:"$RTDIR/wasm-rt-exceptions-impl.c"; do
  n=${f%%:*}; src=${f#*:}
  [ -f "$obj/$n.o" ] || $CC $CFLAGS -I"$RTDIR" -I"$SIMDE" -I"$rtc" -c "$src" -o "$obj/$n.o"
done
t1=$(now)

# The project: wasm2c, the host's tables, compile, link everything (with LTO, the link step optimizes all of
# it together, rt included).
"$W2C" "$out/project.wasm" -n project -o "$out/project.c" 2>"$out/wasm2c.log" || { cat "$out/wasm2c.log" >&2; exit 1; }
node "$here/gen-meta.mjs" "$out"
LIBS=-lm
if [ "$MATH" = jsmath ]; then
  CFLAGS_HOST=-DFW_JSMATH
  shim_target=${SHIM_TARGET:-$CACHE/jsmath-target}
  lib="$shim_target/release/libfw_jsmath_shim.a"
  (cd "$here/jsmath-shim" && CARGO_TARGET_DIR="$shim_target" cargo build --release --quiet)
  # -lm first: the Rust archive also carries (slower, software) floor/ceil/fmod etc. from compiler-builtins.
  LIBS="-lm $lib -lpthread -ldl"
else
  CFLAGS_HOST=
fi
t2=$(now)
$CC $CFLAGS -I"$RTDIR" -I"$SIMDE" -I"$rtc" -I"$out" -c "$out/project.c" -o "$out/project.o"
$CC $CFLAGS $CFLAGS_HOST -I"$RTDIR" -I"$SIMDE" -I"$rtc" -I"$out" -c "$here/host.c" -o "$out/host.o"
$CC $CFLAGS -I"$RTDIR" -I"$SIMDE" -I"$rtc" -I"$out" -c "$out/hstubs.c" -o "$out/hstubs.o"
t3=$(now)
$CC $OPT $MARCH $LTOF -fuse-ld=lld "$out/project.o" "$out/host.o" "$out/hstubs.o" "$obj/rt.o" "$obj/wasm-rt-impl.o" \
  "$obj/wasm-rt-mem-impl.o" "$obj/wasm-rt-exceptions-impl.o" $LIBS -o "$out/fw-b$SUFFIX"
t4=$(now)
printf '{"exe":"%s","rt_objects_s":%.3f,"project_compile_s":%.3f,"link_s":%.3f,"project_total_s":%.3f}\n' \
  "$out/fw-b$SUFFIX" "$(echo "$t1 - $t0" | bc)" "$(echo "$t3 - $t2" | bc)" "$(echo "$t4 - $t3" | bc)" "$(echo "$t4 - $t2" | bc)" >&2
