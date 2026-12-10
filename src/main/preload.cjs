'use strict';

const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('kotoneAPI', {
  // Per-pet local window bootstrap & geometry/state sync (dsh-pet parity)
  getBootstrap: (petId) => ipcRenderer.invoke('pet:bootstrap', petId),
  setWindowBounds: (payload) => ipcRenderer.send('pet:set-bounds', payload),
  setInteractive: (payload) => ipcRenderer.send('pet:set-interactive', payload),
  reportHitRegions: (payload) => ipcRenderer.send('pet:hit-regions', payload),
  reportCollide: (payload) => ipcRenderer.send('pet:collide-result', payload),
  reportPosition: (pos) => ipcRenderer.send('pet:position', pos),
  reportRuntimeState: (snapshot) => ipcRenderer.send('pet:runtime-state', snapshot),
  requestKeyboardFocus: (petId) => ipcRenderer.send('pet:request-focus', petId),
  setFocusable: (payload) => ipcRenderer.invoke('pet:set-focusable', payload),
  claimAudioChannel: (channelId) => ipcRenderer.send('audio:claim', { channelId }),
  openContextMenu: (payload) => ipcRenderer.send('pet:context-menu', payload),
  setToy: (toy) => ipcRenderer.send('pet:set-toy', toy),
  openChatWindow: (petId, imageDataUrl = null) => ipcRenderer.send('pet:open-chat', { petId, imageDataUrl }),
  openSettingsWindow: () => ipcRenderer.send('pet:open-settings'),

  // Todos IPC (used by overhead Todo bubble panel)
  listTodos: () => ipcRenderer.invoke('todo:list'),
  addTodo: (payload) => ipcRenderer.invoke('todo:add', payload),
  updateTodo: (id, patch) => ipcRenderer.invoke('todo:update', { id, patch }),
  deleteTodo: (id) => ipcRenderer.invoke('todo:delete', id),

  // Chat IPC (used by Quick-Chat popup & full Chat window)
  getChatHistory: (petId) => ipcRenderer.invoke('chat:history', petId),
  sendChat: (payload) => ipcRenderer.invoke('chat:send', payload),
  clearChat: (petId, ids) => ipcRenderer.invoke('chat:clear', { petId, ids }),
  deleteChatRound: (petId, roundIndex) => ipcRenderer.invoke('chat:delete-round', { petId, roundIndex }),
  notifyChatReady: () => ipcRenderer.send('chat:ready'),
  triggerWhisper: (petId) => ipcRenderer.invoke('chat:whisper', petId),

  // Voice IPC
  listVoices: () => ipcRenderer.invoke('voice:list'),
  speakText: (payload) => ipcRenderer.invoke('voice:speak', payload),
  speakQuote: (payload) => ipcRenderer.invoke('voice:speak-quote', payload),
  checkIrodoriHealth: (url) => ipcRenderer.invoke('voice:irodori-health', url),
  listIrodoriModels: (url) => ipcRenderer.invoke('voice:irodori-models', url),
  startIrodoriServer: (voiceOverride) => ipcRenderer.invoke('voice:irodori-start', voiceOverride),
  getIrodoriStatus: () => ipcRenderer.invoke('voice:irodori-status'),

  // Quiet Mode & Hotkeys IPC
  setQuietMode: (durationMs) => ipcRenderer.invoke('quiet:set', { durationMs }),
  getQuietState: () => ipcRenderer.invoke('quiet:get'),
  ackQuietReport: (reportId) => ipcRenderer.send('quiet:ack', { reportId }),
  getHotkeyStatus: () => ipcRenderer.invoke('hotkeys:get-status'),
  suspendHotkeys: (suspended) => ipcRenderer.invoke('hotkeys:suspend', Boolean(suspended)),

  // Weather & Balance IPC
  queryWeather: (city) => ipcRenderer.invoke('env:weather', city),
  queryBalance: (provider) => ipcRenderer.invoke('balance:query', provider),

  // Settings IPC
  getSettingsData: () => ipcRenderer.invoke('settings:get'),
  saveSettings: (patch) => ipcRenderer.invoke('settings:save', patch),
  resetSettings: () => ipcRenderer.invoke('settings:reset'),
  testAiConnection: (payload) => ipcRenderer.invoke('ai:test', payload),

  // Event listeners
  onCommand: (handler) => {
    const wrapped = (_event, cmd) => handler(cmd);
    ipcRenderer.on('pet:command', wrapped);
    return () => ipcRenderer.removeListener('pet:command', wrapped);
  },
  onCursor: (handler) => {
    const wrapped = (_event, pt) => handler(pt);
    ipcRenderer.on('pet:cursor', wrapped);
    return () => ipcRenderer.removeListener('pet:cursor', wrapped);
  },
  onPointerLeft: (handler) => {
    const wrapped = () => handler();
    ipcRenderer.on('pet:pointer-left', wrapped);
    return () => ipcRenderer.removeListener('pet:pointer-left', wrapped);
  },
  onEdgeProximity: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('pet:edge-proximity', wrapped);
    return () => ipcRenderer.removeListener('pet:edge-proximity', wrapped);
  },
  onFlightStates: (handler) => {
    const wrapped = (_event, states) => handler(states);
    ipcRenderer.on('pet:flight-states', wrapped);
    return () => ipcRenderer.removeListener('pet:flight-states', wrapped);
  },
  onPetHit: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('pet:hit', wrapped);
    return () => ipcRenderer.removeListener('pet:hit', wrapped);
  },
  onConfigUpdate: (handler) => {
    const wrapped = (_event, cfg) => handler(cfg);
    ipcRenderer.on('pet:config', wrapped);
    return () => ipcRenderer.removeListener('pet:config', wrapped);
  },
  onConfig: (handler) => {
    const wrapped = (_event, cfg) => handler(cfg);
    ipcRenderer.on('pet:config', wrapped);
    return () => ipcRenderer.removeListener('pet:config', wrapped);
  },
  onBubbleAudio: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('pet:bubble-audio', wrapped);
    return () => ipcRenderer.removeListener('pet:bubble-audio', wrapped);
  },
  onPowerPause: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('pet:power-pause', wrapped);
    return () => ipcRenderer.removeListener('pet:power-pause', wrapped);
  },
  onSkinUpdate: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('pet:skin', wrapped);
    return () => ipcRenderer.removeListener('pet:skin', wrapped);
  },
  onDesktopGeometry: (handler) => {
    const wrapped = (_event, geo) => handler(geo);
    ipcRenderer.on('pet:desktop-geometry', wrapped);
    return () => ipcRenderer.removeListener('pet:desktop-geometry', wrapped);
  },
  onTodosUpdated: (handler) => {
    const wrapped = (_event, todos) => handler(todos);
    ipcRenderer.on('todo:updated', wrapped);
    return () => ipcRenderer.removeListener('todo:updated', wrapped);
  },
  onAttachImage: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('chat:attach-image', wrapped);
    return () => ipcRenderer.removeListener('chat:attach-image', wrapped);
  },
  onToyState: (handler) => {
    const wrapped = (_event, st) => handler(st);
    ipcRenderer.on('toy:state', wrapped);
    return () => ipcRenderer.removeListener('toy:state', wrapped);
  },
  onAudioStop: (handler) => {
    const wrapped = (_event, payload) => handler(payload);
    ipcRenderer.on('audio:stop', wrapped);
    return () => ipcRenderer.removeListener('audio:stop', wrapped);
  },
  onQuietState: (handler) => {
    const wrapped = (_event, state) => handler(state);
    ipcRenderer.on('quiet:state', wrapped);
    return () => ipcRenderer.removeListener('quiet:state', wrapped);
  }
});
