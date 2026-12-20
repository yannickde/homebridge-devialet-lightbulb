import type { CharacteristicValue, PlatformAccessory, Service } from 'homebridge';
import { DevialetConnection } from './devialetConnection.js';
import type { DevialetAccessoryContext, DevialetLightbulbPlatform } from './platform.js';
import type { DevialetState, PowerControlMode } from './types.js';

export interface AccessoryRuntimeOptions {
  powerControlMode: PowerControlMode;
  useWebSocket: boolean;
  pollIntervalSeconds: number;
  volumeDebounceMs: number;
}

const BRIGHTNESS_COALESCE_WINDOW_MS = 250;

/**
 * Exposes a Devialet speaker/system as a HomeKit Lightbulb:
 *  - On:         true when playing (or playing & unmuted in mute mode), false otherwise
 *  - Brightness: current speaker volume (0–100)
 */
export class DevialetLightbulbAccessory {
  private readonly service: Service;
  public readonly connection: DevialetConnection;
  private lastBrightnessSetAt = 0;
  private lastBrightnessValue: number | null = null;
  private pendingOnTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(
    private readonly platform: DevialetLightbulbPlatform,
    public readonly accessory: PlatformAccessory<DevialetAccessoryContext>,
    private readonly options: AccessoryRuntimeOptions,
  ) {
    const device = accessory.context.device;

    const infoService = this.accessory.getService(this.platform.Service.AccessoryInformation);
    if (infoService) {
      infoService
        .setCharacteristic(this.platform.Characteristic.Manufacturer, 'Devialet')
        .setCharacteristic(this.platform.Characteristic.Model, device.model || 'Devialet Speaker')
        .setCharacteristic(this.platform.Characteristic.SerialNumber, device.serial || device.id)
        .setCharacteristic(this.platform.Characteristic.FirmwareRevision, device.firmware || '1.0.0');
    }

    this.service = this.accessory.getService(this.platform.Service.Lightbulb)
      || this.accessory.addService(this.platform.Service.Lightbulb, device.name);

    this.service.setCharacteristic(this.platform.Characteristic.Name, device.name);

    this.service
      .getCharacteristic(this.platform.Characteristic.On)
      .onGet(this.handleGetOn.bind(this))
      .onSet(this.handleSetOn.bind(this));

    this.service
      .getCharacteristic(this.platform.Characteristic.Brightness)
      .setProps({ minValue: 0, maxValue: 100, minStep: 1 })
      .onGet(this.handleGetBrightness.bind(this))
      .onSet(this.handleSetBrightness.bind(this));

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

  private computeIsOn(state: DevialetState): boolean {
    if (this.options.powerControlMode === 'mute') {
      return state.isPlaying && !state.isMuted;
    }
    return state.isPlaying;
  }

  private pushStateToHomeKit(state: DevialetState): void {
    const isOn = this.computeIsOn(state);
    const brightness = state.volume;

    this.platform.logger.debug(
      `[${this.accessory.displayName}] State -> on=${isOn} (playingState=${state.playingState}, muted=${state.isMuted}), `
      + `volume=${brightness}%, source=${state.sourceType ?? 'unknown'}, reachable=${state.reachable}`,
    );

    this.service.updateCharacteristic(this.platform.Characteristic.On, isOn);
    this.service.updateCharacteristic(this.platform.Characteristic.Brightness, brightness);
  }

  private handleGetOn(): CharacteristicValue {
    const isOn = this.computeIsOn(this.connection.state);
    this.platform.logger.debug(`[${this.accessory.displayName}] GET On -> ${isOn}`);
    return isOn;
  }

  private handleGetBrightness(): CharacteristicValue {
    const volume = this.connection.state.volume;
    this.platform.logger.debug(`[${this.accessory.displayName}] GET Brightness -> ${volume}`);
    return volume;
  }

  private async handleSetOn(value: CharacteristicValue): Promise<void> {
    const targetOn = Boolean(value);
    const name = this.accessory.displayName;
    const currentIsOn = this.computeIsOn(this.connection.state);

    // HomeKit often pairs Brightness changes with On=true (when adjusting a paused bulb)
    // or On=false (when dragging Brightness to 0). Defer briefly to avoid unwanted play/pause.
    if (this.pendingOnTimer) {
      clearTimeout(this.pendingOnTimer);
    }

    this.pendingOnTimer = setTimeout(() => {
      this.pendingOnTimer = null;
      const msSinceBrightness = Date.now() - this.lastBrightnessSetAt;
      const causedByBrightnessDrag = msSinceBrightness < BRIGHTNESS_COALESCE_WINDOW_MS
        && ((targetOn && !currentIsOn) || (!targetOn && this.lastBrightnessValue === 0));

      if (causedByBrightnessDrag) {
        this.platform.logger.debug(
          `[${name}] Ignoring paired On=${targetOn} triggered by Brightness=${this.lastBrightnessValue}% slider drag`,
        );
        this.service.updateCharacteristic(
          this.platform.Characteristic.On,
          this.computeIsOn(this.connection.state),
        );
        return;
      }

      void this.applyPowerToggle(targetOn);
    }, 80);
  }

  private async applyPowerToggle(targetOn: boolean): Promise<void> {
    const name = this.accessory.displayName;
    const mode = this.options.powerControlMode;

    if (mode === 'readOnly') {
      this.platform.logger.debug(`[${name}] Read-only mode: ignoring On=${targetOn} toggle`);
      this.service.updateCharacteristic(
        this.platform.Characteristic.On,
        this.computeIsOn(this.connection.state),
      );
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
      this.platform.logger.error(`[${name}] Failed to set On=${targetOn}: ${String(err)}`);
      this.service.updateCharacteristic(
        this.platform.Characteristic.On,
        this.computeIsOn(this.connection.state),
      );
    }
  }

  private async handleSetBrightness(value: CharacteristicValue): Promise<void> {
    const volume = Number(value);
    this.lastBrightnessSetAt = Date.now();
    this.lastBrightnessValue = volume;

    this.platform.logger.debug(`[${this.accessory.displayName}] SET Brightness (volume) -> ${volume}%`);

    this.connection.setVolumeDebounced(volume).catch((err: unknown) => {
      this.platform.logger.error(
        `[${this.accessory.displayName}] Failed to set volume to ${volume}%: ${String(err)}`,
      );
      // Revert slider back to last known hardware volume
      this.service.updateCharacteristic(
        this.platform.Characteristic.Brightness,
        this.connection.state.volume,
      );
    });
  }
}
