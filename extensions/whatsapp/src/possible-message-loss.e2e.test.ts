import "./test-helpers.js";
import { EventEmitter } from "node:events";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { createChannelIngressQueueForTests } from "openclaw/plugin-sdk/channel-ingress-test-runtime";
import { createPluginRuntimeMock } from "openclaw/plugin-sdk/channel-test-helpers";
import { createPluginStateKeyedStoreV2ForTests } from "openclaw/plugin-sdk/plugin-state-test-runtime";
import { closeOpenClawStateDatabaseAsync } from "openclaw/plugin-sdk/sqlite-runtime-testing";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createWhatsAppTestChannelRuntime } from "./auto-reply/channel-runtime.test-support.js";
import { monitorWebChannel } from "./auto-reply/monitor.js";
import type { WebChannelStatus } from "./auto-reply/types.js";
import { whatsappPlugin } from "./channel.js";
import { setWhatsAppRuntime } from "./runtime.js";

type TestSocket = { ev: EventEmitter; ws: EventEmitter; end: () => void };
const sockets = vi.hoisted(() => [] as unknown[]);

vi.mock("./session.js", async () => ({
  ...(await vi.importActual<typeof import("./session.js")>("./session.js")),
  createWaSocket: vi.fn(async () => {
    const ws = Object.assign(new EventEmitter(), { isClosed: false, isClosing: false });
    const close = () => {
      ws.isClosed = true;
      ws.emit("close");
    };
    const socket = {
      ev: new EventEmitter(),
      ws: Object.assign(ws, { close }),
      end: close,
      authState: { creds: { accountSyncCounter: 0 } },
      user: { id: "123@s.whatsapp.net" },
      logger: {},
      sendPresenceUpdate: async () => undefined,
      sendMessage: async () => ({ key: { id: "sent" } }),
      fetchAccountReachoutTimelock: async () => ({ isActive: false }),
      readMessages: async () => undefined,
      groupFetchAllParticipating: async () => ({}),
      signalRepository: { lidMapping: { getPNForLID: async () => null } },
    };
    sockets.push(socket);
    return socket;
  }),
  waitForWaConnection: vi.fn(async () => undefined),
}));

const LOST_ID = "lost-message";
let stateDir: string;
let storage: "ok" | "hang" | "fail";
const releases: Array<() => void> = [];
const running = new Set<() => Promise<void>>();

beforeEach(async () => {
  sockets.length = 0;
  storage = "ok";
  stateDir = await fs.mkdtemp(path.join(os.tmpdir(), "openclaw-wa-gap-"));
  const env = { ...process.env, OPENCLAW_STATE_DIR: stateDir };
  const runtime = createPluginRuntimeMock();
  setWhatsAppRuntime({
    ...runtime,
    state: {
      ...runtime.state,
      resolveStateDir: () => stateDir,
      openKeyedStoreV2: (options: Parameters<typeof createPluginStateKeyedStoreV2ForTests>[1]) =>
        createPluginStateKeyedStoreV2ForTests(
          "whatsapp",
          { ...options, env },
          { assertCurrent() {} },
        ),
      openChannelIngressQueue: (
        options?: Omit<Parameters<typeof createChannelIngressQueueForTests>[0], "channelId">,
      ) => {
        const queue = createChannelIngressQueueForTests({ ...options, channelId: "whatsapp" });
        const fault = async () => {
          if (storage === "fail") {
            throw new Error("disk I/O error");
          }
          if (storage === "hang") {
            await new Promise<void>((resolve) => {
              releases.push(resolve);
            });
            throw new Error("storage never came back");
          }
        };
        return new Proxy(queue, {
          get(target, prop, receiver) {
            const value = Reflect.get(target, prop, receiver) as unknown;
            return typeof value === "function" && String(prop).startsWith("enqueue")
              ? async (...args: unknown[]) => {
                  await fault();
                  return value.apply(target, args);
                }
              : value;
          },
        });
      },
    },
  } as never);
});

afterEach(async () => {
  releases.splice(0).forEach((release) => release());
  await Promise.all([...running].map((stop) => stop()));
  await closeOpenClawStateDatabaseAsync();
  await fs.rm(stateDir, { recursive: true, force: true });
});

function startGateway(reply: () => Promise<{ text: string }> = async () => ({ text: "ok" })) {
  const abort = new AbortController();
  let status: WebChannelStatus | undefined;
  const firstSocket = sockets.length;
  const run = monitorWebChannel(
    false,
    undefined,
    true,
    reply as never,
    { log: () => {}, error: () => {}, exit: () => {} } as never,
    abort.signal,
    {
      accountId: "default",
      channelRuntime: createWhatsAppTestChannelRuntime(),
      reconnect: { initialMs: 10, maxMs: 10, maxAttempts: 3, factor: 1.1 },
      debounceMs: 0,
      statusSink: (next) => {
        status = next;
      },
    },
  );
  const connected = async (connection: number) => {
    await vi.waitFor(
      () => {
        expect(sockets.length).toBe(firstSocket + connection);
        expect(status?.connected).toBe(true);
      },
      { timeout: 12_000, interval: 10 },
    );
    return sockets[firstSocket + connection - 1] as TestSocket;
  };
  const stop = async () => {
    running.delete(stop);
    abort.abort();
    await run;
  };
  running.add(stop);
  return {
    connected,
    stop,
    channelStatus: async () => {
      const account = {
        accountId: "default",
        enabled: true,
        authDir: path.join(stateDir, "auth"),
      };
      const snapshot = await whatsappPlugin.status?.buildAccountSnapshot?.({
        account: account as never,
        cfg: {},
        runtime: { accountId: "default", linked: true, ...status } as never,
      });
      const issues = whatsappPlugin.status?.collectStatusIssues?.([
        { ...snapshot, accountId: "default", enabled: true, linked: true },
      ]);
      return {
        connected: snapshot?.connected,
        lifecycle: status?.lifecycle,
        healthState: snapshot?.healthState,
        lossWarnings: (issues ?? [])
          .map((issue) => issue.message)
          .filter((message) => /may have been lost/iu.test(message)),
      };
    },
  };
}

function deliver(socket: TestSocket, id: string) {
  socket.ev.emit("messages.upsert", {
    type: "notify",
    messages: [
      {
        key: { id, fromMe: false, remoteJid: "15550001111@s.whatsapp.net" },
        message: { conversation: "please call the plumber" },
        messageTimestamp: Math.floor(Date.now() / 1000),
      },
    ],
  });
}

function dropConnection(socket: TestSocket) {
  socket.ev.emit("connection.update", {
    connection: "close",
    lastDisconnect: { error: { output: { statusCode: 503 } } },
  });
}

it.each(["hang", "fail"] as const)(
  "keeps warning after reconnect and restart when one message is lost (storage %s)",
  async (mode) => {
    const gateway = startGateway();
    const first = await gateway.connected(1);
    storage = mode;
    deliver(first, LOST_ID);
    await new Promise((resolve) => {
      setTimeout(resolve, 100);
    });
    dropConnection(first);
    await gateway.connected(2);
    storage = "ok";

    await vi.waitFor(async () => {
      expect(await gateway.channelStatus()).toMatchObject({
        connected: true,
        lifecycle: "ready",
        healthState: "degraded",
        lossWarnings: [expect.any(String)],
      });
    });
    await gateway.stop();

    await closeOpenClawStateDatabaseAsync();
    const restarted = startGateway();
    await restarted.connected(1);
    await vi.waitFor(
      async () => {
        expect(await restarted.channelStatus()).toMatchObject({
          connected: true,
          healthState: "degraded",
          lossWarnings: [expect.any(String)],
        });
      },
      { timeout: 12_000, interval: 50 },
    );
    console.log(`[proof:${mode}]`, JSON.stringify(await restarted.channelStatus()));
    await restarted.stop();
  },
  30_000,
);

it("stays healthy across a reconnect that loses nothing", async () => {
  const gateway = startGateway();
  dropConnection(await gateway.connected(1));
  await gateway.connected(2);
  const status = await gateway.channelStatus();
  console.log("[proof:clean]", JSON.stringify(status));
  expect(status).toMatchObject({ connected: true, healthState: "healthy", lossWarnings: [] });
  await gateway.stop();
}, 30_000);

it("does not warn when a slow turn outlasts the close drain but the message is stored", async () => {
  let finishTurn = () => {};
  const slowTurn = vi.fn(async () => {
    await new Promise<void>((resolve) => {
      finishTurn = resolve;
    });
    return { text: "ok" };
  });
  const gateway = startGateway(slowTurn);
  const first = await gateway.connected(1);
  deliver(first, "stored-message");
  await vi.waitFor(() => expect(slowTurn).toHaveBeenCalled(), { timeout: 10_000 });
  const droppedAt = Date.now();
  dropConnection(first);
  await gateway.connected(2);
  const closeMs = Date.now() - droppedAt;
  const status = await gateway.channelStatus();
  console.log("[proof:slow-turn]", JSON.stringify({ closeMs, ...status }));
  finishTurn();
  expect(closeMs).toBeGreaterThanOrEqual(4_900);
  expect(status).toMatchObject({ connected: true, healthState: "healthy", lossWarnings: [] });
}, 30_000);
