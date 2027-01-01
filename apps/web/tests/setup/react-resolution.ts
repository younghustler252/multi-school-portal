import Module from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const webModules = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../node_modules");
const reactRequest = /^react(-dom)?(\/|$)/;

type Resolve = (request: string, ...rest: unknown[]) => string;
const internals = Module as unknown as { _resolveFilename: Resolve };
const original = internals._resolveFilename;

internals._resolveFilename = function (this: unknown, request: string, ...rest: unknown[]) {
	return original.call(this, reactRequest.test(request) ? path.join(webModules, request) : request, ...rest);
};
