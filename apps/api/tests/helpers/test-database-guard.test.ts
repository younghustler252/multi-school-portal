/*
| The test-database safety guard: an unsafe URL is refused BEFORE any connection or DDL is attempted.
| The rule itself is the exact allowlist in scripts/lib/disposable-database.ts (loopback host, approved port and database name).
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { assertSafeDatabase, connectSafeTestDatabase } from "./test-database";

describe("test database safety guard", () => {
	const refused = /Refusing to use this database/;

	it("refuses anything outside the allowlist, including names that merely contain test", () => {
		for (const url of ["postgres://u:p@127.0.0.1:5432/schoolos", "postgres://test:test@localhost:5432/production", "postgres://u@localhost:5432/production_test", "postgres://u:p@db.example.com:5432/schoolos_test", "postgres://u@localhost:5432/"])
			assert.throws(() => assertSafeDatabase(url), refused, url);
	});
	it("accepts the approved disposable targets", () => {
		for (const url of ["postgres://u:p@localhost:5432/schoolos_test", "postgresql://u:p@127.0.0.1:5432/core_test"]) assert.doesNotThrow(() => assertSafeDatabase(url), url);
	});
	it("connectSafeTestDatabase rejects an unsafe URL with the refusal, before any connection is attempted", async () => {
		await assert.rejects(() => connectSafeTestDatabase("postgres://u:p@127.0.0.1:1/schoolos"), refused);
	});
});
