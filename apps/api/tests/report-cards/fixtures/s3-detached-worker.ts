/* Stands in for a worker whose browser runs in its own process group: it starts a detached child (which starts its own) and waits. */
import { spawn } from "node:child_process";
const child = spawn(process.execPath, ["-e", "require('child_process').spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});setInterval(()=>{},1000)"], { detached: true, stdio: "ignore" });
child.unref();
setInterval(() => undefined, 1000);
setTimeout(() => process.send?.({ type: "ready" }), 500);
process.on("message", (m: { type?: string }) => { if (m.type === "stop") process.exit(0); }); // exits WITHOUT cleaning up, on purpose
