/*
| Issue #170: offline compatibility smoke for the Mongo/Mongoose dependency path after the audit remediation
| (mongoose 9.13.x, mongodb 7.9.x, mongodb-connection-string-url 7.0.3 and the whatwg-url 15 / tr46 6 / webidl-conversions 8 stack it requires).
| No MongoDB server is available or used: this proves the modules load, connection strings parse, a client can be constructed, schemas validate,
| and a connection attempt to a closed port fails with the driver's normal server-selection error. It does NOT prove behaviour against a real server or OIDC authentication.
*/
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import mongoose from "mongoose";
import { MongoClient } from "mongodb";
import { ConnectionString } from "mongodb-connection-string-url";

describe("mongo dependency path (offline smoke)", () => {
	it("installs the remediated versions, and the URL stack is the major versions the driver now requires", async () => {
		const { readFileSync } = await import("node:fs");
		const { fileURLToPath } = await import("node:url");
		const root = fileURLToPath(new URL("../../../../", import.meta.url));
		const version = (pkg: string) => JSON.parse(readFileSync(`${root}node_modules/${pkg}/package.json`, "utf8")).version as string;
		assert.match(mongoose.version, /^9\.13\./);
		assert.match(version("mongoose"), /^9\.13\./);
		assert.match(version("mongodb"), /^7\.9\./);
		assert.equal(version("mongodb-connection-string-url"), "7.0.3");
		assert.match(version("whatwg-url"), /^15\./);
		assert.match(version("tr46"), /^6\./);
		assert.match(version("webidl-conversions"), /^8\./);
	});

	it("parses connection strings through the new whatwg-url stack", () => {
		const cases: [string, (c: ConnectionString) => void][] = [
			["mongodb://localhost:27017/schoolos", c => { assert.equal(c.hosts[0], "localhost:27017"); assert.equal(c.pathname, "/schoolos"); }],
			["mongodb://user:p%40ss%2Fword@db1:27017,db2:27018/app?replicaSet=rs0&authSource=admin", c => { assert.deepEqual(c.hosts, ["db1:27017", "db2:27018"]); assert.equal(c.username, "user"); assert.equal(c.password, "p%40ss%2Fword"); assert.equal(c.searchParams.get("replicaSet"), "rs0"); }],
			["mongodb://[::1]:27017/app", c => assert.equal(c.hosts[0], "[::1]:27017")],
			["mongodb+srv://cluster0.example.net/app?retryWrites=true&w=majority", c => { assert.equal(c.isSRV, true); assert.equal(c.searchParams.get("w"), "majority"); }],
			["mongodb://db.bücher.example/app", c => assert.match(c.hosts[0], /xn--|bücher/i)],
			["mongodb://localhost/app?authMechanism=MONGODB-OIDC&authMechanismProperties=ENVIRONMENT:azure,TOKEN_RESOURCE:api%3A%2F%2Fx", c => assert.equal(c.searchParams.get("authMechanism"), "MONGODB-OIDC")],
		];
		for (const [uri, check] of cases) check(new ConnectionString(uri));
		assert.throws(() => new ConnectionString("http://localhost/app"), /Invalid scheme/);
		assert.throws(() => new ConnectionString("mongodb://"), /./);
	});

	it("constructs a driver client from those strings without connecting", async () => {
		for (const uri of ["mongodb://localhost:27017/app", "mongodb://u:p%40@h1,h2/app?replicaSet=rs0", "mongodb://[::1]/app"]) {
			const client = new MongoClient(uri);
			assert.ok(client.options.hosts.length >= 1);
			await client.close();
		}
		const oidc = new MongoClient("mongodb://localhost/app?authMechanism=MONGODB-OIDC&authMechanismProperties=ENVIRONMENT:test");
		assert.equal(oidc.options.credentials?.mechanism, "MONGODB-OIDC");
		await oidc.close();
	});

	it("compiles models and validates documents without a connection", async () => {
		const schema = new mongoose.Schema({ name: { type: String, required: true }, age: { type: Number, min: 0 } });
		const M = mongoose.model("Probe", schema);
		await new M({ name: "a", age: 3 }).validate();
		await assert.rejects(new M({ age: -1 }).validate(), (e: any) => !!e.errors.name && !!e.errors.age);
		assert.equal(new M({ name: "x" }).toObject()._id.constructor.name, "ObjectId");
	});

	it("a connection attempt to a closed port fails with the driver's server-selection error, not a crash", async () => {
		const conn = mongoose.createConnection();
		await assert.rejects(conn.openUri("mongodb://127.0.0.1:1/probe", { serverSelectionTimeoutMS: 500 }), (e: Error) => /ServerSelection|ECONNREFUSED|connect/i.test(e.name + e.message));
		await conn.close().catch(() => undefined);
	});
});
