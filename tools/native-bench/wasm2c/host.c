// Backend B host: rt.wasm and a project's module, both translated by wasm2c and compiled together with clang,
// run the way `fastwarp-run flag-dump` does (crates/rw-native-engine/src/project.rs NativeProject::load and
// src/bin/fastwarp-run.rs flag_dump): seed 1, virtual clock at 0, green-flag scripts one after another.
// Prints one line of the same JSON. A measurement of what LLVM can do with the same wasm, not a shipping design.
// usage: fw-b OUTDIR   (OUTDIR from `fastwarp-run compile`: image.bin, base.txt)   [--math legacy|chrome]
#include <math.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "wasm-rt-impl.h"
#include "rt.h"
#include "project.h"
#include "meta.h"

struct w2c_h { int unused; };
extern unsigned long long fw_missing[];
extern const char *const fw_missing_names[];
extern const int fw_nmissing;

// ---- Math.* -----------------------------------------------------------------------------------------------
#ifdef FW_JSMATH
// The engine's own jsmath.rs through jsmath-shim: the same bits as backend A.
double fw_sin(double), fw_cos(double), fw_tan(double), fw_asin(double), fw_acos(double), fw_atan(double);
double fw_ln(double), fw_log10(double), fw_exp(double), fw_pow(double, double);
void fw_math_set_legacy(int);
#else
// The C library's libm: fast, but not always the last bit of V8's Math.
static double js_round(double x) { double r = ceil(x); return r - 0.5 > x ? r - 1.0 : r; }
static double fw_sin(double x) { return sin(x); }
static double fw_cos(double x) { return cos(x); }
static double fw_asin(double x) { return asin(x); }
static double fw_acos(double x) { return acos(x); }
static double fw_atan(double x) { return atan(x); }
static double fw_ln(double x) { return log(x); }
static double fw_log10(double x) { return log10(x); }
static double fw_exp(double x) { return exp(x); }
static double fw_pow(double x, double y) {
  // Where JavaScript differs from C: pow(1, NaN) and pow(+-1, +-Infinity) are NaN.
  if (isnan(y) || (isinf(y) && fabs(x) == 1.0)) return NAN;
  return pow(x, y);
}
// h.tan in engine/web/host/imports.js: degrees, exact infinities at the poles, 10 decimal places.
static double fw_tan(double angle) {
  double a = fmod(angle, 360.0);
  if (a == -270.0 || a == 90.0) return INFINITY;
  if (a == -90.0 || a == 270.0) return -INFINITY;
  return js_round(tan(M_PI * angle / 180.0) * 1e10) / 1e10;
}
#endif

f64 w2c_h_sin(struct w2c_h *h, f64 x) { (void)h; return fw_sin(x); }
f64 w2c_h_cos(struct w2c_h *h, f64 x) { (void)h; return fw_cos(x); }
f64 w2c_h_tan(struct w2c_h *h, f64 x) { (void)h; return fw_tan(x); }
f64 w2c_h_asin(struct w2c_h *h, f64 x) { (void)h; return fw_asin(x); }
f64 w2c_h_acos(struct w2c_h *h, f64 x) { (void)h; return fw_acos(x); }
f64 w2c_h_atan(struct w2c_h *h, f64 x) { (void)h; return fw_atan(x); }
f64 w2c_h_ln(struct w2c_h *h, f64 x) { (void)h; return fw_ln(x); }
f64 w2c_h_log10(struct w2c_h *h, f64 x) { (void)h; return fw_log10(x); }
f64 w2c_h_exp(struct w2c_h *h, f64 x) { (void)h; return fw_exp(x); }
f64 w2c_h_pow(struct w2c_h *h, f64 x, f64 y) { (void)h; return fw_pow(x, y); }

// ---- Math.random: V8's xorshift128+, seeded as project.rs XorShift128Plus::new ------------------------------
static uint64_t rs0, rs1;
static uint64_t mix(uint64_t h) {
  h ^= h >> 33; h *= 0xFF51AFD7ED558CCDull; h ^= h >> 33; h *= 0xC4CEB9FE1A85EC53ull; return h ^ (h >> 33);
}
static void seed_random(uint64_t seed) {
  uint64_t a = mix(seed), b = mix(~a);
  rs0 = a; rs1 = b > 1 ? b : 1;
}
static double next_random(void) {
  uint64_t s1 = rs0, s0 = rs1;
  rs0 = s0;
  s1 ^= s1 << 23; s1 ^= s1 >> 17; s1 ^= s0; s1 ^= s0 >> 26;
  rs1 = s1;
  uint64_t bits = (rs0 >> 12) | 0x3FF0000000000000ull;
  double d; memcpy(&d, &bits, 8);
  return d - 1.0;
}
f64 w2c_h_random(struct w2c_h *h) { (void)h; return next_random(); }
// Virtual clock that never moves (flag-dump: virtual_clock Some(0.0)).
f64 w2c_h_now(struct w2c_h *h) { (void)h; return 0.0; }

// ---- helpers ---------------------------------------------------------------------------------------------
static double ms_since(struct timespec t0) {
  struct timespec t; clock_gettime(CLOCK_MONOTONIC, &t);
  return (t.tv_sec - t0.tv_sec) * 1e3 + (t.tv_nsec - t0.tv_nsec) / 1e6;
}
static uint8_t *mem_data(w2c_rt *rt, uint64_t *size) {
  wasm_rt_memory_t *m = w2c_rt_memory(rt);
  *size = m->size;
  return m->data;
}
static uint32_t rd32(const uint8_t *d, uint64_t size, uint32_t p) {
  uint32_t v = 0; if ((uint64_t)p + 4 <= size) memcpy(&v, d + p, 4); return v;
}
static uint64_t rd64(const uint8_t *d, uint64_t size, uint32_t p) {
  uint64_t v = 0; if ((uint64_t)p + 8 <= size) memcpy(&v, d + p, 8); return v;
}
static void put_utf8(uint32_t c) {
  if (c < 0x80) putchar(c);
  else if (c < 0x800) { putchar(0xC0 | c >> 6); putchar(0x80 | (c & 63)); }
  else if (c < 0x10000) { putchar(0xE0 | c >> 12); putchar(0x80 | (c >> 6 & 63)); putchar(0x80 | (c & 63)); }
  else { putchar(0xF0 | c >> 18); putchar(0x80 | (c >> 12 & 63)); putchar(0x80 | (c >> 6 & 63)); putchar(0x80 | (c & 63)); }
}
// values.rs Mem::units + String::from_utf16_lossy + serde_json's escaping.
static void print_string(const uint8_t *d, uint64_t size, uint32_t p) {
  putchar('"');
  if (p) {
    uint32_t len = rd32(d, size, p);
    uint32_t start = rd32(d, size, p + 4) & 0x100 ? rd32(d, size, p + 16) : p + 16;
    if ((uint64_t)start + (uint64_t)len * 2 > size) len = 0;
    const uint8_t *u = d + start;
    for (uint32_t i = 0; i < len; i++) {
      uint32_t c = u[2 * i] | u[2 * i + 1] << 8;
      if (c >= 0xD800 && c < 0xDC00 && i + 1 < len) {
        uint32_t c2 = u[2 * i + 2] | u[2 * i + 3] << 8;
        if (c2 >= 0xDC00 && c2 < 0xE000) { c = 0x10000 + ((c - 0xD800) << 10) + (c2 - 0xDC00); i++; }
        else c = 0xFFFD;
      } else if (c >= 0xD800 && c < 0xE000) c = 0xFFFD;
      switch (c) {
        case '"': fputs("\\\"", stdout); break;
        case '\\': fputs("\\\\", stdout); break;
        case '\n': fputs("\\n", stdout); break;
        case '\r': fputs("\\r", stdout); break;
        case '\t': fputs("\\t", stdout); break;
        case '\b': fputs("\\b", stdout); break;
        case '\f': fputs("\\f", stdout); break;
        default: if (c < 0x20) printf("\\u%04x", c); else put_utf8(c);
      }
    }
  }
  putchar('"');
}
static void print_value(const uint8_t *d, uint64_t size, uint64_t bits) {
  uint64_t tag = bits & 0xFFFF000000000000ull;
  if (tag == 0xFFFA000000000000ull) print_string(d, size, (uint32_t)bits);
  else if (tag == 0xFFF9000000000000ull) fputs(bits & 1 ? "true" : "false", stdout);
  else printf("{\"n\":\"%016llx\"}", (unsigned long long)bits);
}
static uint8_t *read_file(const char *dir, const char *name, size_t *len) {
  char path[4096]; snprintf(path, sizeof path, "%s/%s", dir, name);
  FILE *f = fopen(path, "rb"); if (!f) { perror(path); exit(2); }
  fseek(f, 0, SEEK_END); long n = ftell(f); fseek(f, 0, SEEK_SET);
  uint8_t *b = malloc(n + 1); if (fread(b, 1, n, f) != (size_t)n) { perror(path); exit(2); }
  b[n] = 0; fclose(f); *len = n; return b;
}

static w2c_rt rt;
static w2c_project project;
static struct w2c_h host;

int main(int argc, char **argv) {
  if (argc < 2) { fprintf(stderr, "usage: %s OUTDIR [--math legacy|chrome]\n", argv[0]); return 2; }
#ifdef FW_JSMATH
  if (argc >= 4 && !strcmp(argv[2], "--math")) fw_math_set_legacy(!strcmp(argv[3], "legacy"));
#endif
  size_t image_len, base_len;
  uint8_t *image = read_file(argv[1], "image.bin", &image_len);
  uint32_t base = (uint32_t)strtoul((char *)read_file(argv[1], "base.txt", &base_len), 0, 10);

  struct timespec t0; clock_gettime(CLOCK_MONOTONIC, &t0);
  wasm_rt_init();
  seed_random(1);
  wasm_rt_trap_t trap = wasm_rt_impl_try();
  if (trap) { fprintf(stderr, "trap while loading: %s\n", wasm_rt_strerror(trap)); return 1; }
  wasm2c_rt_instantiate(&rt);
  w2c_rt_rt_init(&rt);
  uint64_t size; uint8_t *d = mem_data(&rt, &size);
  {
    // loader.js seeds the runtime's random state from Math.random.
    uint32_t a = (uint32_t)(next_random() * 4294967296.0) | 1, b = (uint32_t)(next_random() * 4294967296.0);
    memcpy(d + 1024 + 40, &a, 4); memcpy(d + 1024 + 44, &b, 4);
  }
  uint32_t got = w2c_rt_rt_alloc(&rt, (uint32_t)image_len);
  if (got != base) { fprintf(stderr, "rt_alloc gave %u for the image, base.txt says %u\n", got, base); return 1; }
  d = mem_data(&rt, &size);
  if ((uint64_t)base + image_len > size) { fprintf(stderr, "image does not fit\n"); return 1; }
  memcpy(d + base, image, image_len);
  wasm2c_project_instantiate(&project, &host, &rt);
  double instantiate_ms = ms_since(t0);

  struct { uint32_t func, target, frame; } threads[NSCRIPTS > 0 ? NSCRIPTS : 1];
  int n = 0;
  for (int i = 0; i < NSCRIPTS; i++) {
    threads[n].func = SCRIPTS[i].func;
    threads[n].target = SCRIPTS[i].target;
    threads[n].frame = SCRIPTS[i].frame > 0 ? w2c_rt_rt_alloc(&rt, SCRIPTS[i].frame) : 0;
    n++;
  }
  struct timespec t1; clock_gettime(CLOCK_MONOTONIC, &t1);
  static int k; // static: survives the longjmp of a trap
  k = 0;
  trap = wasm_rt_impl_try();
  if (trap) { fprintf(stderr, "trap: %s\n", wasm_rt_strerror(trap)); return 1; }
  while (k < 5000 && n > 0) {
    if (w2c_project_run(&project, threads[0].func, threads[0].target, threads[0].frame) == 0) {
      memmove(&threads[0], &threads[1], sizeof threads[0] * (n - 1));
      n--;
    }
    k++;
  }
  double run_ms = ms_since(t1);

  d = mem_data(&rt, &size);
  fputs("{\"values\":{", stdout);
  for (int i = 0; i < NVARS; i++) {
    if (i) putchar(',');
    fputs(VARS[i].json_name, stdout);
    putchar(':');
    if (!VARS[i].list) print_value(d, size, rd64(d, size, VARS[i].addr));
    else {
      uint32_t data = rd32(d, size, VARS[i].addr), len = rd32(d, size, VARS[i].addr + 4);
      putchar('[');
      for (uint32_t j = 0; j < len; j++) { if (j) putchar(','); print_value(d, size, rd64(d, size, data + j * 8)); }
      putchar(']');
    }
  }
  fputs("},\"missing\":{", stdout);
  int first = 1;
  for (int i = 0; i < fw_nmissing; i++)
    if (fw_missing[i]) { printf("%s\"%s\":%llu", first ? "" : ",", fw_missing_names[i], fw_missing[i]); first = 0; }
  printf("},\"compile_ms\":0.0,\"instantiate_ms\":%.4f,\"run_ms\":%.4f}\n", instantiate_ms, run_ms);
  return 0;
}
