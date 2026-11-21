import { createHash, randomBytes } from "node:crypto";
import * as nodeFs from "node:fs/promises";
import path from "node:path";
import { ImagePathSchema } from "@iam/shared";
import { ImageStorageError } from "./errors.js";
import { detectImageType, type DetectedImage } from "./magicBytes.js";

export interface StoredImage {
  sha256: string;
  mimeType: DetectedImage["mime"];
  byteSize: number;
  /** Relative to the storage root: `<sha256>.<ext>`. Satisfies `ImagePathSchema`. */
  storagePath: string;
}

/** The file-system operations the store uses. Injectable so platform-specific failures can be simulated in tests. */
export interface StoreFs {
  mkdir: typeof nodeFs.mkdir;
  open: typeof nodeFs.open;
  link: typeof nodeFs.link;
  rename: typeof nodeFs.rename;
  stat: typeof nodeFs.stat;
  lstat: typeof nodeFs.lstat;
  unlink: typeof nodeFs.unlink;
  readFile: typeof nodeFs.readFile;
  realpath: typeof nodeFs.realpath;
}

const realFs: StoreFs = {
  mkdir: nodeFs.mkdir,
  open: nodeFs.open,
  link: nodeFs.link,
  rename: nodeFs.rename,
  stat: nodeFs.stat,
  lstat: nodeFs.lstat,
  unlink: nodeFs.unlink,
  readFile: nodeFs.readFile,
  realpath: nodeFs.realpath,
};

/**
 * Errors that can mean "the destination is momentarily held by another writer or scanner" (Windows reports
 * EPERM/EACCES/EBUSY instead of replacing a file that is open). They are NEVER taken as proof of success: the
 * destination must be verified byte for byte first.
 */
const CONTENDED = new Set(["EPERM", "EACCES", "EBUSY"]);
/** Errors from `link` that mean "this filesystem or platform cannot hard-link here"; fall back to rename. */
const LINK_UNAVAILABLE = new Set(["ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL"]);
const RENAME_ATTEMPTS = 6;
const backoffMs = (attempt: number): number => 10 * 2 ** (attempt - 1); // 10, 20, 40, 80, 160

const errnoOf = (err: unknown): string | undefined =>
  typeof err === "object" && err !== null ? ((err as NodeJS.ErrnoException).code ?? undefined) : undefined;
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Content-addressed image storage. File names are derived ONLY from the SHA-256 of the bytes and the type detected
 * from those bytes, never from client input, so there is nothing for a client to traverse with. Keep the root out of Git.
 *
 * Concurrency: bytes are written to a private temp file, then published WITHOUT overwriting a valid file. Publishing
 * uses a hard link, which atomically fails if the destination exists, so concurrent saves of identical content can
 * never replace each other's file (and never race on Windows, where renaming over a file that is open fails). A save
 * is reported successful when the destination is verified to be a regular file with exactly the expected bytes.
 */
export class ImageStore {
  readonly root: string;
  private readonly tmpDir: string;
  private readonly fs: StoreFs;

  constructor(
    root: string,
    readonly maxBytes: number,
    fsOps: Partial<StoreFs> = {},
  ) {
    this.root = path.resolve(root);
    this.tmpDir = path.join(this.root, ".tmp");
    this.fs = { ...realFs, ...fsOps };
  }

  async save(bytes: Buffer): Promise<StoredImage> {
    if (bytes.length === 0) throw new ImageStorageError("unsupported_type", "the uploaded file is empty");
    if (bytes.length > this.maxBytes)
      throw new ImageStorageError("too_large", `image exceeds the ${this.maxBytes}-byte limit`);
    const type = detectImageType(bytes);
    if (!type) throw new ImageStorageError("unsupported_type", "only PNG, JPEG and WebP images are accepted");

    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const storagePath = `${sha256}.${type.ext}`;
    const finalPath = path.join(this.root, storagePath);
    const result: StoredImage = { sha256, mimeType: type.mime, byteSize: bytes.length, storagePath };
    await this.fs.mkdir(this.tmpDir, { recursive: true, mode: 0o700 });

    // Identical, intact content is already stored: nothing to write, and it is never touched.
    if (await this.holdsExactly(finalPath, bytes)) return result;

    const tmpPath = path.join(this.tmpDir, `${randomBytes(16).toString("hex")}.part`);
    try {
      const fh = await this.fs.open(tmpPath, "wx", 0o600); // 'wx': never follow or overwrite an existing path
      try {
        await fh.writeFile(bytes);
        await fh.sync();
      } finally {
        await fh.close();
      }
      await this.publish(tmpPath, finalPath, bytes);
    } finally {
      await this.fs.unlink(tmpPath).catch(() => undefined); // a leftover name after a successful link, or a failed write
    }
    return result;
  }

  /**
   * Makes `finalPath` hold `bytes`. Never replaces a valid file; replaces only a missing, partial, corrupt or
   * non-regular destination. Throws the underlying error when the destination cannot be made valid.
   */
  private async publish(tmpPath: string, finalPath: string, bytes: Buffer): Promise<void> {
    // 1. Hard link: atomic, and refuses to overwrite. The temp file is complete (fsynced) before it is linked, so
    //    the destination appears whole or not at all.
    try {
      await this.fs.link(tmpPath, finalPath);
      return;
    } catch (err) {
      const code = errnoOf(err);
      const recoverable = code === "EEXIST" || CONTENDED.has(code ?? "") || LINK_UNAVAILABLE.has(code ?? "");
      if (!recoverable) throw err; // e.g. ENOSPC, EIO: a real failure
      // Another request may already have stored identical content. Verify; never assume.
      if (await this.holdsExactly(finalPath, bytes)) return;
      // Otherwise the destination is missing, or exists but is not the right content: fall through and replace it.
    }

    // 2. Fallback (hard links unavailable, or the destination is invalid): atomic rename. On Windows this can fail
    //    transiently while another handle is open, so retry briefly, re-verifying the destination every time.
    for (let attempt = 1; ; attempt += 1) {
      try {
        await this.fs.rename(tmpPath, finalPath);
        return;
      } catch (err) {
        if (!CONTENDED.has(errnoOf(err) ?? "")) throw err; // EISDIR, ENOSPC, ...: not a race, do not mask it
        if (await this.holdsExactly(finalPath, bytes)) return; // a concurrent identical save won: genuinely done
        if (attempt >= RENAME_ATTEMPTS) throw err; // destination is NOT verified: report the failure
        await sleep(backoffMs(attempt));
      }
    }
  }

  /**
   * True only if `p` is a REGULAR file (a symlink or directory never counts) of exactly the expected size whose
   * bytes equal the expected bytes. Because the file name is the SHA-256 of those bytes, equal bytes means the
   * expected SHA-256 and a valid image. Any error while checking means "not verified".
   */
  private async holdsExactly(p: string, bytes: Buffer): Promise<boolean> {
    try {
      const st = await this.fs.lstat(p);
      if (!st.isFile() || st.size !== bytes.length) return false;
      const onDisk = await this.fs.readFile(p);
      return onDisk.length === bytes.length && onDisk.equals(bytes);
    } catch {
      return false;
    }
  }

  /** Resolves a stored relative path to an absolute one, refusing anything that could leave the root. */
  resolve(storagePath: string): string {
    if (!ImagePathSchema.safeParse(storagePath).success || storagePath.startsWith(".") || storagePath.includes("/")) {
      throw new ImageStorageError("invalid_path", "invalid image storage path");
    }
    const abs = path.resolve(this.root, storagePath);
    if (path.dirname(abs) !== this.root) throw new ImageStorageError("invalid_path", "invalid image storage path");
    return abs;
  }

  /** Reads a stored image, re-checking size, symlinks and the real file type from its bytes. */
  async read(storagePath: string): Promise<{ bytes: Buffer; type: DetectedImage }> {
    const abs = this.resolve(storagePath);
    const st = await this.fs.lstat(abs).catch((e: NodeJS.ErrnoException) => {
      if (e.code === "ENOENT") throw new ImageStorageError("not_found", "image file not found");
      throw e;
    });
    if (st.isSymbolicLink() || !st.isFile())
      throw new ImageStorageError("invalid_path", "image path is not a regular file");
    const real = await this.fs.realpath(abs);
    if (path.dirname(real) !== (await this.fs.realpath(this.root)))
      throw new ImageStorageError("invalid_path", "image path escapes the storage root");
    if (st.size > this.maxBytes)
      throw new ImageStorageError("too_large", `image exceeds the ${this.maxBytes}-byte limit`);
    const fh = await this.fs.open(abs, "r");
    let bytes: Buffer;
    try {
      bytes = await fh.readFile();
    } finally {
      await fh.close();
    }
    const type = detectImageType(bytes);
    if (!type) throw new ImageStorageError("unsupported_type", "stored file is not a supported image");
    return { bytes, type };
  }
}
