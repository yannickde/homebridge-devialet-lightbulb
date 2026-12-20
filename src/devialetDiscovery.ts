import { Bonjour, type Service } from 'bonjour-service';
import { DevialetApiClient, extractFirmwareVersion } from './devialetApi.js';
import {
  DEFAULT_DISCOVERY_TIMEOUT_MS,
  DEFAULT_PORT,
  MDNS_SERVICE_TYPE,
} from './settings.js';
import type {
  DevialetDeviceInfoResponse,
  DevialetLogger,
  DevialetSourceStateResponse,
  DevialetSystemInfoResponse,
  DiscoveredDevialetDevice,
} from './types.js';

function pickBestAddress(service: Service): string | undefined {
  const addresses = service.addresses ?? [];
  // Prefer IPv4 non-link-local addresses for maximum reliability across Node & Devialet DOS 2
  const ipv4 = addresses.find(
    (addr) => addr.includes('.') && !addr.startsWith('169.254.'),
  );
  if (ipv4) {
    return ipv4;
  }
  const anyIpv4 = addresses.find((addr) => addr.includes('.'));
  if (anyIpv4) {
    return anyIpv4;
  }
  if (service.host) {
    return service.host.replace(/\.$/, '');
  }
  return addresses[0];
}

export function parseHostAndPort(rawInput: string, defaultPort = DEFAULT_PORT): { host: string; port: number } {
  const trimmed = rawInput.trim();
  if (!trimmed) {
    throw new Error('Host or IP address cannot be empty.');
  }

  // Allow users to paste a full URL like http://192.168.2.25/ipcontrol/v1/...
  if (/^https?:\/\//i.test(trimmed)) {
    const url = new URL(trimmed);
    return {
      host: url.hostname,
      port: url.port ? Number(url.port) : defaultPort,
    };
  }

  // Handle host:port for IPv4 or hostnames (avoid splitting bare IPv6 addresses)
  const colonCount = (trimmed.match(/:/g) ?? []).length;
  if (colonCount === 1) {
    const [hostPart, portPart] = trimmed.split(':');
    const parsedPort = Number(portPart);
    if (hostPart && Number.isInteger(parsedPort) && parsedPort > 0 && parsedPort <= 65535) {
      return { host: hostPart, port: parsedPort };
    }
  }

  return { host: trimmed, port: defaultPort };
}

/**
 * Probes a specific Devialet speaker IP/hostname via the official IP Control v1 API
 * and enriches device, system, volume, and playback information.
 */
export async function probeDevialetDevice(
  host: string,
  port = DEFAULT_PORT,
  discoveredVia: 'mdns' | 'manual' = 'manual',
  fallbackName?: string,
  timeoutMs = 3500,
): Promise<DiscoveredDevialetDevice> {
  const client = new DevialetApiClient(host, port, timeoutMs);

  const [deviceRes, systemRes, sourceRes, volumeRes] = await Promise.allSettled([
    client.getCurrentDevice(),
    client.getCurrentSystem(),
    client.getCurrentSourceState(),
    client.getVolume(),
  ]);

  if (
    deviceRes.status === 'rejected'
    && systemRes.status === 'rejected'
    && sourceRes.status === 'rejected'
    && volumeRes.status === 'rejected'
  ) {
    throw new Error(
      `Could not reach Devialet IP Control API at ${host}:${port}. `
      + `Verify the speaker is awake, on the same network, and running DOS 2.14 or newer.`,
    );
  }

  const deviceInfo: DevialetDeviceInfoResponse = deviceRes.status === 'fulfilled' ? deviceRes.value : {};
  const systemInfo: DevialetSystemInfoResponse = systemRes.status === 'fulfilled' ? systemRes.value : {};
  const sourceInfo: DevialetSourceStateResponse = sourceRes.status === 'fulfilled' ? sourceRes.value : {};
  const volume = volumeRes.status === 'fulfilled' ? volumeRes.value : undefined;

  const deviceId = deviceInfo.deviceId;
  const systemId = systemInfo.systemId ?? deviceInfo.systemId;
  const groupId = systemInfo.groupId ?? deviceInfo.groupId;
  const systemName = systemInfo.systemName?.trim() || undefined;
  const deviceName = deviceInfo.deviceName?.trim() || undefined;

  // Prefer systemId so stereo pairs map to a single stable HomeKit accessory
  const id = systemId ?? deviceId ?? `${host}:${port}`;
  const displayName = systemName ?? deviceName ?? fallbackName ?? `Devialet (${host})`;
  const playingState = sourceInfo.playingState?.toLowerCase();
  const isPlaying = playingState === 'playing';
  const isMuted = sourceInfo.muteState?.toLowerCase() === 'muted';

  return {
    id,
    deviceId,
    systemId,
    groupId,
    name: displayName,
    deviceName,
    systemName,
    host,
    port,
    model: deviceInfo.model ?? 'Devialet Speaker',
    serial: deviceInfo.serial,
    firmware: extractFirmwareVersion(deviceInfo.release),
    isSystemLeader: deviceInfo.isSystemLeader,
    role: deviceInfo.role,
    volume,
    playingState,
    isPlaying,
    isMuted,
    sourceType: sourceInfo.source?.type,
    discoveredVia,
  };
}

/**
 * Discovers Devialet devices on the local network using mDNS (_devialet-http._tcp),
 * probes each speaker's /ipcontrol/v1 API, and collapses stereo pairs into a single
 * entry preferring the system leader.
 */
export async function discoverDevialetDevices(
  timeoutMs = DEFAULT_DISCOVERY_TIMEOUT_MS,
  logger?: DevialetLogger,
): Promise<DiscoveredDevialetDevice[]> {
  const candidates = new Map<string, { host: string; port: number; name?: string }>();

  await new Promise<void>((resolve) => {
    let settled = false;
    const bonjour = new Bonjour({}, (err: unknown) => {
      logger?.debug?.(`Bonjour socket notice: ${err instanceof Error ? err.message : String(err)}`);
    });

    const browser = bonjour.find({ type: MDNS_SERVICE_TYPE }, (service: Service) => {
      const host = pickBestAddress(service);
      if (!host) {
        return;
      }
      const port = service.port || DEFAULT_PORT;
      const key = `${host}:${port}`;
      if (!candidates.has(key)) {
        candidates.set(key, {
          host,
          port,
          name: service.name || undefined,
        });
        logger?.debug?.(`mDNS discovered Devialet candidate: ${service.name} (${host}:${port})`);
      }
    });

    const finish = () => {
      if (settled) {
        return;
      }
      settled = true;
      try {
        browser.stop();
      } catch {
        // Ignore shutdown errors
      }
      try {
        bonjour.destroy();
      } catch {
        // Ignore shutdown errors
      }
      resolve();
    };

    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
  });

  if (candidates.size === 0) {
    return [];
  }

  const probeResults = await Promise.allSettled(
    Array.from(candidates.values()).map((c) => probeDevialetDevice(c.host, c.port, 'mdns', c.name)),
  );

  // Deduplicate stereo/multi-speaker systems by id (systemId when present), preferring system leader
  const grouped = new Map<string, DiscoveredDevialetDevice>();

  for (const result of probeResults) {
    if (result.status !== 'fulfilled') {
      logger?.debug?.(`Failed to probe mDNS candidate: ${String(result.reason)}`);
      continue;
    }

    const device = result.value;
    const existing = grouped.get(device.id);

    if (!existing) {
      device.memberDevices = [
        {
          deviceId: device.deviceId,
          name: device.deviceName ?? device.name,
          role: device.role,
          host: device.host,
        },
      ];
      grouped.set(device.id, device);
      continue;
    }

    const members = existing.memberDevices ?? [];
    members.push({
      deviceId: device.deviceId,
      name: device.deviceName ?? device.name,
      role: device.role,
      host: device.host,
    });

    // Replace existing representative if this candidate is the system leader
    if (device.isSystemLeader === true && existing.isSystemLeader !== true) {
      device.memberDevices = members;
      grouped.set(device.id, device);
    } else {
      existing.memberDevices = members;
    }
  }

  return Array.from(grouped.values()).sort((a, b) => a.name.localeCompare(b.name));
}
