/*
| The test-database safety guard: an unsafe URL is refused BEFORE any connection or DDL is attempted.
| The unsafe URLs point at a closed port, so a connection attempt would fail with a different error than the refusal.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertSafeDatabase, connectSafeTestDatabase } from "./test-database";

describe("test database safety guard", () => {
	const refused = /Refusing to run: the database name/;

	it("refuses a database whose name does not contain test, in any URL shape", () => {
		for (const url of ["postgres://u:p@127.0.0.1:1/schoolos", "postgres://test:test@localhost/production", "postgres://u@h/app?options=-ctest", "postgres://u@h/"])
			assert.throws(() => assertSafeDatabase(url), refused, url);
	});
	it("accepts a database whose name contains test", () => {
		for (const url of ["postgres://u:p@h/schoolos_test", "postgres://u:p@h/TEST_db", "postgres://u:p@h:5432/my%5Ftest"]) assert.doesNotThrow(() => assertSafeDatabase(url), url);
	});
	it("connectSafeTestDatabase rejects an unsafe URL with the refusal, before any connection is attempted", async () => {
		await assert.rejects(() => connectSafeTestDatabase("postgres://u:p@127.0.0.1:1/schoolos"), refused);
	});
	it("connectSafeTestDatabase reaches the network only for a safe name (the closed port then fails with a connection error, not a refusal)", async () => {
		await assert.rejects(() => connectSafeTestDatabase("postgres://u:p@127.0.0.1:1/schoolos_test"), (e: Error) => !refused.test(e.message));
	});
});
