/**
 * Abort a transfer that has STOPPED, never one that is merely slow.
 *
 * Downloads used a fixed total deadline (2 minutes per segment attempt, 10
 * minutes for a whole single-connection file). On a slow link a large file
 * cannot finish inside that however steadily it arrives, so it failed with
 * "The operation timed out." while bytes were still coming in (bug report
 * 2026-12-05, M2). A stall timer is reset by every chunk received and fires
 * only after `ms` with no data at all.
 */

/** Default: a minute without a single byte. Override with DOSYA_STALL_TIMEOUT_MS. */
export const DEFAULT_STALL_TIMEOUT_MS = 60_000;

export function stallTimeoutMs(): number {
    const raw = Number(process.env.DOSYA_STALL_TIMEOUT_MS);
    return Number.isFinite(raw) && raw > 0 ? Math.floor(raw) : DEFAULT_STALL_TIMEOUT_MS;
}

export class StallError extends Error {
    constructor(ms: number) {
        super(`The transfer stalled: no data received for ${Math.round(ms / 1000)}s.`);
        this.name = "StallError";
    }
}

export class StallTimer {
    private readonly controller = new AbortController();
    private timer: ReturnType<typeof setTimeout> | null = null;
    private readonly onParentAbort?: () => void;

    constructor(private readonly ms: number = stallTimeoutMs(), private readonly parent?: AbortSignal) {
        if (parent) {
            if (parent.aborted) this.controller.abort(parent.reason);
            else {
                this.onParentAbort = () => this.controller.abort(parent.reason);
                parent.addEventListener("abort", this.onParentAbort, { once: true });
            }
        }
        this.touch();
    }

    /** Aborts on a stall, or when the parent signal aborts. Pass it to fetch(). */
    get signal(): AbortSignal {
        return this.controller.signal;
    }

    /** Data arrived: restart the countdown. */
    touch(): void {
        if (this.controller.signal.aborted) return;
        if (this.timer) clearTimeout(this.timer);
        this.timer = setTimeout(() => this.controller.abort(new StallError(this.ms)), this.ms);
    }

    /** The transfer finished or failed: stop the countdown and detach. */
    clear(): void {
        if (this.timer) clearTimeout(this.timer);
        this.timer = null;
        if (this.parent && this.onParentAbort) this.parent.removeEventListener("abort", this.onParentAbort);
    }
}
