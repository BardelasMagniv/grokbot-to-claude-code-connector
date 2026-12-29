import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

function replace(file: string, body: string) {
  const temp = file + ".tmp." + randomUUID();
  const fd = fs.openSync(temp, "wx", 0o600);
  try {
    try {
      fs.writeFileSync(fd, body);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    // Some mounted filesystems briefly reject atomic replacement under load.
    for (let attempt = 0; ; attempt++) {
      try {
        fs.renameSync(temp, file);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EAGAIN" || attempt >= 3) throw error;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10 * 2 ** attempt);
      }
    }
    const dir = fs.openSync(path.dirname(file), "r");
    try { fs.fsyncSync(dir); } finally { fs.closeSync(dir); }
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function save(file: string, value: unknown) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = JSON.stringify(value, null, 2) + "\n";
  replace(file, body);
  // Mirror the latest delivery receipts as well as session data.
  replace(file + ".bak", body);
}

export function load<T>(file: string, parse: (data: unknown) => T, initial: T): T {
  const backup = file + ".bak";
  if (!fs.existsSync(file) && !fs.existsSync(backup)) return initial;
  const read = (name: string) => parse(JSON.parse(fs.readFileSync(name, "utf8")));
  try {
    return read(file);
  } catch {
    let restored: T;
    try { restored = read(backup); }
    catch { throw new Error("Cannot recover " + path.basename(file) + " or its backup. Restore a valid copy."); }
    save(file, restored);
    return restored;
  }
}
