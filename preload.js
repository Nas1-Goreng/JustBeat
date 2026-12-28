'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('desktop', {
  minimize: () => ipcRenderer.send('win:minimize'),
  maximize: () => ipcRenderer.send('win:maximize'),
  close: () => ipcRenderer.send('win:close'),
  isMaximized: () => ipcRenderer.invoke('win:isMaximized'),
  isFullScreen: () => ipcRenderer.invoke('win:isFullScreen'),
  chooseFolder: () => ipcRenderer.invoke('dialog:chooseFolder'),
  openPath: (target) => ipcRenderer.invoke('shell:openPath', target),
  openExternal: (url) => ipcRenderer.invoke('shell:openExternal', url),
  getVersion: () => ipcRenderer.invoke('app:get-version'),
  version: () => ipcRenderer.invoke('app:version'),
  exportData: () => ipcRenderer.invoke('app:export-data'),
  importData: () => ipcRenderer.invoke('app:import-data'),
  updateState: () => ipcRenderer.invoke('updates:state'),
  checkForUpdates: () => ipcRenderer.invoke('updates:check'),
  startUpdateDownload: () => ipcRenderer.invoke('app:start-update-download'),
  installUpdate: () => ipcRenderer.invoke('app:install-update'),
  onUpdateEvent: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('updates:event', listener);
    return () => ipcRenderer.removeListener('updates:event', listener);
  },
  accountStatus: () => ipcRenderer.invoke('account:status'),
  accountLogin: () => ipcRenderer.invoke('account:login'),
  accountLogout: () => ipcRenderer.invoke('account:logout'),
  accountSwitch: () => ipcRenderer.invoke('account:switch'),
  discordStatus: () => ipcRenderer.invoke('discord:status'),
  discordLogin: () => ipcRenderer.invoke('discord:login'),
  discordLogout: () => ipcRenderer.invoke('discord:logout'),
  discordUpdatePresence: (payload) => ipcRenderer.invoke('discord:update-presence', payload),
  onDiscordChanged: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('discord:changed', listener);
    return () => ipcRenderer.removeListener('discord:changed', listener);
  },
  onAccountChanged: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('account:changed', listener);
    return () => ipcRenderer.removeListener('account:changed', listener);
  },
  copyText: (text) => ipcRenderer.invoke('clipboard:writeText', text),
  systemPower: (action) => ipcRenderer.invoke('app:system-power', { action }),
  systemPowerStatus: () => ipcRenderer.invoke('app:system-power-status'),
  paths: () => ipcRenderer.invoke('app:paths'),
  onWindowState: (callback) => {
    const listener = (event, payload) => callback(payload);
    ipcRenderer.on('win:state', listener);
    return () => ipcRenderer.removeListener('win:state', listener);
  },
  onMediaKey: (callback) => {
    const listeners = {
      playpause: (event, payload) => callback('playpause', payload),
      next: (event, payload) => callback('next', payload),
      previous: (event, payload) => callback('previous', payload),
      stop: (event, payload) => callback('stop', payload),
    };
    ipcRenderer.on('media:playpause', listeners.playpause);
    ipcRenderer.on('media:next', listeners.next);
    ipcRenderer.on('media:previous', listeners.previous);
    ipcRenderer.on('media:stop', listeners.stop);
    return () => {
      ipcRenderer.removeListener('media:playpause', listeners.playpause);
      ipcRenderer.removeListener('media:next', listeners.next);
      ipcRenderer.removeListener('media:previous', listeners.previous);
      ipcRenderer.removeListener('media:stop', listeners.stop);
    };
  },
});
