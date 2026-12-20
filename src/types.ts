export type PowerControlMode = 'playPause' | 'mute' | 'readOnly';
export type AccessoryType = 'lightbulb' | 'fan' | 'switch' | 'outlet';

export interface DevialetDeviceConfig {
  /** Stable unique identifier (prefers systemId for stereo pairs, else deviceId). */
  id: string;
  /** Display name shown in Apple Home. */
  name: string;
  /** IP address or hostname of the speaker (or stereo system leader). */
  host: string;
  /** HTTP/WS port, defaults to 80. */
  port?: number;
  model?: string;
  serial?: string;
  firmware?: string;
  systemId?: string;
  groupId?: string;
  systemName?: string;
  /** Optional per-device HomeKit accessory type override. */
  accessoryType?: AccessoryType | '';
  /** Optional per-device override for on/off behavior. */
  powerControlMode?: PowerControlMode | '';
}

export interface DevialetPlatformConfig {
  platform: string;
  name?: string;
  devices?: DevialetDeviceConfig[];
  accessoryType?: AccessoryType;
  powerControlMode?: PowerControlMode;
  useWebSocket?: boolean;
  pollIntervalSeconds?: number;
  volumeDebounceMs?: number;
  debug?: boolean;
}

export interface DevialetDeviceInfoResponse {
  deviceId?: string;
  deviceName?: string;
  model?: string;
  serial?: string;
  release?: {
    version?: string;
    buildType?: string;
  } | string;
  systemId?: string;
  groupId?: string;
  isSystemLeader?: boolean;
  role?: string;
  ip?: string;
}

export interface DevialetSystemInfoResponse {
  systemId?: string;
  systemName?: string;
  groupId?: string;
  devices?: Array<{
    deviceId?: string;
    deviceName?: string;
    model?: string;
    serial?: string;
    isSystemLeader?: boolean;
    role?: string;
  }>;
}

export interface DevialetSourceStateResponse {
  source?: {
    deviceId?: string;
    sourceId?: string;
    type?: string;
  };
  playingState?: string;
  muteState?: string;
  metadata?: {
    title?: string;
    artist?: string;
    album?: string;
    coverArtUrl?: string;
  };
  availableOperations?: string[];
}

export interface DevialetVolumeResponse {
  volume?: number;
}

export interface DevialetState {
  reachable: boolean;
  isPlaying: boolean;
  playingState: string;
  isMuted: boolean;
  volume: number;
  sourceType?: string;
  trackTitle?: string;
  trackArtist?: string;
  availableOperations: string[];
  lastUpdated: number;
}

export interface DiscoveredDevialetDevice {
  id: string;
  deviceId?: string;
  systemId?: string;
  groupId?: string;
  name: string;
  deviceName?: string;
  systemName?: string;
  host: string;
  port: number;
  model: string;
  serial?: string;
  firmware?: string;
  isSystemLeader?: boolean;
  role?: string;
  volume?: number;
  playingState?: string;
  isPlaying?: boolean;
  isMuted?: boolean;
  sourceType?: string;
  discoveredVia: 'mdns' | 'manual';
  memberDevices?: Array<{
    deviceId?: string;
    name: string;
    role?: string;
    host?: string;
  }>;
}

export interface DevialetLogger {
  info(message: string, ...args: unknown[]): void;
  warn(message: string, ...args: unknown[]): void;
  error(message: string, ...args: unknown[]): void;
  debug(message: string, ...args: unknown[]): void;
}
