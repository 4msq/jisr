import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('jisrDesktop', {
  getState: () => ipcRenderer.invoke('jisr:getState'),
  setServerUrl: (url: string) => ipcRenderer.invoke('jisr:setServerUrl', url),
  setAutoLaunch: (enabled: boolean) => ipcRenderer.invoke('jisr:setAutoLaunch', enabled),
  setTheme: (theme: 'dark' | 'light' | 'najdi' | 'gazelle') => ipcRenderer.invoke('jisr:setTheme', theme),
  setAssistantFullControl: (enabled: boolean) => ipcRenderer.invoke('jisr:setAssistantFullControl', enabled),
  acceptFirstRunConsent: (assistantFullControl: boolean) =>
    ipcRenderer.invoke('jisr:acceptFirstRunConsent', assistantFullControl),
  getAiStatus: () => ipcRenderer.invoke('jisr:getAiStatus'),
  setAiKey: (apiKey: string) => ipcRenderer.invoke('jisr:setAiKey', apiKey),
  confirmAssistantAction: (token: string, approve: boolean) =>
    ipcRenderer.invoke('jisr:confirmAssistantAction', token, approve),
  getLiveVoiceConfig: () => ipcRenderer.invoke('jisr:getLiveVoiceConfig'),
  reportVoiceState: (st: { phase: string; activeTool?: string | null; caption?: string; wakeEnabled: boolean }) =>
    ipcRenderer.send('jisr:reportVoiceState', st),
  setWinDownloadsConfig: (enabled: boolean, customDir?: string | null) =>
    ipcRenderer.invoke('jisr:setWinDownloadsConfig', enabled, customDir),
  getDownloads: () => ipcRenderer.invoke('jisr:getDownloads'),
  syncDownloadsNow: () => ipcRenderer.invoke('jisr:syncDownloadsNow'),
  openLocalFile: (filePath: string) => ipcRenderer.invoke('jisr:openLocalFile', filePath),
  pullPhoneFile: (downloadId: string, preview: boolean) => ipcRenderer.invoke('jisr:pullPhoneFile', downloadId, preview),
  readPreviewFile: (filePath: string) => ipcRenderer.invoke('jisr:readPreviewFile', filePath),
  savePreviewFile: (filePath: string) => ipcRenderer.invoke('jisr:savePreviewFile', filePath),
  discardPreviewFile: (filePath: string) => ipcRenderer.invoke('jisr:discardPreviewFile', filePath),
  getTasks: () => ipcRenderer.invoke('jisr:getTasks'),
  createQuickTask: (input: { title: string; date: string; startTime?: string | null }) =>
    ipcRenderer.invoke('jisr:createQuickTask', input),
  getAssistantMessages: () => ipcRenderer.invoke('jisr:getAssistantMessages'),
  sendAssistantMessage: (text: string) => ipcRenderer.invoke('jisr:sendAssistantMessage', text),

  createPairing: () => ipcRenderer.invoke('jisr:createPairing'),
  decidePairing: (
    pairingId: string,
    approve: boolean,
    perms?: { view: boolean; control: boolean; files: boolean; unattended?: boolean }
  ) => ipcRenderer.invoke('jisr:decidePairing', pairingId, approve, perms),
  updatePermissions: (pairingId: string, perms: Record<string, boolean>) =>
    ipcRenderer.invoke('jisr:updatePermissions', pairingId, perms),
  revokePairing: (pairingId: string) => ipcRenderer.invoke('jisr:revokePairing', pairingId),
  stopActiveSession: () => ipcRenderer.invoke('jisr:stopActiveSession'),
  respondSessionRequest: (sessionId: string, accept: boolean) =>
    ipcRenderer.invoke('jisr:respondSessionRequest', sessionId, accept),
  onEvent: (cb: (event: string, payload: unknown) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, event: string, payload: unknown) => cb(event, payload);
    ipcRenderer.on('jisr:event', handler);
    return () => ipcRenderer.removeListener('jisr:event', handler);
  },
  reportTestTargetEvent: (ev: unknown) => ipcRenderer.send('jisr:testTargetEvent', ev),

  // Shared folders & PC -> Phone file push
  pickAndAddFolder: () => ipcRenderer.invoke('jisr:pickAndAddFolder'),
  updateSharedFolders: (folders: unknown[]) => ipcRenderer.invoke('jisr:updateSharedFolders', folders),
  pickAndSendFiles: (phoneId: string) => ipcRenderer.invoke('jisr:pickAndSendFiles', phoneId),
  pushFilesToPhone: (phoneId: string, filePaths: string[]) =>
    ipcRenderer.invoke('jisr:pushFilesToPhone', phoneId, filePaths),

  // RTC Host bridge
  onRtcCommand: (cb: (cmd: string, payload: unknown) => void) => {
    const handler = (_e: Electron.IpcRendererEvent, cmd: string, payload: unknown) => cb(cmd, payload);
    ipcRenderer.on('jisr:rtc', handler);
    return () => ipcRenderer.removeListener('jisr:rtc', handler);
  },
  rtcSendOffer: (sessionId: string, targetDeviceId: string, sdp: string) =>
    ipcRenderer.invoke('jisr:rtcSendOffer', sessionId, targetDeviceId, sdp),
  rtcSendIce: (sessionId: string, targetDeviceId: string, candidate: unknown) =>
    ipcRenderer.invoke('jisr:rtcSendIce', sessionId, targetDeviceId, candidate),
  rtcReportError: (sessionId: string, reason: string) =>
    ipcRenderer.invoke('jisr:rtcReportError', sessionId, reason),
  rtcInjectInput: (msg: unknown) => ipcRenderer.invoke('jisr:rtcInjectInput', msg),
  rtcProbeFlip: (monitorId: string, color: 'black' | 'white') =>
    ipcRenderer.invoke('jisr:rtcProbeFlip', monitorId, color),
  rtcProbeStop: () => ipcRenderer.invoke('jisr:rtcProbeStop'),

  // File DataChannel IPC
  filesHandleControl: (msg: unknown) => ipcRenderer.invoke('jisr:filesHandleControl', msg),
  filesWriteChunk: (transferId: string, offset: number, data: Uint8Array) =>
    ipcRenderer.invoke('jisr:filesWriteChunk', transferId, offset, data),
  filesReadChunk: (transferId: string, offset: number, length: number) =>
    ipcRenderer.invoke('jisr:filesReadChunk', transferId, offset, length),
  filesGetSendSha256: (transferId: string) => ipcRenderer.invoke('jisr:filesGetSendSha256', transferId),
  filesFinishSend: (transferId: string) => ipcRenderer.invoke('jisr:filesFinishSend', transferId),
  filesChannelReady: () => ipcRenderer.invoke('jisr:filesChannelReady'),
  captureScreenFrame: () => ipcRenderer.invoke('jisr:captureScreenFrame'),

  // Auto-updater
  getUpdateStatus: () => ipcRenderer.invoke('jisr:getUpdateStatus'),
  checkForUpdates: () => ipcRenderer.invoke('jisr:checkForUpdates'),
  installUpdateNow: () => ipcRenderer.invoke('jisr:installUpdateNow'),

  // Tailscale integration
  getTailscaleStatus: () => ipcRenderer.invoke('jisr:getTailscaleStatus'),
  refreshTailscale: () => ipcRenderer.invoke('jisr:refreshTailscale'),
  installTailscale: () => ipcRenderer.invoke('jisr:installTailscale'),
  loginTailscale: () => ipcRenderer.invoke('jisr:loginTailscale'),

  // Local Gemma 4 (Ollama) installer & direct connector
  getLocalAiStatus: (model?: string) => ipcRenderer.invoke('jisr:getLocalAiStatus', model),
  installLocalGemma4: (model?: string) => ipcRenderer.invoke('jisr:installLocalGemma4', model),
  connectLocalGemma4: (provider: 'ollama' | 'gemini', model?: string) =>
    ipcRenderer.invoke('jisr:connectLocalGemma4', provider, model),
});
