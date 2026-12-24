import { sha256File } from "./hash";
import { fileIdentity, identityChange, FileChangedDuringUploadError, type FileIdentity } from "./multipart";
import { sourceFile } from "./pinned-source";

/**
 * Guards for sending a whole local file in one request (`dosya upload`'s
 * single PUT and its batch door, and the small files of both upload and sync):
 * the bytes sent must be one state of the file, and the run must not report
 * success when they might not be.
 */

/**
 * The file's identity and the SHA-256 of its bytes, read between two identity
 * checks so the digest belongs to one state of the file. Throws
 * {@link FileChangedDuringUploadError} when the size is not the one the upload
 * was opened for, or when the file changed while it was being hashed.
 */
export async function hashBetweenIdentityChecks(filePath: string, size: number): Promise<{ before: FileIdentity; sha256: string }> {
    const before = fileIdentity(filePath);
    if (before.size !== size) throw new FileChangedDuringUploadError(filePath, `it is ${before.size} bytes, the upload was opened for ${size}`);
    const sha256 = await sha256File(filePath);
    const change = identityChange(before, fileIdentity(filePath));
    if (change) throw new FileChangedDuringUploadError(filePath, change);
    return { before, sha256 };
}

/**
 * A small file read whole, with the SHA-256 of exactly these bytes and the
 * file's identity before and after the read. Whether a difference between the
 * two means "changed" is the caller's to say: sync lets the bytes decide when
 * only the change time moved. Throws {@link FileChangedDuringUploadError} when
 * the file, or what could be read of it, is not the size the upload was opened
 * for.
 */
export async function readWhole(filePath: string, size: number): Promise<{ before: FileIdentity; after: FileIdentity; bytes: Uint8Array; sha256: string }> {
    const before = fileIdentity(filePath);
    if (before.size !== size) throw new FileChangedDuringUploadError(filePath, `it is ${before.size} bytes, the upload was opened for ${size}`);
    const bytes = new Uint8Array(await sourceFile(filePath).arrayBuffer());
    if (bytes.byteLength !== size) throw new FileChangedDuringUploadError(filePath, `${bytes.byteLength} bytes were read from a ${size}-byte file`);
    const sha256 = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    return { before, after: fileIdentity(filePath), bytes, sha256 };
}

/**
 * What changed about the file since `before`, or null. A file that can no
 * longer be read counts as changed: whatever was sent cannot be shown to be
 * the file as it is.
 */
export function changeSince(filePath: string, before: FileIdentity): string | null {
    try {
        return identityChange(before, fileIdentity(filePath));
    } catch (err) {
        return `it can no longer be read (${(err as Error).message})`;
    }
}

/**
 * The server accepted the request, but the local file changed while (or right
 * after) its bytes were sent, so the version stored may not be the file. The
 * upload is still a failure: reporting it as done is how a backup ends up
 * holding a mixture of two versions without anybody knowing.
 */
export class FileChangedAfterSendError extends FileChangedDuringUploadError {
    constructor(filePath: string, what: string) {
        super(filePath, what);
        this.name = "FileChangedAfterSendError";
        this.message = `${filePath} changed while it was being uploaded (${what}). The version stored on dosya may not match the file; upload it again once it is no longer being written.`;
    }
}

/** The server's answer when the bytes it received do not match the declared SHA-256. */
export const HASH_MISMATCH = "hash_mismatch";

/** The error for a file the server refused with {@link HASH_MISMATCH}. */
export function hashMismatchError(filePath: string): FileChangedDuringUploadError {
    return new FileChangedDuringUploadError(filePath, "the bytes dosya received do not match the checksum sent with them");
}
