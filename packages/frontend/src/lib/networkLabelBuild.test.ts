// @vitest-environment node
// What a user sees on each network's build: onboarding (/new-account/) and
// the account page they land on afterwards label the network the build
// targets, and only a testnet build calls itself a no-real-funds demo. The
// pages are built for real with PUBLIC_STELLAR_NETWORK set, as
// deploy-production.yml and deploy-testnet.yml build them, and the emitted
// HTML is what's checked. The same builds back the installed-app checks:
// every page links a valid web app manifest and home-screen icons, and the
// app's name says which network it is. They also back the storage bridge's
// size check: the page must answer within moments on a slow phone.
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JSDOM } from "jsdom";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const FRONTEND = fileURLToPath(new URL("../../", import.meta.url));
const ASTRO_PKG = createRequire(import.meta.url).resolve("astro/package.json");
const ASTRO_BIN = join(dirname(ASTRO_PKG), JSON.parse(readFileSync(ASTRO_PKG, "utf8")).bin.astro);

const NETWORKS = [
  { network: "mainnet", label: "Mainnet", other: "Testnet", appName: "Nido" },
  { network: "testnet", label: "Testnet", other: "Mainnet", appName: "Nido Testnet" },
] as const;

const outDirs = new Map<string, string>();

beforeAll(() => {
  for (const { network } of NETWORKS) {
    const outDir = mkdtempSync(join(tmpdir(), `nido-${network}-`));
    execFileSync(process.execPath, [ASTRO_BIN, "build", "--outDir", outDir], {
      cwd: FRONTEND,
      env: { ...process.env, PUBLIC_STELLAR_NETWORK: network },
      stdio: "pipe",
    });
    outDirs.set(network, outDir);
  }
}, 180_000);

afterAll(() => {
  for (const dir of outDirs.values()) rmSync(dir, { recursive: true, force: true });
});

function page(network: string, path: string): Document {
  return new JSDOM(readFileSync(join(outDirs.get(network)!, path, "index.html"), "utf8")).window.document;
}

/** Every emitted page except the storage bridge, which is only ever framed
 *  (never installed) and whose CSP is default-src 'none'. */
function installablePages(network: string): string[] {
  return readdirSync(outDirs.get(network)!, { recursive: true, encoding: "utf8" })
    .filter((f) => f.endsWith(".html") && !f.startsWith("nido-storage-bridge"));
}

/** Width and height from a PNG's IHDR chunk. */
function pngSize(network: string, src: string): string {
  const png = readFileSync(join(outDirs.get(network)!, src));
  expect(png.subarray(1, 4).toString()).toBe("PNG");
  return `${png.readUInt32BE(16)}x${png.readUInt32BE(20)}`;
}

/** The scripts a page (its directory, or an `.html` file) loads up front: its
 *  module scripts and every chunk they import statically, transitively. A
 *  dynamic `import("./x.js")` is not followed. */
function staticScripts(network: string, path: string): string[] {
  const dir = outDirs.get(network)!;
  const html = readFileSync(join(dir, path.endsWith(".html") ? path : join(path, "index.html")), "utf8");
  const queue = [...html.matchAll(/<script[^>]*\ssrc="(\/_astro\/[^"]+\.js)"/g)].map((m) => m[1]!);
  const seen = new Set<string>();
  while (queue.length > 0) {
    const file = queue.shift()!;
    if (seen.has(file) || !existsSync(join(dir, file))) continue;
    seen.add(file);
    const src = readFileSync(join(dir, file), "utf8");
    for (const m of src.matchAll(/(?:from|import)\s*"\.\/([^"]+\.js)"/g)) queue.push(`/_astro/${m[1]}`);
  }
  return [...seen];
}

/** Bytes of script a page loads up front ({@link staticScripts}). */
function scriptBytes(network: string, path: string): number {
  const dir = outDirs.get(network)!;
  return staticScripts(network, path).reduce((n, file) => n + readFileSync(join(dir, file), "utf8").length, 0);
}

const chips = (doc: Document) => Array.from(doc.querySelectorAll(".chip"), (c) => c.textContent!.trim());

describe("a build with no network", () => {
  it("fails instead of building for testnet", () => {
    const outDir = mkdtempSync(join(tmpdir(), "nido-unset-"));
    outDirs.set("unset", outDir);
    const env = { ...process.env };
    delete env.PUBLIC_STELLAR_NETWORK;
    let output = "";
    try {
      execFileSync(process.execPath, [ASTRO_BIN, "build", "--outDir", outDir], { cwd: FRONTEND, env, stdio: "pipe" });
    } catch (err) {
      const { stdout, stderr } = err as { stdout: Buffer; stderr: Buffer };
      output = `${stdout}${stderr}`;
    }
    expect(output).toContain('PUBLIC_STELLAR_NETWORK must be "mainnet", "testnet" or "local"');
    expect(existsSync(join(outDir, "account", "index.html"))).toBe(false);
  }, 180_000);
});

describe.each(NETWORKS)("a $network build", ({ network, label, other, appName }) => {
  it.each(["new-account", "account"])("labels /%s/ with its own network", (path) => {
    const shown = chips(page(network, path));
    expect(shown).toContain(label);
    expect(shown).not.toContain(other);
  });

  it("links the manifest and home-screen icons from every page", () => {
    const pages = installablePages(network);
    expect(pages).toContain("account/index.html");
    for (const file of pages) {
      const doc = new JSDOM(readFileSync(join(outDirs.get(network)!, file), "utf8")).window.document;
      const attr = (selector: string, name: string) => [file, doc.querySelector(selector)?.getAttribute(name)];
      expect(attr('link[rel="manifest"]', "href")).toEqual([file, "/manifest.webmanifest"]);
      expect(attr('link[rel="apple-touch-icon"]', "href")).toEqual([file, "/apple-touch-icon.png"]);
      expect(attr('meta[name="apple-mobile-web-app-title"]', "content")).toEqual([file, appName]);
      expect(attr('meta[name="apple-mobile-web-app-capable"]', "content")).toEqual([file, "yes"]);
      expect(attr('meta[name="theme-color"]', "content")).toEqual([file, "#FFF8F0"]);
    }
    expect(pngSize(network, "apple-touch-icon.png")).toBe("180x180");
  });

  it("ships an installable manifest that opens the origin it was installed from", () => {
    const manifest = JSON.parse(readFileSync(join(outDirs.get(network)!, "manifest.webmanifest"), "utf8"));
    expect(manifest).toMatchObject({
      name: appName,
      short_name: appName,
      // Origin-relative: each account subdomain installs as its own app.
      start_url: "/",
      scope: "/",
      display: "standalone",
      theme_color: "#FFF8F0",
      background_color: "#FFF8F0",
    });
    expect(manifest.id).toBeUndefined();
    for (const icon of manifest.icons) {
      expect(icon.src).toMatch(/^\/[^/]/);
      expect(icon.type).toBe("image/png");
      expect(pngSize(network, icon.src)).toBe(icon.sizes);
    }
    const sizes = (purpose: string) => manifest.icons.filter((i: { purpose: string }) => i.purpose === purpose).map((i: { sizes: string }) => i.sizes);
    expect(sizes("any")).toEqual(expect.arrayContaining(["192x192", "512x512"]));
    expect(sizes("maskable")).toContain("512x512");
  });

  it("keeps the storage bridge page small (it never loads the SDK's main chunk)", () => {
    // The SDK's main chunk alone is about 1 MB (stellar-sdk 17); the bridge
    // needs a few KB.
    expect(scriptBytes(network, "nido-storage-bridge")).toBeLessThan(64 * 1024);
    expect(scriptBytes(network, "connect")).toBeGreaterThan(512 * 1024);
  });

  it(network === "testnet" ? "calls the landing page a demo with no real funds" : "never calls itself a demo with no real funds", () => {
    expect(page(network, "").body.textContent!.includes("no real funds")).toBe(network === "testnet");
  });
});

// The post-quantum key's preview test verifier (lib/pqKey/testStack.ts):
// absent from a mainnet build, and in a testnet build a chunk of its own that
// only the Security page can import, on demand, on a preview host once the
// person opts in. test.nido.fyi serves this same testnet build; the host
// check keeps it from loading there (testStack.test.ts).
describe("the test-stack config", () => {
  const testStack = JSON.parse(readFileSync(join(FRONTEND, "src/lib/pqKey/perch-test-stack.testnet.json"), "utf8"));

  /** Every emitted file of a build that names the test stack's ML-DSA
   *  verifier or its registry. */
  function naming(network: string): string[] {
    const dir = outDirs.get(network)!;
    return readdirSync(dir, { recursive: true, encoding: "utf8" })
      .filter((f) => /\.(js|html|json)$/.test(f))
      .filter((f) => {
        const text = readFileSync(join(dir, f), "utf8");
        return text.includes(testStack.mldsaVerifier) || text.includes(testStack.verifiersRegistry);
      });
  }

  it("is not in a mainnet build, whose Security page keeps the key card hidden", () => {
    expect(naming("mainnet")).toEqual([]);
    expect(page("mainnet", "security").querySelector("#pq-cell")?.hasAttribute("hidden")).toBe(true);
  });

  it("is never loaded up front by a testnet build's pages, and only the Security page can import it", () => {
    const files = naming("testnet");
    expect(files).toHaveLength(1);
    const chunk = files[0]!.replace(/^.*\//, "");
    expect(files[0]).toMatch(/^_astro\/.+\.js$/);
    for (const html of installablePages("testnet")) {
      const scripts = staticScripts("testnet", html);
      expect([html, scripts.some((s) => s.endsWith(`/${chunk}`))]).toEqual([html, false]);
      const mentions = scripts.some((s) => readFileSync(join(outDirs.get("testnet")!, s), "utf8").includes(chunk));
      expect([html, mentions]).toEqual([html, html === "security/index.html"]);
    }
  });
});
