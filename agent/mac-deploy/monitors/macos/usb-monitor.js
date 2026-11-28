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
      const plist = require('plist');
      const disks = plist.parse(stdout);
      const out = [];
      for (const disk of disks.Disks || []) {
        if (disk.VolumeName && disk.MountPoint && disk.FileSystemProfile) {
          const type = disk.FileSystemProfile.attribute || '';
          if (type === 'Apple_HFS' || type === 'Apple_UFS' || type === 'MS-DOS_FAT' || type === 'EXFAT') {
            out.push({
              name: disk.VolumeName,
              volumeId: disk.MountPoint,
              deviceId: disk.DeviceNode || ''
            });
          }
        }
      }
      return out;
    } catch (e) {
      return [];
    }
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
