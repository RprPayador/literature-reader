const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('literatureReader', {
  bootstrap: () => ipcRenderer.invoke('reader:bootstrap'),
  callTool: (name, args) => ipcRenderer.invoke('reader:call', name, args),
  openLink: url => ipcRenderer.invoke('reader:open-link', url),
  theme: () => ipcRenderer.invoke('reader:theme'),
  copyText: text => ipcRenderer.invoke('reader:copy', text),
  onThemeChange: handler => { ipcRenderer.on('reader:theme-changed', (_event, theme) => handler(theme)); },
  onOpenFile: handler => {
    ipcRenderer.on('reader:open-file', (_event, filePath) => handler(filePath));
    void ipcRenderer.invoke('reader:listen-for-files');
  },
});
