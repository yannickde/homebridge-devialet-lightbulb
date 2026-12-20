import { HomebridgePluginUiServer, RequestError } from '@homebridge/plugin-ui-utils';
import {
  discoverDevialetDevices,
  parseHostAndPort,
  probeDevialetDevice,
} from '../dist/devialetDiscovery.js';

class DevialetUiServer extends HomebridgePluginUiServer {
  constructor() {
    super();

    this.onRequest('/discover', this.handleDiscover.bind(this));
    this.onRequest('/probe', this.handleProbe.bind(this));

    this.ready();
  }

  async handleDiscover(payload) {
    const timeoutMs = Number(payload?.timeoutMs) > 0
      ? Math.min(Number(payload.timeoutMs), 15000)
      : 4500;

    try {
      const devices = await discoverDevialetDevices(timeoutMs, console);
      return { devices };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new RequestError(`Discovery failed: ${message}`);
    }
  }

  async handleProbe(payload) {
    const rawHost = typeof payload?.host === 'string' ? payload.host : '';
    if (!rawHost.trim()) {
      throw new RequestError('Please enter a valid IP address or hostname.');
    }

    try {
      const { host, port } = parseHostAndPort(rawHost, Number(payload?.port) || 80);
      const device = await probeDevialetDevice(host, port, 'manual');
      return { device };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      throw new RequestError(message);
    }
  }
}

new DevialetUiServer();
