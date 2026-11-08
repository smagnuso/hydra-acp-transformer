import { strict as assert } from "node:assert";
import { test } from "node:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { watchConfigPath } from "../src/util/watch.js";

function changed(path: string, write: () => void): Promise<boolean> {
  return new Promise((resolve) => {
    // Not unref'd. The watcher is non-persistent, so without a live timer the
    // process can exit between the write and the event, which node:test
    // reports as a cancelled test rather than a failed one.
    const giveUp = setTimeout(() => {
      handle.stop();
      resolve(false);
    }, 4000);
    const handle = watchConfigPath({
      path,
      debounceMs: 20,
      onChange: () => {
        clearTimeout(giveUp);
        handle.stop();
        resolve(true);
      },
    });
    // Past the watcher arming, so the event is not lost to a race.
    setTimeout(write, 100);
  });
}

test("watchConfigPath fires when the config file appears", async () => {
  const dir = mkdtempSync(join(tmpdir(), "transformer-watch-"));
  try {
    const p = join(dir, "transformer.config.js");
    assert.equal(await changed(p, () => writeFileSync(p, "export default () => null;\n")), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// fs.watch reports the name as it is on disk. A path written with different
// casing names the same file on Windows, so it has to match there.
test(
  "watchConfigPath matches the file name case-insensitively on Windows",
  { skip: process.platform !== "win32" },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), "transformer-watch-"));
    try {
      const watched = join(dir, "Transformer.Config.js");
      const onDisk = join(dir, "transformer.config.js");
      assert.equal(
        await changed(watched, () => writeFileSync(onDisk, "export default () => null;\n")),
        true,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);

test("watchConfigPath coalesces a burst of writes into one onChange", async () => {
  const dir = mkdtempSync(join(tmpdir(), "transformer-watch-"));
  try {
    const p = join(dir, "transformer.config.js");
    let calls = 0;
    const handle = watchConfigPath({ path: p, debounceMs: 150, onChange: () => calls++ });
    try {
      // Live timers: the watcher is non-persistent.
      await new Promise((r) => setTimeout(r, 100));
      for (let i = 0; i < 5; i++) {
        writeFileSync(p, `export default ${i};\n`);
        await new Promise((r) => setTimeout(r, 20));
      }
      await new Promise((r) => setTimeout(r, 800));
      assert.equal(calls, 1);
    } finally {
      handle.stop();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
