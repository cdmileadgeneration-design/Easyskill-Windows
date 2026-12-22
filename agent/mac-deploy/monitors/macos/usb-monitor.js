'use strict';
const { execFile } = require('child_process');
const { promisify } = require('util');
const os = require('os');

const execFileAsync = promisify(execFile);

class UsbMonitor {
  constructor(agent) {
    this.agent = agent;
    this.knownVolumes = new Set();
    this.checkInterval = null;
  }

  async start() {
    console.log('[UsbMonitor] Starting...');

    await this.updateKnownVolumes();
    this.checkInterval = setInterval(() => this.checkForNewVolumes(), 10000);
  }

  async stop() {
    if (this.checkInterval) clearInterval(this.checkInterval);
    console.log('[UsbMonitor] Stopped');
  }

  async updateKnownVolumes() {
    try {
      const volumes = await this.getUsbVolumes();
      for (const volume of volumes) {
        this.knownVolumes.add(volume.volumeId);
      }
    } catch (e) {}
  }

  async getUsbVolumes() {
    try {
      // diskutil list -plist gives a structured list of all disks.
      const { stdout } = await execFileAsync('diskutil', ['list', '-plist']);
      const out = [];
      // Parse the plist XML directly - avoids a runtime dependency on the
      // `plist` npm package (which is not installed in this project).
      // We extract VolumeName, MountPoint, and device type from each disk entry.
      const diskBlocks = stdout.split(/<dict>/).slice(1);
      for (const block of diskBlocks) {
        const volumeName = this.plistValue(block, 'VolumeName');
        const mountPoint = this.plistValue(block, 'MountPoint');
        const deviceNode = this.plistValue(block, 'DeviceNode');
        const fsType = this.plistValue(block, 'FileSystemType') || this.plistValue(block, 'FileSystem');
        if (volumeName && mountPoint) {
          // Only track removable/human-readable filesystems
          if (fsType && /HFS|UFS|FAT|exFAT|APFS/i.test(fsType)) {
            out.push({
              name: volumeName,
              volumeId: mountPoint,
              deviceId: deviceNode || mountPoint
            });
          }
        }
      }
      return out;
    } catch (e) {
      return [];
    }
  }

  // Extract a <string> value following a given <key> in a plist XML block.
  plistValue(block, key) {
    const m = block.match(new RegExp(`<key>${key}</key>\\s*<string>([^<]*)</string>`));
    return m ? m[1] : '';
  }

  async checkForNewVolumes() {
    try {
      const currentVolumes = await this.getUsbVolumes();

      for (const volume of currentVolumes) {
        if (!this.knownVolumes.has(volume.volumeId)) {
          this.knownVolumes.add(volume.volumeId);

          this.agent.logEvent('usb_devices', {
            device_name: volume.name,
            device_id: volume.volumeId,
            event_type: 'connect',
            timestamp: new Date().toISOString()
          });

          console.log(`[UsbMonitor] USB device connected: ${volume.name}`);
        }
      }

      for (const deviceId of this.knownVolumes) {
        const stillConnected = currentVolumes.some(v => v.volumeId === deviceId);
        if (!stillConnected) {
          this.knownVolumes.delete(deviceId);

          this.agent.logEvent('usb_devices', {
            device_name: 'Unknown',
            device_id: deviceId,
            event_type: 'disconnect',
            timestamp: new Date().toISOString()
          });

          console.log(`[UsbMonitor] USB device disconnected: ${deviceId}`);
        }
      }
    } catch (e) {}
  }
}

module.exports = { UsbMonitor };
