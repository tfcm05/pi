/**
 * `/tps` tracker math: the footer readout comes from request/first-token/message-end boundaries,
 * so the sliding window and the finished-request record are the only things worth pinning here.
 */

import assert from "node:assert/strict";
import { test } from "node:test";
import { createTpsTracker, formatDuration, formatPanel, formatTokens } from "../src/extensions/tps/index.ts";

function clock() {
	let at = 0;
	return {
		now: () => at,
		advance(ms: number) {
			at += ms;
		},
	};
}

test("TTFT is measured from the request to the first delta", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	tracker.beginRequest();
	assert.equal(tracker.statusText(), "TTFT:... TPS:...");

	c.advance(250);
	assert.equal(tracker.markFirstToken(), true);
	assert.equal(tracker.markFirstToken(), false);
	assert.match(tracker.statusText(), /^TTFT:250ms /);
});

test("a delta opens the stream even without a message_start", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	tracker.beginRequest();
	c.advance(120);
	assert.equal(tracker.noteDelta(4), true);
	assert.match(tracker.statusText(), /^TTFT:120ms /);
});

test("finished request records TTFT, rate and cost, and the footer stops streaming", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	tracker.beginRequest();
	c.advance(200);
	tracker.markFirstToken();
	c.advance(1800);
	tracker.endRequest({ output: 100, cost: { total: 0.0123 } });

	const last = tracker.last();
	assert.ok(last);
	assert.equal(last.ttftMs, 200);
	assert.equal(last.elapsedMs, 2000);
	assert.equal(last.tps, 50);
	assert.equal(last.cost, 0.0123);
	assert.equal(tracker.statusText(), "TTFT:200ms TPS:50.0");
	assert.equal(tracker.turns().length, 1);
});

test("the live rate needs two samples and half a second, and the footer updates once a second", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	tracker.beginRequest();
	tracker.markFirstToken();

	c.advance(400);
	assert.equal(tracker.noteDelta(400), false, "1s has not passed since the request began");
	tracker.noteDelta(0);
	c.advance(300);
	tracker.noteDelta(400);
	assert.match(tracker.statusText(), /TPS:333\.3/, "400 chars in the 300ms window at 4 chars per token");

	c.advance(400);
	assert.equal(tracker.noteDelta(400), true, "the 1s cadence published a new value");
});

test("message_end without a request keeps the previous readout", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	assert.equal(tracker.endRequest({ output: 10 }), false);
	assert.equal(tracker.statusText(), "");
});

test("reset clears the readout and the panel history", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	tracker.beginRequest();
	c.advance(100);
	tracker.markFirstToken();
	c.advance(900);
	tracker.endRequest({ output: 40 });
	assert.equal(tracker.turns().length, 1);

	tracker.reset();
	assert.equal(tracker.statusText(), "");
	assert.equal(tracker.turns().length, 0);
	assert.equal(tracker.last(), undefined);
});

test("panel shows the last request and the averages", () => {
	const c = clock();
	const tracker = createTpsTracker(c.now);
	for (const ttft of [100, 300]) {
		tracker.beginRequest();
		c.advance(ttft);
		tracker.markFirstToken();
		c.advance(1000);
		tracker.endRequest({ output: 1200, cost: { total: 0.5 } });
	}
	const panel = formatPanel(tracker.turns(), tracker.last());
	assert.match(panel, /last {3}TTFT 300ms {3}TPS 923\.1 tok\/s/);
	assert.match(panel, /output 1\.2k tok {3}elapsed 1\.30s/);
	assert.match(panel, /average over 2/);
	assert.match(panel, /\/tps on\|off\|reset/);
});

test("formatting stays compact", () => {
	assert.equal(formatDuration(0.4), "400μs");
	assert.equal(formatDuration(37), "37ms");
	assert.equal(formatDuration(1500), "1.50s");
	assert.equal(formatDuration(75_000), "1m15.0s");
	assert.equal(formatTokens(999), "999");
	assert.equal(formatTokens(1234), "1.2k");
	assert.equal(formatTokens(2_345_678), "2.3M");
});
