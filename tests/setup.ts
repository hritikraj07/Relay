import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const testRoot = fs.mkdtempSync(path.join(os.tmpdir(), "relay-vitest-"));
const dataDir = path.join(testRoot, "data");
const tempDir = path.join(testRoot, "tmp-media");
fs.mkdirSync(dataDir, { recursive: true });
fs.mkdirSync(tempDir, { recursive: true });

process.env.DATA_DIR = dataDir;
process.env.TEMP_DIR = tempDir;

process.on("exit", () => {
  try {
    fs.rmSync(testRoot, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on exit
  }
});
