import {
  DEFAULT_PORT,
  DEFAULT_REQUEST_TIMEOUT_MS,
  IPCONTROL_BASE_PATH,
} from './settings.js';
import type {
  DevialetDeviceInfoResponse,
  DevialetSourceStateResponse,
  DevialetSystemInfoResponse,
  DevialetVolumeResponse,
} from './types.js';

export class DevialetApiError extends Error {
  constructor(
    message: string,
    public readonly statusCode?: number,
    public readonly path?: string,
  ) {
    super(message);
    this.name = 'DevialetApiError';
  }
}

export function extractFirmwareVersion(release?: DevialetDeviceInfoResponse['release']): string | undefined {
  if (!release) {
    return undefined;
  }
  if (typeof release === 'string') {
    return release;
  }
  return release.version;
}

export function clampVolume(volume: number): number {
  if (!Number.isFinite(volume)) {
    return 0;
  }
  return Math.max(0, Math.min(100, Math.round(volume)));
}

/**
 * HTTP REST client for Devialet's official local IP Control API (/ipcontrol/v1)
 * supported by DOS 2.14+ devices (Dione, Phantom I, Phantom II, Mania).
 */
export class DevialetApiClient {
  public readonly host: string;
  public readonly port: number;
  private readonly timeoutMs: number;

  constructor(host: string, port = DEFAULT_PORT, timeoutMs = DEFAULT_REQUEST_TIMEOUT_MS) {
    this.host = host.trim();
    this.port = port;
    this.timeoutMs = timeoutMs;
  }

  public get baseUrl(): string {
    const formattedHost = this.host.includes(':') && !this.host.startsWith('[')
      ? `[${this.host}]`
      : this.host;
    return `http://${formattedHost}:${this.port}${IPCONTROL_BASE_PATH}`;
  }

  public get notificationsWsUrl(): string {
    const formattedHost = this.host.includes(':') && !this.host.startsWith('[')
      ? `[${this.host}]`
      : this.host;
    return `ws://${formattedHost}:${this.port}${IPCONTROL_BASE_PATH}/notifications`;
  }

  private async request<T>(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<T> {
    const url = `${this.baseUrl}${path}`;
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    const init: RequestInit = {
      method,
      headers,
      signal: AbortSignal.timeout(this.timeoutMs),
    };

    if (method === 'POST') {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body ?? {});
    }

    let response: Response;
    try {
      response = await fetch(url, init);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new DevialetApiError(`Network error calling ${method} ${path} on ${this.host}: ${message}`, undefined, path);
    }

    if (!response.ok) {
      let detail = '';
      try {
        detail = (await response.text()).slice(0, 200);
      } catch {
        // Ignore body read failures on error responses
      }
      throw new DevialetApiError(
        `HTTP ${response.status} from ${method} ${path} on ${this.host}${detail ? `: ${detail}` : ''}`,
        response.status,
        path,
      );
    }

    const contentLength = response.headers.get('content-length');
    if (response.status === 204 || contentLength === '0') {
      return {} as T;
    }

    const text = await response.text();
    if (!text.trim()) {
      return {} as T;
    }

    try {
      return JSON.parse(text) as T;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new DevialetApiError(`Invalid JSON from ${path} on ${this.host}: ${message}`, response.status, path);
    }
  }

  async getCurrentDevice(): Promise<DevialetDeviceInfoResponse> {
    return this.request<DevialetDeviceInfoResponse>('GET', '/devices/current');
  }

  async getCurrentSystem(): Promise<DevialetSystemInfoResponse> {
    return this.request<DevialetSystemInfoResponse>('GET', '/systems/current');
  }

  async getCurrentSourceState(): Promise<DevialetSourceStateResponse> {
    return this.request<DevialetSourceStateResponse>('GET', '/groups/current/sources/current');
  }

  async getVolume(): Promise<number> {
    const res = await this.request<DevialetVolumeResponse>(
      'GET',
      '/systems/current/sources/current/soundControl/volume',
    );
    return clampVolume(typeof res.volume === 'number' ? res.volume : 0);
  }

  async setVolume(volume: number): Promise<number> {
    const clamped = clampVolume(volume);
    await this.request<Record<string, unknown>>(
      'POST',
      '/systems/current/sources/current/soundControl/volume',
      { volume: clamped },
    );
    return clamped;
  }

  async play(): Promise<void> {
    await this.request<Record<string, unknown>>(
      'POST',
      '/groups/current/sources/current/playback/play',
      {},
    );
  }

  async pause(): Promise<void> {
    await this.request<Record<string, unknown>>(
      'POST',
      '/groups/current/sources/current/playback/pause',
      {},
    );
  }

  async mute(): Promise<void> {
    try {
      await this.request<Record<string, unknown>>(
        'POST',
        '/groups/current/sources/current/playback/mute',
        {},
      );
    } catch (err) {
      if (err instanceof DevialetApiError && err.statusCode === 404) {
        await this.request<Record<string, unknown>>(
          'POST',
          '/systems/current/sources/current/soundControl/mute',
          {},
        );
        return;
      }
      throw err;
    }
  }

  async unmute(): Promise<void> {
    try {
      await this.request<Record<string, unknown>>(
        'POST',
        '/groups/current/sources/current/playback/unmute',
        {},
      );
    } catch (err) {
      if (err instanceof DevialetApiError && err.statusCode === 404) {
        await this.request<Record<string, unknown>>(
          'POST',
          '/systems/current/sources/current/soundControl/unmute',
          {},
        );
        return;
      }
      throw err;
    }
  }
}
