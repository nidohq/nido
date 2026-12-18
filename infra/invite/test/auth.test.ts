import type { AddressInfo } from "node:net";
import type { Server } from "node:http";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { checkKeyConfig } from "../src/auth.js";
import { MemoryStore } from "../src/memoryStore.js";

const PUBLIC = "public-key";
const ADMIN = "admin-key";

let server: Server;
let base: string;

beforeAll(async () => {
  const store = new MemoryStore();
  await store.put({ code: "C", status: "used", address: "CADDR", issuedAt: 0, usedAt: 1, expiresAt: 1e15 });
  server = createApp(store, 60_000).listen(0);
  await new Promise<void>((resolve) => server.once("listening", resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const savedEnv = { API_KEY: process.env.API_KEY, ADMIN_API_KEY: process.env.ADMIN_API_KEY };
afterEach(() => {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function setKeys(publicKey?: string, adminKey?: string) {
  if (publicKey === undefined) delete process.env.API_KEY;
  else process.env.API_KEY = publicKey;
  if (adminKey === undefined) delete process.env.ADMIN_API_KEY;
  else process.env.ADMIN_API_KEY = adminKey;
}

async function status(method: string, path: string, key?: string): Promise<number> {
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (key) headers["x-api-key"] = key;
  const body = method === "POST" ? JSON.stringify({ address: "CADDR" }) : undefined;
  const res = await fetch(`${base}${path}`, { method, headers, body });
  await res.arrayBuffer();
  return res.status;
}

const ADMIN_ROUTES: [string, string][] = [
  ["POST", "/codes"],
  ["GET", "/codes"],
  ["GET", "/pending-print/next"],
  ["POST", "/pending-print/C/ack"],
  ["POST", "/codes/C/requeue-print"],
];
const PUBLIC_ROUTES: [string, string][] = [
  ["POST", "/codes/C/check"],
  ["GET", "/codes/C"],
  ["POST", "/codes/C/fund"],
];

describe("with both keys set", () => {
  it.each(ADMIN_ROUTES)("%s %s refuses the public key and no key", async (method, path) => {
    setKeys(PUBLIC, ADMIN);
    expect(await status(method, path)).toBe(401);
    expect(await status(method, path, PUBLIC)).toBe(401);
  });

  it.each(ADMIN_ROUTES)("%s %s accepts the admin key", async (method, path) => {
    setKeys(PUBLIC, ADMIN);
    expect(await status(method, path, ADMIN)).not.toBe(401);
  });

  it.each(PUBLIC_ROUTES)("%s %s accepts only the public key", async (method, path) => {
    setKeys(PUBLIC, ADMIN);
    expect(await status(method, path)).toBe(401);
    expect(await status(method, path, ADMIN)).toBe(401);
    expect(await status(method, path, PUBLIC)).not.toBe(401);
  });

  it("keeps /health open", async () => {
    setKeys(PUBLIC, ADMIN);
    expect(await status("GET", "/health")).toBe(200);
  });
});

describe("with only the public key set", () => {
  it.each(ADMIN_ROUTES)("%s %s refuses everyone", async (method, path) => {
    setKeys(PUBLIC, undefined);
    expect(await status(method, path, PUBLIC)).toBe(401);
    expect(await status(method, path)).toBe(401);
  });
});

describe("with only the admin key set", () => {
  it.each(PUBLIC_ROUTES)("%s %s refuses everyone, including the admin key", async (method, path) => {
    setKeys(undefined, ADMIN);
    expect(await status(method, path)).toBe(401);
    expect(await status(method, path, PUBLIC)).toBe(401);
    expect(await status(method, path, ADMIN)).toBe(401);
  });
});

describe("with no keys set", () => {
  it.each([...ADMIN_ROUTES, ...PUBLIC_ROUTES])("%s %s refuses everyone", async (method, path) => {
    setKeys(undefined, undefined);
    expect(await status(method, path)).toBe(401);
    expect(await status(method, path, "anything")).toBe(401);
  });

  it("keeps /health open", async () => {
    setKeys(undefined, undefined);
    expect(await status("GET", "/health")).toBe(200);
  });
});

describe("checkKeyConfig", () => {
  it("refuses an admin key equal to the public one", () => {
    expect(checkKeyConfig({ API_KEY: "same", ADMIN_API_KEY: "same" })).toEqual([expect.stringMatching(/must differ/)]);
  });

  it("refuses each missing key", () => {
    expect(checkKeyConfig({ API_KEY: "p" })).toEqual([expect.stringMatching(/^ADMIN_API_KEY/)]);
    expect(checkKeyConfig({ ADMIN_API_KEY: "a" })).toEqual([expect.stringMatching(/^API_KEY/)]);
    expect(checkKeyConfig({})).toHaveLength(2);
  });

  it("accepts two different keys", () => {
    expect(checkKeyConfig({ API_KEY: "p", ADMIN_API_KEY: "a" })).toEqual([]);
  });
});
