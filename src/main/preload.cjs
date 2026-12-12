'use strict';

const { contextBridge, ipcRenderer } = require('electron');

function makeListener(channel) {
  return (handler) => {
    if (typeof handler !== 'function') return () => {};
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on(channel, wrapped);
    return () => ipcRenderer.removeListener(channel, wrapped);
  };
}

const exposedApi = Object.freeze({
  // Single-pet local window bootstrap, geometry, interaction & focus IPC
  getBootstrap: (petId) => ipcRenderer.invoke('pet:bootstrap', petId),
  setWindowBounds: (payload) => ipcRenderer.send('pet:set-bounds', payload),
  setInteractive: (payload) => ipcRenderer.send('pet:set-interactive', payload),
  reportHitRegions: (payload) => ipcRenderer.send('pet:hit-regions', payload),
  reportPosition: (pos) => ipcRenderer.send('pet:position', pos),
  reportRuntimeState: (snapshot) => ipcRenderer.send('pet:runtime-state', snapshot),
  requestKeyboardFocus: (petId) => ipcRenderer.send('pet:request-focus', petId),
  setFocusable: (payload) => ipcRenderer.invoke('pet:set-focusable', payload),
  claimAudioChannel: (channelId) => ipcRenderer.send('audio:claim', { channelId }),
  openContextMenu: (payload) => ipcRenderer.send('pet:context-menu', payload),
  openChatWindow: (petId, imageDataUrl = null) => ipcRenderer.send('pet:open-chat', { petId, imageDataUrl }),
  openSettingsWindow: (tabName) => ipcRenderer.send('pet:open-settings', tabName ? { tab: String(tabName) } : undefined),
  openSettingsTab: (tabName) => ipcRenderer.send('settings:open-tab', {
    tab: typeof tabName === 'string' ? tabName : String(tabName?.tab || '')
  }),

  // Chat & streaming IPC (Quick-Chat popup & full Chat window)
  getChatHistory: (petId) => ipcRenderer.invoke('chat:history', petId),
  sendChat: (payload) => ipcRenderer.invoke('chat:send', payload),
  chatSendStream: (payload) => ipcRenderer.invoke('chat:send-stream', payload),
  chatCancel: (requestId) => ipcRenderer.invoke('chat:cancel', { requestId }),
  clearChat: (petId, ids) => ipcRenderer.invoke('chat:clear', { petId, ids }),
  deleteChatRound: (petId, roundIndex) => ipcRenderer.invoke('chat:delete-round', { petId, roundIndex }),
  notifyChatReady: () => ipcRenderer.send('chat:ready'),
  triggerWhisper: (petId) => ipcRenderer.invoke('chat:whisper', petId),

  // Voice & local Irodori-TTS IPC
  listVoices: () => ipcRenderer.invoke('voice:list'),
  speakText: (payload) => ipcRenderer.invoke('voice:speak', payload),
  speakQuote: (payload) => ipcRenderer.invoke('voice:speak-quote', payload),
  checkIrodoriHealth: (url) => ipcRenderer.invoke('voice:irodori-health', url),
  listIrodoriModels: (url) => ipcRenderer.invoke('voice:irodori-models', url),
  startIrodoriServer: (voiceOverride) => ipcRenderer.invoke('voice:irodori-start', voiceOverride),
  getIrodoriStatus: () => ipcRenderer.invoke('voice:irodori-status'),

  // Quiet Mode, Presence Mode & Global Hotkeys IPC
  setQuietMode: (durationMs) => ipcRenderer.invoke('quiet:set', { durationMs }),
  getQuietState: () => ipcRenderer.invoke('quiet:get'),
  ackQuietReport: (reportId) => ipcRenderer.send('quiet:ack', { reportId }),
  setPresenceMode: (mode) => ipcRenderer.invoke('quiet:set-presence', { mode }),
  getQuietDeferred: () => ipcRenderer.invoke('quiet:get-deferred'),
  ackQuietDeferred: (ids) => ipcRenderer.invoke('quiet:ack-deferred', ids === undefined ? {} : { ids }),
  flushQuietReport: () => ipcRenderer.invoke('quiet:flush-report'),
  getHotkeyStatus: () => ipcRenderer.invoke('hotkeys:get-status'),
  suspendHotkeys: (suspended) => ipcRenderer.invoke('hotkeys:suspend', Boolean(suspended)),

  // Settings, AI connection test & Delta Updater IPC
  getSettingsData: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),
  testAiConnection: (payload) => ipcRenderer.invoke('ai:test', payload),
  getUpdateState: () => ipcRenderer.invoke('update:get-state'),
  checkForUpdates: () => ipcRenderer.invoke('update:check'),
  downloadUpdate: () => ipcRenderer.invoke('update:download'),
  cancelUpdateDownload: () => ipcRenderer.invoke('update:cancel'),
  applyUpdate: () => ipcRenderer.invoke('update:apply'),
  openUpdateReleasePage: () => ipcRenderer.invoke('update:open-release'),
  skipUpdateVersion: (version) => ipcRenderer.invoke('update:skip-version', { version }),

  // Event listeners
  onCommand: makeListener('pet:command'),
  onCursor: makeListener('pet:cursor'),
  onPointerLeft: (handler) => {
    if (typeof handler !== 'function') return () => {};
    const wrapped = () => handler();
    ipcRenderer.on('pet:pointer-left', wrapped);
    return () => ipcRenderer.removeListener('pet:pointer-left', wrapped);
  },
  onEdgeProximity: makeListener('pet:edge-proximity'),
  onConfigUpdate: makeListener('pet:config'),
  onConfig: makeListener('pet:config'),
  onBubbleAudio: makeListener('pet:bubble-audio'),
  onPowerPause: makeListener('pet:power-pause'),
  onDesktopGeometry: makeListener('pet:desktop-geometry'),
  onAttachImage: makeListener('chat:attach-image'),
  onChatStreamChunk: makeListener('chat:stream-chunk'),
  onChatHistoryUpdated: makeListener('chat:history-updated'),
  onAudioStop: makeListener('audio:stop'),
  onQuietState: makeListener('quiet:state'),
  onPresenceMode: makeListener('quiet:presence-mode'),
  onSettingsTab: makeListener('settings:select-tab'),
  onUpdateState: makeListener('update:state')
});

contextBridge.exposeInMainWorld('kotoneAPI', exposedApi);
contextBridge.exposeInMainWorld('ktnPet', exposedApi);
