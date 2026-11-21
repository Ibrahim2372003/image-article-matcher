import { createHash } from "node:crypto";
import * as realFs from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ImageStore, type StoreFs } from "../../src/storage/imageStore.js";
import { JPEG, PNG, WEBP } from "./fixtures.js";

/**
 * Windows refuses to rename over a file that another handle holds open and reports EPERM/EACCES/EBUSY instead. That
 * cannot happen natively on Linux, so these tests inject the same failures into the store's file-system layer and
 * assert the safety properties: identical concurrent saves succeed, a valid file is never overwritten, and an error
 * is never mistaken for success unless the destination is verified byte for byte.
 */
let dir = "";
let root = "";
beforeEach(async () => {
  dir = await realFs.mkdtemp(path.join(tmpdir(), "iam-race-"));
  root = path.join(dir, "images");
});
afterEach(async () => {
  await realFs.rm(dir, { recursive: true, force: true });
});

const errno = (code: string) => Object.assign(new Error(`${code}: simulated`), { code });
const finalOf = (bytes: Buffer, ext = "png") =>
  path.join(root, `${createHash("sha256").update(bytes).digest("hex")}.${ext}`);
const tmpLeftovers = async () => (await realFs.readdir(path.join(root, ".tmp")).catch(() => [])).length;
const visibleFiles = async () => (await realFs.readdir(root).catch(() => [])).filter((n) => !n.startsWith("."));
const exists = (p: string) =>
  realFs.lstat(p).then(
    () => true,
    () => false,
  );

type Rename = StoreFs["rename"];
type Link = StoreFs["link"];
const rename = (fn: (from: string, to: string) => Promise<void>) => fn as unknown as Rename;
const link = (fn: (from: string, to: string) => Promise<void>) => fn as unknown as Link;
const linkUnavailable = link(async () => {
  throw errno("EPERM");
});

describe("concurrent saves of identical bytes", () => {
  it("20 concurrent saves on the real file system leave exactly one intact file, no temp files, no extra names", async () => {
    const store = new ImageStore(root, 100_000);
    const out = await Promise.all(Array.from({ length: 20 }, () => store.save(PNG)));
    expect(new Set(out.map((o) => o.storagePath)).size).toBe(1);
    expect(await realFs.readFile(finalOf(PNG))).toEqual(PNG);
    expect(await visibleFiles()).toHaveLength(1);
    expect(await tmpLeftovers()).toBe(0);
    if (process.platform !== "win32") expect((await realFs.stat(finalOf(PNG))).nlink).toBe(1); // the temp name was removed
  });

  it("Windows-like: hard links unavailable and rename refuses to replace an existing file (EPERM). All 20 saves succeed, one file, nothing overwritten", async () => {
    const WRITERS = 20;
    let atLink = 0;
    let allArrived: () => void = () => {};
    const everyoneAtLink = new Promise<void>((r) => (allArrived = r));
    let renames = 0;
    let releaseLosers: () => void = () => {};
    const winnerDone = new Promise<void>((r) => (releaseLosers = r));
    const store = new ImageStore(root, 100_000, {
      // Barrier: no writer verifies/renames until ALL have a complete temp file, so all see the destination missing
      // and all go on to race on rename (without it, late writers would simply find the winner's valid file).
      link: link(async () => {
        if (++atLink === WRITERS) allArrived();
        await everyoneAtLink;
        throw errno("EPERM");
      }),
      rename: rename(async (from, to) => {
        if (renames++ === 0) {
          await realFs.rename(from, to); // the winner
          releaseLosers();
          return;
        }
        await winnerDone; // every other writer collides with the winner's destination
        throw errno("EPERM");
      }),
    });
    const out = await Promise.all(Array.from({ length: WRITERS }, () => store.save(PNG)));
    expect(renames).toBe(WRITERS); // the collision really happened: 1 winner + 19 EPERM
    expect(new Set(out.map((o) => o.storagePath)).size).toBe(1);
    expect(await realFs.readFile(finalOf(PNG))).toEqual(PNG);
    expect(await visibleFiles()).toHaveLength(1);
    expect(await tmpLeftovers()).toBe(0);
  });

  it("20 concurrent saves over a CORRUPT same-size file all succeed and leave the correct bytes", async () => {
    await realFs.mkdir(root, { recursive: true });
    await realFs.writeFile(finalOf(PNG), Buffer.alloc(PNG.length, 1));
    const store = new ImageStore(root, 100_000);
    await Promise.all(Array.from({ length: 20 }, () => store.save(PNG)));
    expect(await realFs.readFile(finalOf(PNG))).toEqual(PNG);
    expect(await tmpLeftovers()).toBe(0);
  });

  it("saves of DIFFERENT images do not interfere", async () => {
    const store = new ImageStore(root, 100_000);
    const bufs = [PNG, JPEG, WEBP, ...Array.from({ length: 7 }, (_, i) => Buffer.concat([PNG, Buffer.from([i])]))];
    const out = await Promise.all(bufs.map((b) => store.save(b)));
    expect(new Set(out.map((o) => o.storagePath)).size).toBe(bufs.length);
    expect(await visibleFiles()).toHaveLength(bufs.length);
    expect(await tmpLeftovers()).toBe(0);
  });
});

describe("an existing valid file is never rewritten", () => {
  it("a repeat save does no write, link or rename and does not touch the file", async () => {
    await new ImageStore(root, 100_000).save(PNG);
    const before = await realFs.stat(finalOf(PNG));
    const calls = { open: 0, link: 0, rename: 0 };
    const store = new ImageStore(root, 100_000, {
      open: ((...a: Parameters<StoreFs["open"]>) => (calls.open++, realFs.open(...a))) as StoreFs["open"],
      link: link(async (f, t) => (calls.link++, realFs.link(f, t))),
      rename: rename(async (f, t) => (calls.rename++, realFs.rename(f, t))),
    });
    await store.save(PNG);
    expect(calls).toEqual({ open: 0, link: 0, rename: 0 });
    const after = await realFs.stat(finalOf(PNG));
    expect([after.mtimeMs, after.ino]).toEqual([before.mtimeMs, before.ino]);
  });

  it("when the link loses a race to a valid identical file, that file is left exactly as it was", async () => {
    const store = new ImageStore(root, 100_000, {
      link: link(async (_from, to) => {
        await realFs.writeFile(to, PNG); // a concurrent request stores the same bytes first
        throw errno("EEXIST");
      }),
      rename: rename(async () => {
        throw new Error("rename must not run: the destination is already valid");
      }),
    });
    await expect(store.save(PNG)).resolves.toMatchObject({ byteSize: PNG.length });
    expect(await realFs.readFile(finalOf(PNG))).toEqual(PNG);
    expect(await tmpLeftovers()).toBe(0);
  });
});

describe("EPERM is never taken as proof of success", () => {
  it("destination MISSING: the failure is reported after bounded retries, nothing is stored, the temp file is removed", async () => {
    let attempts = 0;
    const store = new ImageStore(root, 100_000, {
      link: linkUnavailable,
      rename: rename(async () => {
        attempts += 1;
        throw errno("EPERM");
      }),
    });
    await expect(store.save(PNG)).rejects.toMatchObject({ code: "EPERM" });
    expect(attempts).toBe(6); // bounded, not endless
    expect(await exists(finalOf(PNG))).toBe(false);
    expect(await tmpLeftovers()).toBe(0);
  });

  it("destination holds a DIFFERENT file of the SAME SIZE: not success, and that file is not modified", async () => {
    await realFs.mkdir(root, { recursive: true });
    const corrupt = Buffer.alloc(PNG.length, 9);
    await realFs.writeFile(finalOf(PNG), corrupt);
    const store = new ImageStore(root, 100_000, {
      rename: rename(async () => {
        throw errno("EPERM");
      }),
    });
    await expect(store.save(PNG)).rejects.toMatchObject({ code: "EPERM" });
    expect(await realFs.readFile(finalOf(PNG))).toEqual(corrupt);
    expect(await tmpLeftovers()).toBe(0);
  });

  it("destination is a DIRECTORY: not success", async () => {
    await realFs.mkdir(finalOf(PNG), { recursive: true });
    const store = new ImageStore(root, 100_000, {
      rename: rename(async () => {
        throw errno("EPERM");
      }),
    });
    await expect(store.save(PNG)).rejects.toMatchObject({ code: "EPERM" });
    expect((await realFs.lstat(finalOf(PNG))).isDirectory()).toBe(true);
    expect(await tmpLeftovers()).toBe(0);
  });

  it("destination holds a SHORTER (partial) file: not success", async () => {
    await realFs.mkdir(root, { recursive: true });
    await realFs.writeFile(finalOf(PNG), PNG.subarray(0, 10));
    const store = new ImageStore(root, 100_000, {
      rename: rename(async () => {
        throw errno("EACCES");
      }),
    });
    await expect(store.save(PNG)).rejects.toMatchObject({ code: "EACCES" });
  });

  it.skipIf(process.platform === "win32")(
    "a symlink at the destination (even one pointing at identical bytes) is not a valid file",
    async () => {
      await realFs.mkdir(root, { recursive: true });
      const outside = path.join(dir, "outside.png");
      await realFs.writeFile(outside, PNG);
      await realFs.symlink(outside, finalOf(PNG));
      const store = new ImageStore(root, 100_000);
      await store.save(PNG);
      expect((await realFs.lstat(finalOf(PNG))).isFile()).toBe(true); // now a real file, not a link
      expect((await realFs.lstat(finalOf(PNG))).isSymbolicLink()).toBe(false);
      expect(await realFs.readFile(outside)).toEqual(PNG); // the link target was not written through
    },
  );
});

describe("recovery and fallbacks", () => {
  it("a transient EPERM (another handle or a scanner) is retried and then succeeds", async () => {
    let n = 0;
    const store = new ImageStore(root, 100_000, {
      link: linkUnavailable,
      rename: rename(async (f, t) => {
        if (++n <= 2) throw errno("EBUSY");
        await realFs.rename(f, t);
      }),
    });
    await store.save(PNG);
    expect(n).toBe(3);
    expect(await realFs.readFile(finalOf(PNG))).toEqual(PNG);
    expect(await tmpLeftovers()).toBe(0);
  });

  it.each(["ENOTSUP", "EXDEV", "EPERM"])(
    "when hard links are unavailable (%s) it falls back to rename and stores the file",
    async (code) => {
      const store = new ImageStore(root, 100_000, {
        link: link(async () => {
          throw errno(code);
        }),
      });
      await store.save(JPEG);
      expect(await realFs.readFile(finalOf(JPEG, "jpg"))).toEqual(JPEG);
      expect(await tmpLeftovers()).toBe(0);
    },
  );

  it("a real failure (ENOSPC) is NOT masked: it is rethrown immediately, without a rename attempt", async () => {
    let renames = 0;
    const store = new ImageStore(root, 100_000, {
      link: link(async () => {
        throw errno("ENOSPC");
      }),
      rename: rename(async () => {
        renames += 1;
      }),
    });
    await expect(store.save(PNG)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(renames).toBe(0);
    expect(await exists(finalOf(PNG))).toBe(false);
    expect(await tmpLeftovers()).toBe(0);
  });

  it("an existing corrupt file of the same size (the old size-only check would have accepted it) is repaired", async () => {
    await realFs.mkdir(root, { recursive: true });
    await realFs.writeFile(finalOf(PNG), Buffer.alloc(PNG.length, 1));
    await new ImageStore(root, 100_000).save(PNG);
    expect(await realFs.readFile(finalOf(PNG))).toEqual(PNG);
  });

  it("a failure while verifying the destination counts as NOT verified", async () => {
    await realFs.mkdir(root, { recursive: true });
    await realFs.writeFile(finalOf(PNG), PNG);
    const store = new ImageStore(root, 100_000, {
      readFile: (async () => {
        throw errno("EIO");
      }) as unknown as StoreFs["readFile"],
      link: linkUnavailable,
      rename: rename(async () => {
        throw errno("EPERM");
      }),
    });
    await expect(store.save(PNG)).rejects.toMatchObject({ code: "EPERM" }); // cannot verify => cannot claim success
  });
});
