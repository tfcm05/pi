/**
 * How often a streaming assistant message is rebuilt.
 * The terminal paints about 30 times a second. Rebuilding Markdown on every
 * token is O(n²) in the message length and runs on the event-handler path.
 */
export const STREAMING_CONTENT_INTERVAL_MS = 50;

/**
 * Collapses a burst of streaming snapshots into one apply per interval.
 * The caller keeps the latest snapshot. `flush` paints it immediately.
 * `cancel` drops a pending paint without running it.
 */
export class StreamingContentCoalescer {
	private timer: ReturnType<typeof setTimeout> | undefined;
	private readonly apply: () => void;
	private readonly intervalMs: number;

	constructor(apply: () => void, intervalMs = STREAMING_CONTENT_INTERVAL_MS) {
		this.apply = apply;
		this.intervalMs = intervalMs;
	}

	schedule(): void {
		if (this.timer !== undefined) return;
		const timer = setTimeout(() => {
			if (this.timer !== timer) return;
			this.timer = undefined;
			this.apply();
		}, this.intervalMs);
		this.timer = timer;
		unrefTimer(timer);
	}

	flush(): void {
		this.cancel();
		this.apply();
	}

	cancel(): void {
		if (this.timer === undefined) return;
		clearTimeout(this.timer);
		this.timer = undefined;
	}
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
	if (typeof timer === "object" && timer !== null && "unref" in timer && typeof timer.unref === "function") {
		timer.unref();
	}
}

/**
 * Holds the latest streaming snapshot and rebuilds it on one frame.
 * `defer` keeps the newest state and asks for a render at most once per interval.
 * `flush` and `applyIfDirty` rebuild immediately. `drop` forgets a pending frame.
 */
export class DeferredDisplay {
	private dirty = false;
	private painting = false;
	private readonly paint: StreamingContentCoalescer;
	private readonly apply: () => void;

	constructor(requestRender: () => void, apply: () => void) {
		this.apply = apply;
		this.paint = new StreamingContentCoalescer(requestRender);
	}

	defer(): void {
		this.dirty = true;
		this.paint.schedule();
	}

	flush(): void {
		this.dirty = false;
		this.paint.cancel();
		this.paintNow();
	}

	applyIfDirty(): void {
		if (!this.dirty) return;
		this.flush();
	}

	settle(): void {
		if (!this.dirty) {
			this.paint.cancel();
			return;
		}
		this.flush();
	}

	drop(): void {
		this.dirty = false;
		this.paint.cancel();
	}

	private paintNow(): void {
		if (this.painting) return;
		this.painting = true;
		try {
			this.apply();
		} finally {
			this.painting = false;
		}
	}
}
