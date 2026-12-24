import { afterEach, describe, expect, it, vi } from "vitest";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const activeServers = [];

async function startServer(options) {
  const { startWebServer } = await import("../src/web/server.js");
  const server = await startWebServer({
    host: "127.0.0.1",
    port: 0,
    csrfToken: "alert-csrf-token",
    rateLimit: { windowMs: 1000, max: 50 },
    ...options,
  });
  activeServers.push(server);
  return server;
}

async function readAlertFiles(dir, expectedCount, attempts = 5) {
  let entries = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    entries = await fs.readdir(dir);
    if (entries.length >= expectedCount) return entries;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  return entries;
}

afterEach(async () => {
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    await server.close();
  }
});

describe("web security alerts", () => {
  it("waits for both files when the first alert arrives before the backup", async () => {
    const outbox = await fs.mkdtemp(
      path.join(os.tmpdir(), "jobbot-alert-order-"),
    );
    const readdir = fs.readdir.bind(fs);
    let observedFirstOnly = false;
    const read = vi
      .spyOn(fs, "readdir")
      .mockImplementation(async (dir, ...args) => {
        const entries = await readdir(dir, ...args);
        if (dir === outbox && !observedFirstOnly) {
          expect(entries).toEqual(["first.eml"]);
          observedFirstOnly = true;
          await fs.writeFile(
            path.join(outbox, "backup.eml"),
            "synthetic backup alert",
          );
        }
        return entries;
      });

    try {
      await fs.writeFile(
        path.join(outbox, "first.eml"),
        "synthetic first alert",
      );
      expect((await readAlertFiles(outbox, 2)).sort()).toEqual([
        "backup.eml",
        "first.eml",
      ]);
      expect(observedFirstOnly).toBe(true);
    } finally {
      read.mockRestore();
      await fs.rm(outbox, { recursive: true, force: true });
    }
  });

  it("sends on-call alerts for security events", async () => {
    const outbox = await fs.mkdtemp(path.join(os.tmpdir(), "jobbot-alerts-"));
    const rotation = ["pager@oncall.example", "backup@oncall.example"];
    const server = await startServer({
      securityAlerts: {
        rotation,
        outbox,
      },
    });

    const response = await fetch(`${server.url}/commands/summarize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "missing-csrf" }),
    });

    expect(response.status).toBe(403);

    const alertFiles = await readAlertFiles(outbox, rotation.length);
    expect(alertFiles).toHaveLength(rotation.length);

    const recipients = [];
    for (const file of alertFiles) {
      const sample = await fs.readFile(path.join(outbox, file), "utf8");
      expect(sample).toMatch(/web security alert/i);
      expect(sample).toMatch(/category:\s*csrf/i);
      expect(sample).toMatch(/web-operational-playbook/i);
      const recipient = sample.match(/^To: (.+)$/m)?.[1];
      expect(recipient).toBeDefined();
      recipients.push(recipient);
    }
    expect(recipients.sort()).toEqual([...rotation].sort());

    await fs.rm(outbox, { recursive: true, force: true });
  });
});
