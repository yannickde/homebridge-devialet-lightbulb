import type {
  API,
  Characteristic,
  DynamicPlatformPlugin,
  Logging,
  PlatformAccessory,
  PlatformConfig,
  Service,
} from 'homebridge';
import { discoverDevialetDevices } from './devialetDiscovery.js';
import {
  DEFAULT_POLL_INTERVAL_SECONDS,
  DEFAULT_VOLUME_DEBOUNCE_MS,
  PLATFORM_NAME,
  PLUGIN_NAME,
} from './settings.js';
import { DevialetLightbulbAccessory } from './platformAccessory.js';
import type {
  DevialetDeviceConfig,
  DevialetLogger,
  DevialetPlatformConfig,
} from './types.js';

export interface DevialetAccessoryContext {
  device: DevialetDeviceConfig;
}

const IP_HEAL_INTERVAL_MS = 5 * 60 * 1000;

export class DevialetLightbulbPlatform implements DynamicPlatformPlugin {
  public readonly Service: typeof Service;
  public readonly Characteristic: typeof Characteristic;
  public readonly logger: DevialetLogger;
  public readonly pluginConfig: DevialetPlatformConfig;

  private readonly cachedAccessories = new Map<string, PlatformAccessory<DevialetAccessoryContext>>();
  private readonly activeHandlers = new Map<string, DevialetLightbulbAccessory>();
  private ipHealTimer: ReturnType<typeof setInterval> | null = null;
  private ipHealRunning = false;

  constructor(
    public readonly log: Logging,
    config: PlatformConfig,
    public readonly api: API,
  ) {
    this.Service = api.hap.Service;
    this.Characteristic = api.hap.Characteristic;
    this.pluginConfig = config as unknown as DevialetPlatformConfig;

    this.logger = {
      info: (msg, ...args) => this.log.info(msg, ...args),
      warn: (msg, ...args) => this.log.warn(msg, ...args),
      error: (msg, ...args) => this.log.error(msg, ...args),
      debug: (msg, ...args) => {
        if (this.pluginConfig.debug) {
          this.log.info(`[DEBUG] ${msg}`, ...args);
        } else {
          this.log.debug(msg, ...args);
        }
      },
    };

    this.api.on('didFinishLaunching', () => {
      this.syncDevices();
    });

    this.api.on('shutdown', () => {
      this.shutdown();
    });
  }

  public configureAccessory(accessory: PlatformAccessory<DevialetAccessoryContext>): void {
    this.logger.info(`Loading accessory from cache: ${accessory.displayName}`);
    this.cachedAccessories.set(accessory.UUID, accessory);
  }

  private syncDevices(): void {
    const devices = (this.pluginConfig.devices ?? []).filter(
      (d) => d && typeof d.id === 'string' && d.id.trim() && typeof d.host === 'string' && d.host.trim(),
    );

    if (devices.length === 0) {
      this.logger.warn(
        'No Devialet devices configured yet. Open the plugin settings in Homebridge UI to discover and select your speakers.',
      );
    }

    const activeUuids = new Set<string>();
    const defaultAccessoryType = this.pluginConfig.accessoryType ?? 'lightbulb';
    const defaultPowerMode = this.pluginConfig.powerControlMode ?? 'playPause';
    const useWebSocket = this.pluginConfig.useWebSocket !== false;
    const pollIntervalSeconds = this.pluginConfig.pollIntervalSeconds ?? DEFAULT_POLL_INTERVAL_SECONDS;
    const volumeDebounceMs = this.pluginConfig.volumeDebounceMs ?? DEFAULT_VOLUME_DEBOUNCE_MS;

    for (const device of devices) {
      const uuid = this.api.hap.uuid.generate(`devialet:${device.id}`);
      activeUuids.add(uuid);

      const accessoryType = device.accessoryType || defaultAccessoryType;
      const powerControlMode = device.powerControlMode || defaultPowerMode;
      const existing = this.cachedAccessories.get(uuid);

      if (existing) {
        this.logger.info(`Restoring Devialet ${accessoryType}: ${device.name} (${device.host})`);
        existing.displayName = device.name;
        existing.context.device = device;
        this.api.updatePlatformAccessories([existing]);

        const handler = new DevialetLightbulbAccessory(this, existing, {
          accessoryType,
          powerControlMode,
          useWebSocket,
          pollIntervalSeconds,
          volumeDebounceMs,
        });
        this.activeHandlers.set(uuid, handler);
      } else {
        this.logger.info(`Adding new Devialet ${accessoryType}: ${device.name} (${device.host})`);
        const accessory = new this.api.platformAccessory<DevialetAccessoryContext>(device.name, uuid);
        accessory.context.device = device;

        const handler = new DevialetLightbulbAccessory(this, accessory, {
          accessoryType,
          powerControlMode,
          useWebSocket,
          pollIntervalSeconds,
          volumeDebounceMs,
        });
        this.activeHandlers.set(uuid, handler);
        this.cachedAccessories.set(uuid, accessory);

        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [accessory]);
      }
    }

    // Remove stale cached accessories that were deselected in config
    const toRemove: PlatformAccessory<DevialetAccessoryContext>[] = [];
    for (const [uuid, accessory] of this.cachedAccessories.entries()) {
      if (!activeUuids.has(uuid)) {
        this.logger.info(`Removing unselected Devialet accessory: ${accessory.displayName}`);
        this.activeHandlers.get(uuid)?.stop();
        this.activeHandlers.delete(uuid);
        this.cachedAccessories.delete(uuid);
        toRemove.push(accessory);
      }
    }

    if (toRemove.length > 0) {
      this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, toRemove);
    }

    if (this.activeHandlers.size > 0) {
      this.startIpHealLoop();
    }
  }

  /**
   * Periodically runs mDNS discovery only if at least one configured speaker is
   * currently unreachable, updating its IP automatically if DHCP changed it.
   */
  private startIpHealLoop(): void {
    this.ipHealTimer = setInterval(() => {
      const hasUnreachable = Array.from(this.activeHandlers.values()).some(
        (handler) => !handler.connection.state.reachable,
      );
      if (hasUnreachable) {
        void this.healUnreachableHosts();
      }
    }, IP_HEAL_INTERVAL_MS);
    this.ipHealTimer.unref?.();
  }

  private async healUnreachableHosts(): Promise<void> {
    if (this.ipHealRunning) {
      return;
    }
    this.ipHealRunning = true;
    try {
      this.logger.debug('Running background mDNS scan to check for changed speaker IP addresses...');
      const discovered = await discoverDevialetDevices(4000, this.logger);
      if (discovered.length === 0) {
        return;
      }

      for (const handler of this.activeHandlers.values()) {
        if (handler.connection.state.reachable) {
          continue;
        }
        const cfg = handler.accessory.context.device;
        const match = discovered.find(
          (d) => d.id === cfg.id
            || (cfg.systemId && d.systemId === cfg.systemId)
            || (cfg.serial && d.serial === cfg.serial),
        );
        if (match && match.host !== handler.connection.host) {
          this.logger.info(
            `Auto-healed IP for "${cfg.name}" via mDNS: ${handler.connection.host} -> ${match.host}`,
          );
          cfg.host = match.host;
          cfg.port = match.port;
          handler.connection.updateHost(match.host, match.port);
          this.api.updatePlatformAccessories([handler.accessory]);
        }
      }
    } catch (err) {
      this.logger.debug(`Background mDNS IP-heal failed: ${String(err)}`);
    } finally {
      this.ipHealRunning = false;
    }
  }

  private shutdown(): void {
    if (this.ipHealTimer) {
      clearInterval(this.ipHealTimer);
      this.ipHealTimer = null;
    }
    for (const handler of this.activeHandlers.values()) {
      handler.stop();
    }
    this.activeHandlers.clear();
  }
}
