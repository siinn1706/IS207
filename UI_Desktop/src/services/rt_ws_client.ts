// src/services/rt_ws_client.ts
/**
 * Singleton WebSocket client for realtime user-to-user chat.
 * Manages connection, reconnect, heartbeat watchdog, auth revocation (4401), and event queue.
 */

import { useAuthStore } from '../state/auth_store';

/**
 * Backend PHP chạy WebSocket (Workerman) ở cổng 8001, trong khi FastAPI rollback
 * chạy WebSocket ngay trên cùng cổng HTTP (8000). Khi không cấu hình VITE_WS_URL
 * hay VITE_WS_PORT, client tự thử cổng 8001 rồi chuyển dự phòng sang cổng HTTP API.
 */
function normalizeWsEndpoint(raw: string): string {
  const base = raw.replace(/\/+$/, '');
  return base.endsWith('/ws/rt') ? base : `${base}/ws/rt`;
}

function resolveApiBase(): string {
  return (import.meta.env.VITE_API_BASE_URL || 'http://127.0.0.1:8000').replace(/\/+$/, '');
}

function resolveWsEndpoints(): string[] {
  const explicitUrl = (import.meta.env.VITE_WS_URL || '').trim();
  if (explicitUrl) {
    return [normalizeWsEndpoint(explicitUrl)];
  }

  const apiBase = resolveApiBase();
  const parsed = new URL(apiBase);
  const wsProto = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = parsed.hostname;
  const explicitPort = (import.meta.env.VITE_WS_PORT || '').trim();
  if (explicitPort) {
    return [normalizeWsEndpoint(`${wsProto}//${host}:${explicitPort}`)];
  }

  const primary = normalizeWsEndpoint(`${wsProto}//${host}:8001`);
  const apiPort = parsed.port || (parsed.protocol === 'https:' ? '443' : '80');
  const fallback = normalizeWsEndpoint(`${wsProto}//${host}:${apiPort}`);
  return primary === fallback ? [primary] : [primary, fallback];
}

export type WSStatus = 'connecting' | 'open' | 'closed';
export type EventHandler = (data: any) => void;
export type StatusHandler = (status: WSStatus) => void;

export type EventType =
  | 'server:hello'
  | 'msg:ack'
  | 'msg:new'
  | 'msg:delivered'
  | 'msg:read'
  | 'msg:edit'
  | 'msg:edit:ack'
  | 'msg:delete'
  | 'msg:delete:ack'
  | 'msg:react'
  | 'msg:react:ack'
  | 'msg:pinned'
  | 'msg:pin:ack'
  | 'msg:unpinned'
  | 'msg:unpin:ack'
  | 'typing'
  | 'conv:sync:result'
  | 'conv:upsert'
  | 'conv:rejected'
  | 'inventory:updated'
  | 'error'
  | 'ping'
  | 'reconnected'
  | 'disconnected';

interface QueuedEvent {
  type: string;
  reqId: string;
  data: any;
}

class RealtimeWSClient {
  private ws: WebSocket | null = null;
  private endpoints: string[] | null = null;
  private endpointIndex = 0;
  private probedInCycle = 0;
  private token: string | null = null;
  private reconnectAttempts = 0;
  private maxReconnectAttempts = 10;
  private reconnectDelay = 1000;
  private reconnectTimerId: ReturnType<typeof setTimeout> | null = null;
  private heartbeatInterval: ReturnType<typeof setInterval> | null = null;
  private heartbeatIntervalMs = 30000;
  private lastActivityAt = 0;
  private hasConnectedOnce = false;
  private eventHandlers: Map<EventType, Set<EventHandler>> = new Map();
  private statusHandlers: Set<StatusHandler> = new Set();
  private eventQueue: QueuedEvent[] = [];
  private isConnecting = false;
  private isManualClose = false;

  private getEndpoints(): string[] {
    if (this.endpoints === null) {
      this.endpoints = resolveWsEndpoints();
    }
    return this.endpoints;
  }

  private getUrl(): string {
    const list = this.getEndpoints();
    return list[this.endpointIndex % list.length];
  }

  private clearReconnectTimer() {
    if (this.reconnectTimerId !== null) {
      clearTimeout(this.reconnectTimerId);
      this.reconnectTimerId = null;
    }
  }

  private notifyStatus(status: WSStatus) {
    this.statusHandlers.forEach((handler) => {
      try {
        handler(status);
      } catch (e) {
        console.error('[RT-WS] Error in status handler:', e);
      }
    });
  }

  private emitLocal(eventType: EventType, payload: any = {}) {
    const handlers = this.eventHandlers.get(eventType);
    if (!handlers) return;
    handlers.forEach((handler) => {
      try {
        handler(payload);
      } catch (e) {
        console.error(`[RT-WS] Error in handler for ${eventType}:`, e);
      }
    });
  }

  private detachSocket(socket: WebSocket | null, closeCode?: number, closeReason?: string) {
    if (!socket) return;
    socket.onopen = null;
    socket.onmessage = null;
    socket.onerror = null;
    socket.onclose = null;
    if (
      closeCode !== undefined &&
      (socket.readyState === WebSocket.OPEN || socket.readyState === WebSocket.CONNECTING)
    ) {
      try {
        socket.close(closeCode, closeReason);
      } catch {
        // Ignore close errors on already-closing sockets
      }
    }
  }

  connect(token: string) {
    // If token changed while an old socket is open/connecting, tear down the old socket first
    if (this.token && this.token !== token && this.ws) {
      this.clearReconnectTimer();
      this.stopHeartbeat();
      this.detachSocket(this.ws, 1000, 'Token changed');
      this.ws = null;
      this.isConnecting = false;
      this.hasConnectedOnce = false;
      this.endpointIndex = 0;
      this.probedInCycle = 0;
      this.eventQueue = [];
    }

    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.token === token) {
      return;
    }

    if (this.isConnecting && this.token === token) {
      return;
    }

    this.clearReconnectTimer();
    this.isConnecting = true;
    this.isManualClose = false;
    this.token = token;
    this.notifyStatus('connecting');

    const endpoint = this.getUrl();
    const wsUrl = `${endpoint}?token=${encodeURIComponent(token)}`;
    console.log('[RT-WS] Connecting to:', endpoint);

    try {
      let opened = false;
      const socket = new WebSocket(wsUrl);
      this.ws = socket;

      socket.onopen = () => {
        if (this.ws !== socket) return;
        opened = true;
        const isReconnect = this.hasConnectedOnce;
        this.hasConnectedOnce = true;
        this.isConnecting = false;
        this.reconnectAttempts = 0;
        this.probedInCycle = 0;
        this.reconnectDelay = 1000;
        this.lastActivityAt = Date.now();
        this.notifyStatus('open');
        this.startHeartbeat();
        this.flushQueue();
        if (isReconnect) {
          this.emitLocal('reconnected', { type: 'reconnected', data: {} });
        }
      };

      socket.onmessage = (event) => {
        if (this.ws !== socket) return;
        this.lastActivityAt = Date.now();
        try {
          const message = JSON.parse(event.data);
          this.handleMessage(message);
        } catch (e) {
          console.error('[RT-WS] Failed to parse message:', e);
        }
      };

      socket.onerror = (error) => {
        if (this.ws !== socket) return;
        console.error('[RT-WS] WebSocket error:', error);
      };

      socket.onclose = (event) => {
        if (this.ws !== socket) return;
        console.log('[RT-WS] Connection closed:', event.code, event.reason);
        this.ws = null;
        this.isConnecting = false;
        this.stopHeartbeat();
        this.notifyStatus('closed');
        this.emitLocal('disconnected', {
          type: 'disconnected',
          data: { code: event.code, reason: event.reason },
        });

        // Auth revoked or expired token: stop reconnecting immediately and reset session
        if (event.code === 4401) {
          this.isManualClose = true;
          this.token = null;
          this.clearReconnectTimer();
          this.endpointIndex = 0;
          this.probedInCycle = 0;
          this.eventQueue = [];
          import('../app/auth_service')
            .then(({ resetUserSession }) => resetUserSession())
            .catch((err) => console.error('[RT-WS] Failed to reset session on 4401:', err));
          return;
        }

        if (!this.isManualClose && this.token) {
          if (!opened) {
            const endpoints = this.getEndpoints();
            this.probedInCycle++;
            if (endpoints.length > 1 && this.probedInCycle < endpoints.length) {
              const probeToken = this.token;
              const apiBase = resolveApiBase();
              void fetch(`${apiBase}/auth/me`, {
                headers: { Authorization: `Bearer ${probeToken}` },
              })
                .then((res) => {
                  if (this.isManualClose || this.token !== probeToken || this.ws || this.isConnecting) return;
                  if (res.status === 401 || res.status === 403) {
                    this.isManualClose = true;
                    this.token = null;
                    this.clearReconnectTimer();
                    this.endpointIndex = 0;
                    this.probedInCycle = 0;
                    this.eventQueue = [];
                    import('../app/auth_service')
                      .then(({ resetUserSession }) => resetUserSession())
                      .catch((err) => console.error('[RT-WS] Failed to reset session on revoked token:', err));
                    return;
                  }
                  if (res.ok) {
                    this.endpointIndex = (this.endpointIndex + 1) % endpoints.length;
                    this.clearReconnectTimer();
                    this.reconnectTimerId = setTimeout(() => {
                      this.reconnectTimerId = null;
                      if (!this.isManualClose && this.token === probeToken && !this.ws && !this.isConnecting) {
                        this.connect(probeToken);
                      }
                    }, 150);
                    return;
                  }
                  this.endpointIndex = 0;
                  this.probedInCycle = 0;
                  this.scheduleReconnect();
                })
                .catch(() => {
                  if (this.isManualClose || this.token !== probeToken || this.ws || this.isConnecting) return;
                  this.endpointIndex = 0;
                  this.probedInCycle = 0;
                  this.scheduleReconnect();
                });
              return;
            }
            this.endpointIndex = 0;
            this.probedInCycle = 0;
          }
          this.scheduleReconnect();
        }
      };
    } catch (e) {
      console.error('[RT-WS] Failed to create WebSocket:', e);
      this.ws = null;
      this.isConnecting = false;
      this.notifyStatus('closed');
      this.scheduleReconnect();
    }
  }

  disconnect() {
    this.isManualClose = true;
    this.clearReconnectTimer();
    this.stopHeartbeat();

    const oldSocket = this.ws;
    this.ws = null;
    this.detachSocket(oldSocket, 1000, 'Manual disconnect');

    this.isConnecting = false;
    this.hasConnectedOnce = false;
    this.token = null;
    this.reconnectAttempts = 0;
    this.endpointIndex = 0;
    this.probedInCycle = 0;
    this.eventQueue = [];
    this.notifyStatus('closed');
    this.emitLocal('disconnected', { type: 'disconnected', data: { code: 1000, reason: 'Manual disconnect' } });
  }

  private scheduleReconnect() {
    if (this.isManualClose || !this.token) return;

    if (this.reconnectAttempts >= this.maxReconnectAttempts) {
      console.error('[RT-WS] Max reconnect attempts reached');
      return;
    }

    this.clearReconnectTimer();
    this.reconnectAttempts++;
    const delay = Math.min(this.reconnectDelay * Math.pow(2, this.reconnectAttempts - 1), 30000);

    console.log(`[RT-WS] Reconnecting in ${delay}ms (attempt ${this.reconnectAttempts})`);

    this.reconnectTimerId = setTimeout(() => {
      this.reconnectTimerId = null;
      this.probedInCycle = 0;
      if (!this.isManualClose && this.token) {
        this.connect(this.token);
      }
    }, delay);
  }

  private startHeartbeat() {
    this.stopHeartbeat();
    this.lastActivityAt = Date.now();

    this.heartbeatInterval = setInterval(() => {
      if (!this.ws || this.ws.readyState !== WebSocket.OPEN) return;

      // Pong/activity watchdog: close half-open socket if server stops responding
      const watchdogLimitMs = this.heartbeatIntervalMs * 2 + 10000;
      if (this.lastActivityAt > 0 && Date.now() - this.lastActivityAt > watchdogLimitMs) {
        console.warn('[RT-WS] Heartbeat watchdog timeout, closing stale socket');
        this.ws.close(4000, 'Heartbeat timeout');
        return;
      }

      this.send({ type: 'pong', reqId: '', data: {} });
    }, this.heartbeatIntervalMs);
  }

  private stopHeartbeat() {
    if (this.heartbeatInterval !== null) {
      clearInterval(this.heartbeatInterval);
      this.heartbeatInterval = null;
    }
  }

  private handleMessage(message: any) {
    const { type, data } = message;

    if (type === 'ping') {
      this.send({ type: 'pong', reqId: '', data: {} });
      return;
    }

    if (type === 'pong') {
      return;
    }

    if (type === 'server:hello') {
      const heartbeatIntervalMs = data?.heartbeatIntervalMs;
      if (typeof heartbeatIntervalMs === 'number' && heartbeatIntervalMs >= 5000) {
        this.heartbeatIntervalMs = heartbeatIntervalMs;
        this.startHeartbeat();
      }
    }

    const handlers = this.eventHandlers.get(type as EventType);
    if (handlers) {
      handlers.forEach((handler) => {
        try {
          handler(message);
        } catch (e) {
          console.error(`[RT-WS] Error in handler for ${type}:`, e);
        }
      });
    }
  }

  send(event: { type: string; reqId: string; data: any }) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN) {
      this.ws.send(JSON.stringify(event));
    } else {
      console.warn('[RT-WS] Not connected, queueing event:', event.type);
      this.eventQueue.push(event as QueuedEvent);
    }
  }

  private flushQueue() {
    if (this.eventQueue.length === 0) return;

    const queue = [...this.eventQueue];
    this.eventQueue = [];

    queue.forEach((event) => this.send(event));
  }

  on(eventType: EventType, handler: EventHandler) {
    if (!this.eventHandlers.has(eventType)) {
      this.eventHandlers.set(eventType, new Set());
    }

    this.eventHandlers.get(eventType)!.add(handler);
  }

  off(eventType: EventType, handler: EventHandler) {
    const handlers = this.eventHandlers.get(eventType);
    if (handlers) {
      handlers.delete(handler);
    }
  }

  onStatusChange(handler: StatusHandler): () => void {
    this.statusHandlers.add(handler);
    return () => {
      this.statusHandlers.delete(handler);
    };
  }

  isConnected(): boolean {
    return this.ws !== null && this.ws.readyState === WebSocket.OPEN;
  }

  getStatus(): WSStatus {
    if (!this.ws) return 'closed';

    switch (this.ws.readyState) {
      case WebSocket.CONNECTING:
        return 'connecting';
      case WebSocket.OPEN:
        return 'open';
      default:
        return 'closed';
    }
  }
}

export const rtWSClient = new RealtimeWSClient();

// Auto-connect when auth token changes
useAuthStore.subscribe((state, prevState) => {
  if (state.token && state.token !== prevState.token) {
    rtWSClient.connect(state.token);
  } else if (!state.token && prevState.token) {
    rtWSClient.disconnect();
  }
});

// Connect immediately if already logged in
const initialToken = useAuthStore.getState().token;
if (initialToken) {
  rtWSClient.connect(initialToken);
}
