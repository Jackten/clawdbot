import { sha256Hex } from "openclaw/plugin-sdk/node-crypto-runtime";
import { isRecord } from "openclaw/plugin-sdk/status-helpers";
import { raceWithTimeout } from "openclaw/plugin-sdk/time-runtime";
import { getWhatsAppRuntime } from "./runtime.js";

const POSSIBLE_MESSAGE_LOSS_TTL_MS = 72 * 60 * 60_000;

const FLUSH_TIMEOUT_MS = 2_000;

export type PossibleMessageLossReason = "store-failed" | "handler-failed" | "closed-before-stored";

export type PossibleMessageLoss = {
  firstAt: number;
  lastAt: number;
  incidents: number;
  reason: PossibleMessageLossReason;
  expiresAt: number;
};

function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(new Date(value).getTime());
}

export function readPossibleMessageLoss(
  value: unknown,
  now = Date.now(),
): PossibleMessageLoss | null {
  if (
    !isRecord(value) ||
    !isTimestamp(value.firstAt) ||
    !isTimestamp(value.lastAt) ||
    typeof value.incidents !== "number" ||
    !Number.isSafeInteger(value.incidents) ||
    value.incidents < 1 ||
    !isTimestamp(value.expiresAt) ||
    (value.reason !== "store-failed" &&
      value.reason !== "handler-failed" &&
      value.reason !== "closed-before-stored") ||
    value.expiresAt <= now
  ) {
    return null;
  }
  return {
    firstAt: value.firstAt,
    lastAt: value.lastAt,
    incidents: value.incidents,
    reason: value.reason,
    expiresAt: value.expiresAt,
  };
}

export function createPossibleMessageLossTracker(params: {
  accountId: string;
  onChange: (loss: PossibleMessageLoss) => void;
  onError: (error: unknown) => void;
}) {
  const key = sha256Hex(params.accountId).slice(0, 24);
  const openStore = () =>
    getWhatsAppRuntime().state.openKeyedStoreV2<PossibleMessageLoss>({
      namespace: "possible-message-loss",
      maxEntries: 100,
      overflowPolicy: "evict-oldest",
      defaultTtlMs: POSSIBLE_MESSAGE_LOSS_TTL_MS,
    });
  let current: PossibleMessageLoss | null = null;

  const merge = (older: PossibleMessageLoss, newer: PossibleMessageLoss): PossibleMessageLoss => ({
    ...newer,
    firstAt: older.firstAt,
    incidents: older.incidents + newer.incidents,
  });

  let pending: Promise<void> = (async () => {
    const restored = readPossibleMessageLoss(await openStore().lookup(key));
    if (restored) {
      current = current ? merge(restored, current) : restored;
      params.onChange(current);
    }
  })().catch(params.onError);

  return {
    record(reason: PossibleMessageLossReason, at = Date.now()) {
      const incident: PossibleMessageLoss = {
        firstAt: at,
        lastAt: at,
        incidents: 1,
        reason,
        expiresAt: at + POSSIBLE_MESSAGE_LOSS_TTL_MS,
      };
      const open = readPossibleMessageLoss(current, at);
      current = open ? merge(open, incident) : incident;
      params.onChange(current);
      pending = pending
        .then(async () => {
          if (current) {
            await openStore().register(key, current);
          }
        })
        .catch(params.onError);
    },
    flush: () => raceWithTimeout(pending, FLUSH_TIMEOUT_MS, () => undefined, { ref: false }),
  } as const;
}
