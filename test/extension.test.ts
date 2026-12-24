import assert from "node:assert/strict";
import { execFile, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { cp, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { promisify } from "node:util";
import { toPiModel } from "../src/provider.ts";
import { LlamaSwapServer, normalizeServerUrl } from "../src/server.ts";

const llamaSwap = process.env.LLAMA_SWAP_BIN;
const fakeModel = process.env.FAKE_MODEL_BIN;
const skip = llamaSwap && fakeModel ? false : "set LLAMA_SWAP_BIN and FAKE_MODEL_BIN";
const KEY = "test-key";

let dir: string;
let child: ChildProcess;
let server: LlamaSwapServer;

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  probe.close();
  if (!address || typeof address === "string") throw new Error("no port");
  return address.port;
}

const state = async (id: string) =>
  (await server.modelStatus(AbortSignal.timeout(5_000))).find((model) => model.id === id)?.state;

before(async () => {
  if (skip) return;
  dir = await mkdtemp(join(tmpdir(), "pi-llama-swap-"));
  const config = join(dir, "config.yaml");
  const command = `${fakeModel} -listen localhost:\${PORT}`;
  await writeFile(
    config,
    JSON.stringify({
      apiKeys: [KEY],
      models: {
        slow: { cmd: `${command} -load 2s` },
        "org/vision": {
          cmd: command,
          capabilities: {
            reasoning: true,
            reasoning_efforts: ["low", "high"],
            context: 8192,
            in: ["text", "image"],
            out: ["text"],
          },
        },
        broken: { cmd: "false ${PORT}" },
      },
    }),
  );
  const port = await freePort();
  child = spawn(llamaSwap!, ["-config", config, "-listen", `127.0.0.1:${port}`], { stdio: "ignore" });
  server = new LlamaSwapServer(`http://127.0.0.1:${port}`, KEY);
  const deadline = Date.now() + 10_000;
  while (true) {
    try {
      await server.listModels();
      return;
    } catch (error) {
      if (Date.now() > deadline) throw error;
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
  }
});

after(async () => {
  if (skip) return;
  child.kill();
  await once(child, "exit");
  await rm(dir, { recursive: true });
});

test("normalizes server URLs", () => {
  assert.equal(normalizeServerUrl("localhost:8080"), "http://localhost:8080");
  assert.equal(normalizeServerUrl("http://localhost:8080/v1/"), "http://localhost:8080");
  assert.equal(normalizeServerUrl("https://example.com/swap/"), "https://example.com/swap");
  assert.throws(() => normalizeServerUrl("http://"));
});

test("maps model details to Pi", { skip }, async () => {
  const listed = (await server.listModels()).find((model) => model.id === "org/vision");
  assert.ok(listed);
  const model = toPiModel(listed, server.url);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.equal(model.contextWindow, 8192);
  assert.equal(model.baseUrl, `${server.url}/v1`);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.thinkingLevelMap, {
    minimal: null,
    low: "low",
    medium: null,
    high: "high",
    xhigh: null,
    max: null,
  });
});

test("offers thinking off for llama-server", () => {
  const model = toPiModel(
    { id: "a", meta: { llamaswap: { upstream: "llama-server", reasoning: { supported: true } } } },
    "http://localhost:8080",
  );
  assert.equal(model.thinkingLevelMap?.off, "none");
  assert.equal(model.thinkingLevelMap?.medium, "medium");
});

test("loads and unloads a model whose id has a slash", { skip }, async () => {
  assert.equal(await state("org/vision"), "stopped");
  await server.load("org/vision", AbortSignal.timeout(10_000));
  assert.equal(await state("org/vision"), "ready");
  await server.unload("org/vision");
  assert.equal(await state("org/vision"), "stopped");
});

test("reports each state while a model loads", { skip }, async () => {
  const states: string[] = [];
  const controller = new AbortController();
  const watching = (async () => {
    for await (const models of server.watch(controller.signal)) {
      const current = models.find((model) => model.id === "slow")!.state;
      if (states.at(-1) !== current) states.push(current);
      if (current === "ready") return;
    }
  })();
  while (!states.length) await new Promise((resolve) => setTimeout(resolve, 10));
  await server.load("slow", AbortSignal.timeout(10_000));
  await watching;
  controller.abort();
  assert.deepEqual(states, ["stopped", "starting", "ready"]);
  await server.unloadAll();
  assert.equal(await state("slow"), "stopped");
});

test("reports llama-swap errors", { skip }, async () => {
  const signal = AbortSignal.timeout(20_000);
  await assert.rejects(server.load("missing", signal), /model not found/);
  await assert.rejects(server.load("broken", signal), Error);
  await assert.rejects(new LlamaSwapServer(server.url, "wrong").listModels(), Error);
});

test("loads in Pi without its own dependencies", async () => {
  const root = join(import.meta.dirname, "..");
  const copy = await mkdtemp(join(tmpdir(), "pi-llama-swap-package-"));
  try {
    await cp(join(root, "src"), join(copy, "src"), { recursive: true });
    await cp(join(root, "package.json"), join(copy, "package.json"));
    const pi = promisify(execFile)(join(root, "node_modules/.bin/pi"), ["-ne", "-e", copy, "--list-models"], {
      cwd: copy,
      env: { ...process.env, PI_CODING_AGENT_DIR: copy, PI_OFFLINE: "1" },
    });
    pi.child.stdin?.end();
    const { stderr } = await pi;
    assert.doesNotMatch(stderr, /Failed to load extension/);
  } finally {
    await rm(copy, { recursive: true });
  }
});
