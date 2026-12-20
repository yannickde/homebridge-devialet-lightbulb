import { EventEmitter } from 'node:events';
import WebSocket from 'ws';
import { DevialetApiClient, clampVolume } from './devialetApi.js';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEFAULT_PORT,
} from './settings.js';
import type {
  DevialetDeviceConfig,
  DevialetLogger,
  DevialetSourceStateResponse,
  DevialetState,
} from './types.js';

const VOLUME_SUBSCRIPTION_PATH = '/systems/current/sources/current/soundControl/volume';
const SOURCE_SUBSCRIPTION_PATH = '/groups/current/sources/current';
const WS_PING_INTERVAL_MS = 30_000;
const WS_RECONNECT_INITIAL_MS = 2_000;
const WS_RECONNECT_MAX_MS = 60_000;

interface DevialetWsMessage {
  messageType?: string;
  subscription?: string;
  path?: string;
  messageData?: Record<string, unknown>;
}

export interface DevialetConnectionOptions {
  useWebSocket: boolean;
  pollIntervalSeconds: number;
  volumeDebounceMs: number;
  logger: DevialetLogger;
}

/**
 * Maintains live state for a single Devialet speaker/system using:
 *  1) WebSocket push notifications (ws://<host>/ipcontrol/v1/notifications)
 *  2) Periodic HTTP polling fallback (keeps state accurate if WS drops or firmware omits a path)
 *  3) Debounced volume writes so HomeKit slider drags don't flood the speaker
 */
export class DevialetConnection extends EventEmitter {
  private client: DevialetApiClient;
  private ws: WebSocket | null = null;
  private wsPingTimer: ReturnType<typeof setInterval> | null = null;
  private wsReconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private wsReconnectDelayMs = WS_RECONNECT_INITIAL_MS;
  private wsConfirmedPaths = new Set<string>();
  private pollTimer: ReturnType<typeof setInterval> | null = null;
  private pollingInFlight = false;
  private stopped = false;

  private pendingVolumeTimer: ReturnType<typeof setTimeout> | null = null;
  private pendingVolumeTarget: number | null = null;
  private lastConfirmedVolume = 0;

  public state: DevialetState = {
    reachable: false,
    isPlaying: false,
    playingState: 'unknown',
    isMuted: false,
    volume: 0,
    availableOperations: [],
    lastUpdated: 0,
  };

  constructor(
    public readonly device: DevialetDeviceConfig,
    private readonly options: DevialetConnectionOptions,
  ) {
    super();
    this.client = new DevialetApiClient(device.host, device.port ?? DEFAULT_PORT);
  }

  public get host(): string {
    return this.client.host;
  }

  public updateHost(newHost: string, newPort = this.client.port): void {
    if (newHost === this.client.host && newPort === this.client.port) {
      return;
    }
    this.options.logger.info(`[${this.device.name}] Updating endpoint from ${this.client.host}:${this.client.port} to ${newHost}:${newPort}`);
    this.client = new DevialetApiClient(newHost, newPort);
    this.closeWebSocket();
    if (!this.stopped) {
      void this.refreshState();
      if (this.options.useWebSocket) {
        this.connectWebSocket();
      }
    }
  }

  public start(): void {
    this.stopped = false;
    void this.refreshState();

    if (this.options.useWebSocket) {
      this.connectWebSocket();
    }

    const intervalSeconds = Math.max(3, this.options.pollIntervalSeconds || DEFAULT_POLL_INTERVAL_SECONDS);
    this.pollTimer = setInterval(() => {
      void this.refreshState();
    }, intervalSeconds * 1000);
    this.pollTimer.unref?.();
  }

  public stop(): void {
    this.stopped = true;
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = null;
    }
    if (this.pendingVolumeTimer) {
      clearTimeout(this.pendingVolumeTimer);
      this.pendingVolumeTimer = null;
    }
    if (this.wsReconnectTimer) {
      clearTimeout(this.wsReconnectTimer);
      this.wsReconnectTimer = null;
    }
    this.closeWebSocket();
  }

  public async refreshState(): Promise<DevialetState> {
    if (this.pollingInFlight || this.stopped) {
      return this.state;
    }
    this.pollingInFlight = true;

    try {
      const [sourceRes, volumeRes] = await Promise.allSettled([
        this.client.getCurrentSourceState(),
        this.client.getVolume(),
      ]);

      let anySuccess = false;
      const patch: Partial<DevialetState> = {};

      if (sourceRes.status === 'fulfilled') {
        anySuccess = true;
        this.extractSourcePatch(sourceRes.value, patch);
      } else {
        this.options.logger.debug(
          `[${this.device.name}] Source state request failed: ${String(sourceRes.reason)}`,
        );
      }

      if (volumeRes.status === 'fulfilled') {
        anySuccess = true;
        this.lastConfirmedVolume = volumeRes.value;
        patch.volume = volumeRes.value;
      } else {
        this.options.logger.debug(
          `[${this.device.name}] Volume request failed: ${String(volumeRes.reason)}`,
        );
      }

      if (anySuccess) {
        patch.reachable = true;
        this.applyPatch(patch);
      } else if (this.state.reachable) {
        this.options.logger.warn(`[${this.device.name}] Device unreachable at ${this.client.host}`);
        this.applyPatch({ reachable: false });
      }
    } finally {
      this.pollingInFlight = false;
    }

    return this.state;
  }

  public setVolumeDebounced(targetVolume: number): Promise<number> {
    const clamped = clampVolume(targetVolume);
    // Optimistically update local state so HomeKit UI feels instant
    this.applyPatch({ volume: clamped });

    const debounceMs = Math.max(0, this.options.volumeDebounceMs);
    if (debounceMs === 0) {
      return this.sendVolumeNow(clamped);
    }

    this.pendingVolumeTarget = clamped;
    if (this.pendingVolumeTimer) {
      clearTimeout(this.pendingVolumeTimer);
    }

    return new Promise<number>((resolve, reject) => {
      this.pendingVolumeTimer = setTimeout(() => {
        this.pendingVolumeTimer = null;
        const valueToSend = this.pendingVolumeTarget ?? clamped;
        this.pendingVolumeTarget = null;
        this.sendVolumeNow(valueToSend).then(resolve, reject);
      }, debounceMs);
    });
  }

  private async sendVolumeNow(volume: number): Promise<number> {
    try {
      const applied = await this.client.setVolume(volume);
      this.lastConfirmedVolume = applied;
      this.applyPatch({ volume: applied, reachable: true });
      return applied;
    } catch (err) {
      this.applyPatch({ volume: this.lastConfirmedVolume });
      throw err;
    }
  }

  public async play(): Promise<void> {
    await this.client.play();
    this.applyPatch({ isPlaying: true, playingState: 'playing', reachable: true });
  }

  public async pause(): Promise<void> {
    await this.client.pause();
    this.applyPatch({ isPlaying: false, playingState: 'paused', reachable: true });
  }

  public async mute(): Promise<void> {
    await this.client.mute();
    this.applyPatch({ isMuted: true, reachable: true });
  }

  public async unmute(): Promise<void> {
    await this.client.unmute();
    this.applyPatch({ isMuted: false, reachable: true });
  }

  public supportsOperation(operation: string): boolean {
    if (this.state.availableOperations.length === 0) {
      return true;
    }
    return this.state.availableOperations.some(
      (op) => op.toLowerCase() === operation.toLowerCase(),
    );
  }

  public isWebSocketHealthy(): boolean {
    return (
      this.ws !== null
      && this.ws.readyState === WebSocket.OPEN
      && this.wsConfirmedPaths.has(VOLUME_SUBSCRIPTION_PATH)
    );
  }

  private connectWebSocket(): void {
    if (this.stopped || this.ws) {
      return;
    }

    const url = this.client.notificationsWsUrl;
    this.options.logger.debug(`[${this.device.name}] Connecting WebSocket to ${url}`);

    let socket: WebSocket;
    try {
      socket = new WebSocket(url, { handshakeTimeout: 5000 });
    } catch (err) {
      this.options.logger.debug(`[${this.device.name}] WebSocket creation failed: ${String(err)}`);
      this.scheduleReconnect();
      return;
    }

    this.ws = socket;

    socket.on('open', () => {
      if (this.ws !== socket) {
        return;
      }
      this.wsReconnectDelayMs = WS_RECONNECT_INITIAL_MS;
      this.wsConfirmedPaths.clear();
      this.options.logger.info(`[${this.device.name}] Connected to Devialet WebSocket notifications`);

      const subscribePayload = {
        messageType: 'subscriptionManagement',
        messageData: {
          requiredSubscriptions: [
            VOLUME_SUBSCRIPTION_PATH,
            SOURCE_SUBSCRIPTION_PATH,
          ],
        },
      };
      socket.send(JSON.stringify(subscribePayload));

      this.wsPingTimer = setInterval(() => {
        if (socket.readyState === WebSocket.OPEN) {
          socket.ping();
        }
      }, WS_PING_INTERVAL_MS);
      this.wsPingTimer.unref?.();
    });

    socket.on('message', (raw: WebSocket.RawData) => {
      const text = Array.isArray(raw)
        ? Buffer.concat(raw).toString('utf8')
        : Buffer.isBuffer(raw)
          ? raw.toString('utf8')
          : Buffer.from(raw).toString('utf8');
      this.handleWsMessage(text);
    });

    socket.on('error', (err: Error) => {
      this.options.logger.debug(`[${this.device.name}] WebSocket error: ${err.message}`);
    });

    socket.on('close', (code: number) => {
      if (this.ws !== socket) {
        return;
      }
      this.options.logger.debug(`[${this.device.name}] WebSocket closed (code ${code})`);
      this.closeWebSocket();
      if (!this.stopped && this.options.useWebSocket) {
        this.scheduleReconnect();
      }
    });
  }

  private closeWebSocket(): void {
    if (this.wsPingTimer) {
      clearInterval(this.wsPingTimer);
      this.wsPingTimer = null;
    }
    if (this.ws) {
      const oldSocket = this.ws;
      this.ws = null;
      this.wsConfirmedPaths.clear();
      oldSocket.removeAllListeners();
      if (oldSocket.readyState === WebSocket.OPEN || oldSocket.readyState === WebSocket.CONNECTING) {
        try {
          oldSocket.close();
        } catch {
          // Ignore close errors
        }
      }
    }
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.wsReconnectTimer) {
      return;
    }
    const delay = this.wsReconnectDelayMs;
    this.wsReconnectDelayMs = Math.min(this.wsReconnectDelayMs * 2, WS_RECONNECT_MAX_MS);
    this.options.logger.debug(`[${this.device.name}] Scheduling WebSocket reconnect in ${delay}ms`);
    this.wsReconnectTimer = setTimeout(() => {
      this.wsReconnectTimer = null;
      this.connectWebSocket();
    }, delay);
    this.wsReconnectTimer.unref?.();
  }

  private handleWsMessage(text: string): void {
    let msg: DevialetWsMessage;
    try {
      msg = JSON.parse(text) as DevialetWsMessage;
    } catch {
      this.options.logger.debug(`[${this.device.name}] Ignoring non-JSON WebSocket frame`);
      return;
    }

    const data = msg.messageData;
    if (!data) {
      return;
    }

    if (msg.messageType === 'subscriptionManagement') {
      const current = Array.isArray(data.currentSubscriptions) ? data.currentSubscriptions : [];
      const failed = Array.isArray(data.failedSubscriptions) ? data.failedSubscriptions : [];
      this.wsConfirmedPaths = new Set(current.map(String));
      this.options.logger.debug(
        `[${this.device.name}] WS subscriptions confirmed: [${current.join(', ')}]`
        + (failed.length ? ` | failed: [${failed.join(', ')}]` : ''),
      );
      return;
    }

    const path = msg.subscription ?? msg.path ?? '';
    const patch: Partial<DevialetState> = {};

    if (path.includes('soundControl/volume') && typeof data.volume === 'number') {
      const vol = clampVolume(data.volume);
      this.lastConfirmedVolume = vol;
      patch.volume = vol;
      patch.reachable = true;
    } else if (path.includes('/sources/current')) {
      this.extractSourcePatch(data as DevialetSourceStateResponse, patch);
      patch.reachable = true;
    } else {
      // Fallback: inspect payload fields even if firmware omitted/varied subscription path
      if (typeof data.volume === 'number') {
        const vol = clampVolume(data.volume);
        this.lastConfirmedVolume = vol;
        patch.volume = vol;
        patch.reachable = true;
      }
      if (typeof data.playingState === 'string' || typeof data.muteState === 'string') {
        this.extractSourcePatch(data as DevialetSourceStateResponse, patch);
        patch.reachable = true;
      }
    }

    if (Object.keys(patch).length > 0) {
      this.applyPatch(patch);
    }
  }

  private extractSourcePatch(source: DevialetSourceStateResponse, patch: Partial<DevialetState>): void {
    if (typeof source.playingState === 'string') {
      patch.playingState = source.playingState.toLowerCase();
      patch.isPlaying = patch.playingState === 'playing';
    }
    if (typeof source.muteState === 'string') {
      patch.isMuted = source.muteState.toLowerCase() === 'muted';
    }
    if (source.source?.type) {
      patch.sourceType = source.source.type;
    }
    if (source.metadata) {
      patch.trackTitle = source.metadata.title;
      patch.trackArtist = source.metadata.artist;
    }
    if (Array.isArray(source.availableOperations)) {
      patch.availableOperations = source.availableOperations.filter(
        (op): op is string => typeof op === 'string',
      );
    }
  }

  private applyPatch(patch: Partial<DevialetState>): void {
    const prev = this.state;
    const next: DevialetState = {
      ...prev,
      ...patch,
      lastUpdated: Date.now(),
    };

    const changed = (
      prev.reachable !== next.reachable
      || prev.isPlaying !== next.isPlaying
      || prev.playingState !== next.playingState
      || prev.isMuted !== next.isMuted
      || prev.volume !== next.volume
      || prev.sourceType !== next.sourceType
    );

    this.state = next;

    if (changed) {
      this.emit('stateChange', next, prev);
    }
  }
}
