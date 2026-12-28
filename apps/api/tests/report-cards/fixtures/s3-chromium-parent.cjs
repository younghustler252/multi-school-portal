/*
| Launches real Chromium the way the render worker does, then idles. Prints "READY <pid>" or "SKIP <reason>" when Chromium cannot start here.
*/
(async () => {
	try {
		const puppeteer = require("puppeteer");
		const browser = await puppeteer.launch({ headless: true, args: ["--no-sandbox", "--disable-gpu", "--disable-dev-shm-usage"] });
		process.stdout.write(`READY ${browser.process().pid}\n`);
		setInterval(() => {}, 1000);
	} catch (e) {
		process.stdout.write(`SKIP ${String(e && e.message || e).replace(/\s+/g, " ").slice(0, 200)}\n`);
		process.exit(0);
	}
})();
