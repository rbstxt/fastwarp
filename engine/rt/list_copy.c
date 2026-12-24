// Bulk list storage move: clang lowers __builtin_memmove to llvm.memmove, which wasm-ld
// turns into the bulk-memory instruction memory.copy (V8 runs its native memmove).
#include <stdint.h>
#include <stddef.h>

uint64_t bwrt_memmove(uint64_t dst, uint64_t src, uint64_t bytes) {
    __builtin_memmove((void *)(uintptr_t)dst, (const void *)(uintptr_t)src, (size_t)bytes);
    return dst;
}
