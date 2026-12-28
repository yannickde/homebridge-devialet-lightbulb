# homebridge-devialet-lightbulb 

*100% vibe coded using Antigravity and Gemini Hydrogen*

A Homebridge plugin that discovers **Devialet Dione**, **Phantom I**, **Phantom II**, and **Mania** speakers on your local network and exposes each selected device (or stereo pair) in **Apple Home** as your choice of accessory type:

| Accessory Type | Power State (`playing`) | Volume Control (`0–100%`) | Tip |
| --- | --- | --- | --- |
| **Lightbulb** *(default)* | `On` | `Brightness` | Familiar tile + slider |
| **Fan** | `Active` | `RotationSpeed` | Volume slider without Siri's *"turn off the lights"* affecting your speaker |
| **Switch** | `On` | — | Simple on/off status or automation trigger |
| **Outlet** | `On` + `OutletInUse` | — | Appliance-style on/off status |

You can set a **default type** in Plugin Settings and override it **per speaker** in the setup UI. Existing cached accessories keep their HomeKit UUID and automatically switch services when you change the type and restart Homebridge.

## How It Communicates (Official Local API)

Devialet's `/ipcontrol/v1` API **is** the official local control API for DOS 2.14+ speakers. Instead of simple `curl` polling, this plugin uses the full local stack:

1. **Zero-config mDNS Discovery** (`_devialet-http._tcp.local.`) via `bonjour-service` to locate speakers automatically, enrich metadata (`deviceId`, `systemId`, `groupId`, `model`, `serial`, firmware), and collapse stereo pairs to their system leader.
2. **Real-Time WebSocket Push Notifications** (`ws://<host>/ipcontrol/v1/notifications`) using Devialet's `subscriptionManagement` protocol to subscribe to:
   - `/systems/current/sources/current/soundControl/volume`
   - `/groups/current/sources/current`
3. **Graceful HTTP Polling Fallback** (`GET /ipcontrol/v1/...`) with automatic WebSocket reconnection (exponential backoff + ping/pong keepalive).
4. **Auto IP Healing** via mDNS if a speaker's DHCP IP changes while Homebridge is running.
5. **Debounced Volume Updates** so dragging the HomeKit brightness/fan-speed slider smoothly updates volume without flooding the speaker.
6. **Smart HomeKit Slider Coalescing** — avoids accidentally starting playback when you drag the slider on a paused speaker, and avoids unwanted pausing when dragging volume to `0`.

## Setup & Installation

### Requirements

- Node.js `>= 18.20.4` (18, 20, 22, or 24)
- Homebridge `^1.8.0 || ^2.0.0`
- Devialet speaker(s) running **DOS 2.14 or newer** on the local network

### Install via Homebridge UI

Search for **`homebridge-devialet-lightbulb`** in **Homebridge UI → Plugins** and click **Install**.

### Local Development

```bash
cd "Devialet-Homebridge"
npm install
npm run build
npm link
```

Restart Homebridge after linking.

### Configure via the Setup UI

1. Open **Homebridge UI** → **Plugins** → **Devialet** → **Settings**.
2. The setup screen automatically scans your network via mDNS and lists every discovered Devialet speaker/stereo pair with its live status, current volume, model, source, and firmware.
3. Check the devices you want to add, customize their HomeKit names, choose **Expose As** (`Lightbulb`, `Fan`, `Switch`, or `Outlet`) and optional **On/Off Override**, then click **Save**.
4. *(Optional)* If a speaker is on another VLAN where mDNS isn't forwarded, enter its IP address (e.g. `192.168.2.25`) under **Add Device Manually** and click **Probe & Add**.

## Configuration Options

| Option | Default | Description |
| --- | --- | --- |
| `name` | `"Devialet"` | Platform name shown in Homebridge logs. |
| `devices` | `[]` | Selected Devialet devices (managed via the Setup UI). Each device supports optional `accessoryType` and `powerControlMode` overrides. |
| `accessoryType` | `"lightbulb"` | Default HomeKit accessory type: `lightbulb`, `fan`, `switch`, or `outlet`. |
| `powerControlMode` | `"playPause"` | Action when toggling the accessory in Apple Home: `playPause` (falls back to mute/unmute for non-pausable sources like Optical/HDMI), `mute`, or `readOnly`. |
| `useWebSocket` | `true` | Subscribe to `ws://<host>/ipcontrol/v1/notifications` for instant updates. |
| `pollIntervalSeconds` | `15` | Safety sync & polling fallback interval when WebSockets drop or are disabled. |
| `volumeDebounceMs` | `150` | Delay used to coalesce rapid volume slider changes into fewer HTTP requests. |
| `debug` | `false` | Enables verbose debug logging prefixed with `[DEBUG]`. |

## Example `config.json`

```json
{
  "platform": "DevialetLightbulb",
  "name": "Devialet",
  "accessoryType": "lightbulb",
  "powerControlMode": "playPause",
  "useWebSocket": true,
  "pollIntervalSeconds": 15,
  "volumeDebounceMs": 150,
  "debug": false,
  "devices": [
    {
      "id": "e6e97c6f-0ac8-5a35-b68d-52f70cef57af",
      "name": "Living Room Dione",
      "host": "192.168.2.25",
      "port": 80,
      "model": "Devialet Dione",
      "accessoryType": "fan"
    }
  ]
}
```
