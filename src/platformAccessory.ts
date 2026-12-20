import type { CharacteristicValue, PlatformAccessory, Service, WithUUID } from 'homebridge';
import { DevialetConnection } from './devialetConnection.js';
import type { DevialetAccessoryContext, DevialetLightbulbPlatform } from './platform.js';
import type { AccessoryType, DevialetState, PowerControlMode } from './types.js';

export interface AccessoryRuntimeOptions {
  accessoryType: AccessoryType;
  powerControlMode: PowerControlMode;
  useWebSocket: boolean;
  pollIntervalSeconds: number;
  volumeDebounceMs: number;
}

const LEVEL_COALESCE_WINDOW_MS = 250;

const ACCESSORY_TYPE_LABELS: Record<AccessoryType, string> = {
  lightbulb: 'Lightbulb',
  fan: 'Fan',
  switch: 'Switch',
  outlet: 'Outlet',
};

/**
 * Exposes a Devialet speaker/system as a configurable HomeKit accessory:
 *  - lightbulb: On (playing) + Brightness (volume 0–100%)
 *  - fan:       Active (playing) + RotationSpeed (volume 0–100%)
 *  - switch:    On (playing)
 *  - outlet:    On (playing) + OutletInUse (playing)
 */
export class DevialetLightbulbAccessory {
  private readonly service: Service;
  private readonly accessoryType: AccessoryType;
  private readonly hasLevelControl: boolean;
  private readonly usesActiveCharacteristic: boolean;
  public readonly connection: DevialetConnection;
  private lastLevelSetAt = 0;
  private lastLevelValue: number | null = null;
  private pendingOnTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly platform: DevialetLightbulbPlatform,
    public readonly accessory: PlatformAccessory<DevialetAccessoryContext>,
    private readonly options: AccessoryRuntimeOptions,
  ) {
    const device = accessory.context.device;
    this.accessoryType = this.normalizeAccessoryType(options.accessoryType);
    this.hasLevelControl = this.accessoryType === 'lightbulb' || this.accessoryType === 'fan';
    this.usesActiveCharacteristic = this.accessoryType === 'fan';

    const infoService = this.accessory.getService(this.platform.Service.AccessoryInformation);
    if (infoService) {
      infoService
        .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Devialet')
        .setCharacteristic(this.platform.Characteristic.Model, device.model || 'Devialet Speaker')
        .setCharacteristic(this.platform.Characteristic.SerialNumber, device.serial || device.id)
        .setCharacteristic(this.platform.Characteristic.FirmwareRevision, device.firmware || '1.0.0');
    }

    const targetServiceClass = this.getServiceClass(this.accessoryType);
    this.removeStaleServices(targetServiceClass, device.name);

    this.service = this.getOrCreateService(this.accessoryType, device.name);

    this.service.setCharacteristic(this.platform.Characteristic.Name, device.name);

    // Wire power / active characteristic
    const powerCharacteristic = this.usesActiveCharacteristic
      ? this.service.getCharacteristic(this.platform.Characteristic.Active)
      : this.service.getCharacteristic(this.platform.Characteristic.On);

    powerCharacteristic
      .onGet(this.handleGetPower.bind(this))
      .onSet(this.handleSetPower.bind(this));

    // Wire optional level / volume characteristic (lightbulb Brightness or fan RotationSpeed)
    if (this.accessoryType === 'lightbulb') {
      this.service
        .getCharacteristic(this.platform.Characteristic.Brightness)
        .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
        .onGet(this.handleGetLevel.bind(this))
        .onSet(this.handleSetLevel.bind(this));
    } else if (this.accessoryType === 'fan') {
      this.service
        .getCharacteristic(this.platform.Characteristic.RotationSpeed)
        .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
        .onGet(this.handleGetLevel.bind(this))
        .onSet(this.handleSetLevel.bind(this));
    } else if (this.accessoryType === 'outlet') {
      this.service
        .getCharacteristic(this.platform.Characteristic.OutletInUse)
        .onGet(this.handleGetOutletInUse.bind(this));
    }

    this.connection = new DevialetConnection(device, {
      useWebSocket: options.useWebSocket,
      pollIntervalSeconds: options.pollIntervalSeconds,
      volumeDebounceMs: options.volumeDebounceMs,
      logger: this.platform.logger,
    });

    this.connection.on('stateChange', (state: DevialetState) => {
      this.pushStateToHomeKit(state);
    });

    this.connection.start();
  }

  public stop(): void {
    if (this.pendingOnTimer) {
      clearTimeout(this.pendingOnTimer);
      this.pendingOnTimer = null;
    }
    this.connection.stop();
  }

  private normalizeAccessoryType(value?: string): AccessoryType {
    if (value === 'fan' || value === 'switch' || value === 'outlet' || value === 'lightbulb') {
      return value;
    }
    return 'lightbulb';
  }

  private getServiceClass(type: AccessoryType): WithUUID<typeof Service> {
    switch (type) {
      case 'fan':
        return this.platform.Service.Fanv2;
      case 'switch':
        return this.platform.Service.Switch;
      case 'outlet':
        return this.platform.Service.Outlet;
      case 'lightbulb':
      default:
        return this.platform.Service.Lightbulb;
    }
  }

  private getOrCreateService(type: AccessoryType, displayName: string): Service {
    switch (type) {
      case 'fan':
        return this.accessory.getService(this.platform.Service.Fanv2)
          || this.accessory.addService(this.platform.Service.Fanv2, displayName);
      case 'switch':
        return this.accessory.getService(this.platform.Service.Switch)
          || this.accessory.addService(this.platform.Service.Switch, displayName);
      case 'outlet':
        return this.accessory.getService(this.platform.Service.Outlet)
          || this.accessory.addService(this.platform.Service.Outlet, displayName);
      case 'lightbulb':
      default:
        return this.accessory.getService(this.platform.Service.Lightbulb)
          || this.accessory.addService(this.platform.Service.Lightbulb, displayName);
    }
  }

  private removeStaleServices(targetServiceClass: WithUUID<typeof Service>, deviceName: string): void {
    const managedServices: Array<{ type: AccessoryType; serviceClass: WithUUID<typeof Service> }> = [
      { type: 'lightbulb', serviceClass: this.platform.Service.Lightbulb },
      { type: 'fan', serviceClass: this.platform.Service.Fanv2 },
      { type: 'switch', serviceClass: this.platform.Service.Switch },
      { type: 'outlet', serviceClass: this.platform.Service.Outlet },
    ];

    for (const candidate of managedServices) {
      if (candidate.serviceClass.UUID === targetServiceClass.UUID) {
        continue;
      }
      const existing = this.accessory.getService(candidate.serviceClass);
      if (existing) {
        this.platform.logger.info(
          `[${deviceName}] Switching HomeKit service type from ${ACCESSORY_TYPE_LABELS[candidate.type]} to ${ACCESSORY_TYPE_LABELS[this.accessoryType]}`,
        );
        this.accessory.removeService(existing);
      }
    }
  }

  private computeIsOn(state: DevialetState): boolean {
    if (this.options.powerControlMode === 'mute') {
      return state.isPlaying && !state.isMuted;
    }
    return state.isPlaying;
  }

  private toPowerCharacteristicValue(isOn: boolean): CharacteristicValue {
    if (this.usesActiveCharacteristic) {
      return isOn
        ? this.platform.Characteristic.Active.ACTIVE
        : this.platform.Characteristic.Active.INACTIVE;
    }
    return isOn;
  }

  private updatePowerCharacteristic(isOn: boolean): void {
    const value = this.toPowerCharacteristicValue(isOn);
    if (this.usesActiveCharacteristic) {
      this.service.updateCharacteristic(this.platform.Characteristic.Active, value);
    } else {
      this.service.updateCharacteristic(this.platform.Characteristic.On, value);
    }

    if (this.accessoryType === 'outlet') {
      this.service.updateCharacteristic(this.platform.Characteristic.OutletInUse, isOn);
    }
  }

  private updateLevelCharacteristic(volume: number): void {
    if (this.accessoryType === 'lightbulb') {
      this.service.updateCharacteristic(this.platform.Characteristic.Brightness, volume);
    } else if (this.accessoryType === 'fan') {
      this.service.updateCharacteristic(this.platform.Characteristic.RotationSpeed, volume);
    }
  }

  private pushStateToHomeKit(state: DevialetState): void {
    const isOn = this.computeIsOn(state);
    const volume = state.volume;

    this.platform.logger.debug(
      `[${this.accessory.displayName}] (${this.accessoryType}) State -> on=${isOn} (playingState=${state.playingState}, muted=${state.isMuted}), `
      + `volume=${volume}%, source=${state.sourceType ?? 'unknown'}, reachable=${state.reachable}`,
    );

    this.updatePowerCharacteristic(isOn);
    this.updateLevelCharacteristic(volume);
  }

  private handleGetPower(): CharacteristicValue {
    const isOn = this.computeIsOn(this.connection.state);
    const label = this.usesActiveCharacteristic ? 'Active' : 'On';
    this.platform.logger.debug(`[${this.accessory.displayName}] GET ${label} -> ${isOn}`);
    return this.toPowerCharacteristicValue(isOn);
  }

  private handleGetOutletInUse(): CharacteristicValue {
    return this.computeIsOn(this.connection.state);
  }

  private handleGetLevel(): CharacteristicValue {
    const volume = this.connection.state.volume;
    const label = this.accessoryType === 'fan' ? 'RotationSpeed' : 'Brightness';
    this.platform.logger.debug(`[${this.accessory.displayName}] GET ${label} -> ${volume}`);
    return volume;
  }

  private async handleSetPower(value: CharacteristicValue): Promise<void> {
    const targetOn = this.usesActiveCharacteristic
      ? Number(value) === this.platform.Characteristic.Active.ACTIVE
      : Boolean(value);
    const name = this.accessory.displayName;
    const currentIsOn = this.computeIsOn(this.connection.state);

    if (!this.hasLevelControl) {
      await this.applyPowerToggle(targetOn);
      return;
    }

    // HomeKit often pairs level changes (Brightness / RotationSpeed) with On/Active=true
    // (when adjusting a paused accessory) or false (when dragging level to 0).
    // Defer briefly to avoid unwanted play/pause.
    if (this.pendingOnTimer) {
      clearTimeout(this.pendingOnTimer);
    }

    this.pendingOnTimer = setTimeout(() => {
      this.pendingOnTimer = null;
      const msSinceLevel = Date.now() - this.lastLevelSetAt;
      const causedByLevelDrag = msSinceLevel < LEVEL_COALESCE_WINDOW_MS
        && ((targetOn && !currentIsOn) || (!targetOn && this.lastLevelValue === 0));

      if (causedByLevelDrag) {
        const levelLabel = this.accessoryType === 'fan' ? 'RotationSpeed' : 'Brightness';
        this.platform.logger.debug(
          `[${name}] Ignoring paired On/Active=${targetOn} triggered by ${levelLabel}=${this.lastLevelValue}% slider drag`,
        );
        this.updatePowerCharacteristic(this.computeIsOn(this.connection.state));
        return;
      }

      void this.applyPowerToggle(targetOn);
    }, 80);
  }

  private async applyPowerToggle(targetOn: boolean): Promise<void> {
    const name = this.accessory.displayName;
    const mode = this.options.powerControlMode;

    if (mode === 'readOnly') {
      this.platform.logger.debug(`[${name}] Read-only mode: ignoring power=${targetOn} toggle`);
      this.updatePowerCharacteristic(this.computeIsOn(this.connection.state));
      return;
    }

    try {
      if (mode === 'mute') {
        if (targetOn) {
          this.platform.logger.info(`[${name}] Unmuting speaker`);
          await this.connection.unmute();
        } else {
          this.platform.logger.info(`[${name}] Muting speaker`);
          await this.connection.mute();
        }
        return;
      }

      // Default: playPause, with graceful fallback to mute/unmute for non-pausable sources (e.g. Optical/HDMI)
      if (targetOn) {
        if (this.connection.supportsOperation('play')) {
          this.platform.logger.info(`[${name}] Starting playback`);
          await this.connection.play();
        } else {
          this.platform.logger.info(`[${name}] Source does not support play; unmuting instead`);
          await this.connection.unmute();
        }
      } else if (this.connection.supportsOperation('pause')) {
        this.platform.logger.info(`[${name}] Pausing playback`);
        await this.connection.pause();
      } else {
        this.platform.logger.info(`[${name}] Source does not support pause; muting instead`);
        await this.connection.mute();
      }
    } catch (err) {
      this.platform.logger.error(`[${name}] Failed to set power=${targetOn}: ${String(err)}`);
      this.updatePowerCharacteristic(this.computeIsOn(this.connection.state));
    }
  }

  private async handleSetLevel(value: CharacteristicValue): Promise<void> {
    const volume = Number(value);
    this.lastLevelSetAt = Date.now();
    this.lastLevelValue = volume;

    const label = this.accessoryType === 'fan' ? 'RotationSpeed' : 'Brightness';
    this.platform.logger.debug(`[${this.accessory.displayName}] SET ${label} (volume) -> ${volume}%`);

    this.connection.setVolumeDebounced(volume).catch((err: unknown) => {
      this.platform.logger.error(
        `[${this.accessory.displayName}] Failed to set volume to ${volume}%: ${String(err)}`,
      );
      // Revert slider back to last known hardware volume
      this.updateLevelCharacteristic(this.connection.state.volume);
    });
  }
}
