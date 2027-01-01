import { crc32 } from "node:zlib";

/*
| A minimal ZIP writer (method 0, "stored"): PDFs are already compressed, so storing them avoids a dependency and keeps the output deterministic.
| The same inputs always give the same bytes (fixed 1980-01-01 timestamps), so two finishers that build the same export produce an identical archive.
| Not zip64: more than 65,535 entries or 4 GiB is refused.
*/
export interface ZipEntry { name: string; data: Buffer }
const LIMIT = 0xffffffff;
const DOS_TIME = 0;
const DOS_DATE = (1 << 5) | 1; // 1980-01-01

export function buildZip(entries: ZipEntry[]): Buffer {
	if (entries.length > 0xffff) throw new Error("too many entries for a ZIP");
	const names = new Set<string>();
	const locals: Buffer[] = [];
	const central: Buffer[] = [];
	let offset = 0;
	for (const e of entries) {
		if (!e.name || e.name.includes("..") || e.name.startsWith("/") || e.name.includes("\\") || names.has(e.name)) throw new Error("invalid or duplicate ZIP entry name");
		names.add(e.name);
		const name = Buffer.from(e.name, "utf8");
		const crc = crc32(e.data);
		if (e.data.length > LIMIT || offset > LIMIT) throw new Error("ZIP too large");
		const local = Buffer.alloc(30);
		local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(0x0800, 6); local.writeUInt16LE(0, 8);
		local.writeUInt16LE(DOS_TIME, 10); local.writeUInt16LE(DOS_DATE, 12); local.writeUInt32LE(crc, 14);
		local.writeUInt32LE(e.data.length, 18); local.writeUInt32LE(e.data.length, 22); local.writeUInt16LE(name.length, 26); local.writeUInt16LE(0, 28);
		locals.push(local, name, e.data);
		const c = Buffer.alloc(46);
		c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(20, 4); c.writeUInt16LE(20, 6); c.writeUInt16LE(0x0800, 8); c.writeUInt16LE(0, 10);
		c.writeUInt16LE(DOS_TIME, 12); c.writeUInt16LE(DOS_DATE, 14); c.writeUInt32LE(crc, 16);
		c.writeUInt32LE(e.data.length, 20); c.writeUInt32LE(e.data.length, 24); c.writeUInt16LE(name.length, 28);
		c.writeUInt32LE(offset, 42);
		central.push(c, name);
		offset += 30 + name.length + e.data.length;
	}
	const centralBytes = Buffer.concat(central);
	const end = Buffer.alloc(22);
	end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
	end.writeUInt32LE(centralBytes.length, 12); end.writeUInt32LE(offset, 16);
	const out = Buffer.concat([...locals, centralBytes, end]);
	if (out.length > LIMIT) throw new Error("ZIP too large");
	return out;
}

/** Reads the entries back (for tests and for verifying a stored archive). Supports only what buildZip writes. */
export function readZip(zip: Buffer): ZipEntry[] {
	const eocd = zip.length - 22;
	if (eocd < 0 || zip.readUInt32LE(eocd) !== 0x06054b50) throw new Error("not a ZIP");
	const count = zip.readUInt16LE(eocd + 10);
	let p = zip.readUInt32LE(eocd + 16);
	const out: ZipEntry[] = [];
	for (let i = 0; i < count; i++) {
		if (zip.readUInt32LE(p) !== 0x02014b50) throw new Error("bad central directory");
		const crc = zip.readUInt32LE(p + 16), size = zip.readUInt32LE(p + 20), nameLen = zip.readUInt16LE(p + 28), extra = zip.readUInt16LE(p + 30), comment = zip.readUInt16LE(p + 32), off = zip.readUInt32LE(p + 42);
		const name = zip.subarray(p + 46, p + 46 + nameLen).toString("utf8");
		const dataStart = off + 30 + zip.readUInt16LE(off + 26) + zip.readUInt16LE(off + 28);
		const data = zip.subarray(dataStart, dataStart + size);
		if (crc32(data) !== crc) throw new Error("bad CRC");
		out.push({ name, data: Buffer.from(data) });
		p += 46 + nameLen + extra + comment;
	}
	return out;
}
