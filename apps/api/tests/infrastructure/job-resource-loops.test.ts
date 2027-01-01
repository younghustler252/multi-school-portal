/* A loop that is not a BullMQ worker (the report export runner) takes part in shutdown: it is stopped, its running item is drained, and it has returned before closing goes on. */
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { JobResourceRegistry } from "../../src/infrastructure/jobs/lifecycle/resource-registry";

const deferred = () => { let resolve!: () => void; const promise = new Promise<void>(r => { resolve = r; }); return { promise, resolve }; };

describe("registry loops", () => {
	it("stops the loop, waits for its item in the drain and for its return in closeAll", async () => {
		const registry = new JobResourceRegistry();
		const item = deferred(), returned = deferred();
		let stops = 0;
		registry.registerLoop("loop", { stop: () => { stops++; }, done: returned.promise });
		const running = registry.runTracked("loop", "item", () => item.promise);

		await registry.stopAcceptingWork();
		assert.ok(stops >= 1);
		assert.equal(await registry.waitForIdle(20), false, "the running item is still counted");
		item.resolve(); await running;
		assert.equal(await registry.waitForIdle(20), true);

		let closed = false;
		const closing = registry.closeAll({ force: false, perCloseTimeoutMs: 1_000 }).then(r => { closed = true; return r; });
		await new Promise(r => setTimeout(r, 20));
		assert.equal(closed, false, "closeAll waits for the loop to return");
		returned.resolve();
		assert.deepEqual((await closing).failed, []);
	});

	it("a forced close does not wait, a stuck loop is reported, and no loop can be added once shutdown has begun", async () => {
		const never = new Promise<void>(() => undefined);
		const forced = new JobResourceRegistry();
		forced.registerLoop("loop", { stop: () => undefined, done: never });
		assert.deepEqual((await forced.closeAll({ force: true, perCloseTimeoutMs: 1_000 })).failed, []);

		const stuck = new JobResourceRegistry();
		stuck.registerLoop("loop", { stop: () => undefined, done: never });
		assert.deepEqual((await stuck.closeAll({ force: false, perCloseTimeoutMs: 20 })).failed.map(f => f.name), ["loop"]);
		assert.throws(() => stuck.registerLoop("late", { stop: () => undefined, done: never }));
	});
});
