/*
| Stands in for the render worker: starts a detached grandchild (like Puppeteer starts Chromium in its own process group) that inherits this
| process's environment, announces it, then idles until it is killed. args: none
*/
const { spawn } = require("node:child_process");
const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { detached: true, stdio: "ignore", env: process.env });
child.unref();
process.stdout.write(`READY ${child.pid}\n`);
setInterval(() => {}, 1000);
