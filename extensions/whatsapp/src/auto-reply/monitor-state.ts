import {
  channelReadyPatch,
  channelStoppedPatch,
  createTransportActivityStatusPatch,
} from "openclaw/plugin-sdk/gateway-runtime";
import { readPossibleMessageLoss, type PossibleMessageLoss } from "../possible-message-loss.js";
import type { WebChannelHealthState, WebChannelStatus } from "./types.js";

const LIFECYCLE_BY_HEALTH_STATE = {
  starting: "starting",
  healthy: "ready",
  degraded: "ready",
  stale: "recovering",
  reconnecting: "recovering",
  conflict: "blocked",
  "logged-out": "blocked",
  stopped: "blocked",
} satisfies Record<WebChannelHealthState, NonNullable<WebChannelStatus["lifecycle"]>>;

function isTerminalHealthState(healthState: WebChannelHealthState | undefined): boolean {
  return healthState === "conflict" || healthState === "logged-out" || healthState === "stopped";
}

export function createWebChannelStatusController(statusSink?: (status: WebChannelStatus) => void) {
  let lastDisconnectWasWatchdogRecovery = false;
  const status: WebChannelStatus = {
    running: true,
    connected: false,
    reconnectAttempts: 0,
    lastConnectedAt: null,
    lastDisconnect: null,
    lastInboundAt: null,
    lastDirectDispatchAt: null,
    lastMessageAt: null,
    lastEventAt: null,
    lastError: null,
    possibleMessageLoss: null,
    busy: false,
    lastRunActivityAt: null,
    healthState: "starting",
    lifecycle: "starting",
  };

  const emit = () => {
    statusSink?.({ ...status });
  };

  const noteServing = () => {
    status.possibleMessageLoss = readPossibleMessageLoss(status.possibleMessageLoss);
    status.healthState = status.possibleMessageLoss ? "degraded" : "healthy";
  };

  return {
    emit,
    notePossibleMessageLoss(loss: PossibleMessageLoss) {
      status.possibleMessageLoss = loss;
      if (status.healthState === "healthy") {
        status.healthState = "degraded";
      }
      emit();
    },
    noteConnected(at = Date.now()) {
      Object.assign(status, channelReadyPatch({ lastConnectedAt: at, lastEventAt: at }));
      Object.assign(status, createTransportActivityStatusPatch(at));
      if (lastDisconnectWasWatchdogRecovery) {
        status.lastDisconnect = null;
        status.reconnectAttempts = 0;
        lastDisconnectWasWatchdogRecovery = false;
      }
      noteServing();
      emit();
    },
    noteInbound(at = Date.now()) {
      status.lastInboundAt = at;
      status.lastMessageAt = at;
      status.lastEventAt = at;
      Object.assign(status, createTransportActivityStatusPatch(at));
      if (status.connected) {
        noteServing();
        status.lifecycle = "ready";
      }
      emit();
    },
    noteDirectDispatch(at = Date.now()) {
      status.lastDirectDispatchAt = at;
      emit();
    },
    noteTransportActivity(at: number, authAgeMs: number | null) {
      if (status.lastTransportActivityAt === at && status.authAgeMs === authAgeMs) {
        return;
      }
      Object.assign(status, createTransportActivityStatusPatch(at));
      status.authAgeMs = authAgeMs;
      if (status.healthState === "degraded") {
        noteServing();
      }
      emit();
    },
    noteBusy(busy: boolean, at = Date.now()) {
      if (status.busy === busy && status.lastRunActivityAt === at) {
        return;
      }
      status.busy = busy;
      status.lastRunActivityAt = at;
      if (status.connected && busy) {
        noteServing();
        status.lifecycle = "ready";
      }
      emit();
    },
    noteWatchdogStale(at = Date.now()) {
      status.lastEventAt = at;
      if (status.connected) {
        status.healthState = "stale";
        status.lifecycle = "recovering";
      }
      emit();
    },
    noteReconnectAttempts(reconnectAttempts: number) {
      status.reconnectAttempts = reconnectAttempts;
      emit();
    },
    noteClose(params: {
      at?: number;
      statusCode?: number;
      loggedOut?: boolean;
      error?: string;
      reconnectAttempts: number;
      healthState: WebChannelHealthState;
      watchdogRecovery?: boolean;
    }) {
      const at = params.at ?? Date.now();
      lastDisconnectWasWatchdogRecovery = params.watchdogRecovery === true;
      status.connected = false;
      status.lastEventAt = at;
      status.lastDisconnect = {
        at,
        status: params.statusCode,
        error: params.error,
        loggedOut: Boolean(params.loggedOut),
      };
      status.lastError = params.error ?? null;
      status.reconnectAttempts = params.reconnectAttempts;
      status.healthState = params.healthState;
      status.lifecycle = LIFECYCLE_BY_HEALTH_STATE[params.healthState];
      emit();
    },
    markStopped(at = Date.now()) {
      const terminalDisconnect = status.lifecycle === "blocked";
      if (!isTerminalHealthState(status.healthState)) {
        Object.assign(status, channelStoppedPatch({ lastEventAt: at, terminalDisconnect }));
        status.healthState = "stopped";
      } else {
        Object.assign(status, {
          running: false,
          connected: false,
          lastEventAt: at,
          terminalDisconnect,
        });
      }
      emit();
    },
  };
}
