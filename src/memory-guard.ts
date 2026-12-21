import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

export const guardReady = "groveindex-memory-guard-ready\n";

// RLIMIT_AS denies cumulative allocations with ENOMEM. Interpose at the glibc
// boundary before that error can become a catchable parser exception.
const source = String.raw`
#define _GNU_SOURCE
#include <errno.h>
#include <signal.h>
#include <stdarg.h>
#include <stdint.h>
#include <sys/mman.h>
#include <sys/syscall.h>
#include <unistd.h>

extern void *__libc_malloc(size_t);
extern void *__libc_calloc(size_t, size_t);
extern void *__libc_realloc(void *, size_t);
extern void *__libc_memalign(size_t, size_t);

__attribute__((constructor)) static void ready(void) {
    static const char marker[] = ${JSON.stringify(guardReady)};
    if (write(2, marker, sizeof(marker)-1) != sizeof(marker)-1) _exit(127);
}

static void exhausted(void) {
    kill(getpid(), SIGKILL);
    _exit(137);
}

static void *checked(void *p) {
    if (!p && errno == ENOMEM) exhausted();
    return p;
}

void *malloc(size_t n) { return checked(__libc_malloc(n)); }
void *calloc(size_t n, size_t size) { return checked(__libc_calloc(n, size)); }
void *realloc(void *p, size_t n) {
    void *out = __libc_realloc(p, n);
    return n ? checked(out) : out;
}
void *memalign(size_t alignment, size_t n) {
    return checked(__libc_memalign(alignment, n));
}
void *aligned_alloc(size_t alignment, size_t n) {
    if (!alignment || (alignment & (alignment-1))) { errno = EINVAL; return NULL; }
    return memalign(alignment, n);
}
int posix_memalign(void **out, size_t alignment, size_t n) {
    if (alignment < sizeof(void *) || (alignment & (alignment-1))) return EINVAL;
    void *p = memalign(alignment, n);
    if (!p) return ENOMEM;
    *out = p;
    return 0;
}

void *mmap(void *addr, size_t len, int prot, int flags, int fd, off_t off) {
    void *p = (void *)syscall(SYS_mmap, addr, len, prot, flags, fd, off);
    if (p == MAP_FAILED && errno == ENOMEM) exhausted();
    return p;
}
extern __typeof__(mmap) mmap64 __attribute__((alias("mmap")));

void *mremap(void *addr, size_t old_len, size_t len, int flags, ...) {
    void *target = NULL;
    if (flags & MREMAP_FIXED) {
        va_list ap;
        va_start(ap, flags);
        target = va_arg(ap, void *);
        va_end(ap);
    }
    void *p = (void *)syscall(SYS_mremap, addr, old_len, len, flags, target);
    if (p == MAP_FAILED && errno == ENOMEM) exhausted();
    return p;
}
`;

async function compile(dir: string) {
  await writeFile(join(dir, "guard.c"), source);
  await promisify(execFile)(
    "/usr/bin/cc",
    ["-shared", "-fPIC", "-Wl,-z,defs", "-o", "guard.so", "guard.c"],
    { cwd: dir, env: { PATH: "/usr/bin", TMPDIR: dir }, timeout: 15_000, killSignal: "SIGKILL" },
  );
  return readFile(join(dir, "guard.so"));
}

let compiled: Promise<Buffer> | undefined;

export async function memoryGuard(dir: string) {
  const path = join(dir, "memory.so");
  compiled ??= compile(dir);
  await writeFile(path, await compiled, { mode: 0o600 });
  return path;
}
