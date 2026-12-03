import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeTheme, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createReaderClient } from '../core-client.mjs';

const appDir = path.dirname(fileURLToPath(import.meta.url));
const viewer = path.join(appDir, 'ui', 'viewer.html');
const pluginRoot = path.join(appDir, 'backend');
const packagedNode = path.join(appDir, 'runtime', 'node.exe');
const client = createReaderClient({
  pluginRoot,
  command: fs.existsSync(packagedNode) ? packagedNode : 'node',
  dataDir: process.env.LITERATURE_READER_DATA_DIR,
});
let window;
let ready = false;
let queuedFile;

function queueFile(args) {
  const file = args.find(value => /\.(pdf|md|markdown)$/i.test(value) && fs.existsSync(value));
  if (file) {
    queuedFile = path.resolve(file);
    deliverFile();
  }
}

function deliverFile() {
  if (!ready || !window || !queuedFile) return;
  window.webContents.send('reader:open-file', queuedFile);
  queuedFile = undefined;
}

function handle(name, handler) {
  ipcMain.handle(`reader:${name}`, (event, ...args) => {
    if (event.sender !== window?.webContents || event.senderFrame !== event.sender.mainFrame ||
        event.senderFrame.url !== pathToFileURL(viewer).href) throw new Error('无法验证阅读器窗口');
    return handler(...args);
  });
}

async function openDocument() {
  const selected = await dialog.showOpenDialog(window, {
    properties: ['openFile'], filters: [{ name: 'PDF 和 Markdown', extensions: ['pdf', 'md', 'markdown'] }],
  });
  queueFile(selected.filePaths);
}

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  queueFile(process.argv.slice(1));
  app.on('second-instance', (_event, argv) => {
    queueFile(argv);
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });

  handle('bootstrap', () => {
    const result = client.call('app_reader_bootstrap', { host: 'desktop' });
    void result.then(() => { ready = true; }, () => {});
    return result;
  });
  handle('listen-for-files', deliverFile);
  handle('call', (name, args) => client.call(name, name === 'app_save_open_tabs' ? { ...args, host: 'desktop' } : args));
  handle('theme', () => nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
  handle('copy', text => {
    if (typeof text !== 'string' || text.length > 8 * 1024 * 1024) throw new Error('剪贴板内容无效');
    clipboard.writeText(text);
  });
  handle('open-link', async url => {
    if (typeof url !== 'string' || !['https:', 'http:', 'mailto:'].includes(new URL(url).protocol)) return false;
    await shell.openExternal(url);
    return true;
  });

  void app.whenReady().then(async () => {
    Menu.setApplicationMenu(Menu.buildFromTemplate([
      { label: '文件', submenu: [
        { label: '打开 PDF 或 Markdown…', accelerator: 'CmdOrCtrl+O', click: () => void openDocument() },
        { type: 'separator' }, { role: 'quit', label: '退出' },
      ] },
      { role: 'editMenu', label: '编辑' },
    ]));
    window = new BrowserWindow({
      title: '文献库', width: 1320, height: 880, minWidth: 420, minHeight: 400,
      show: false,
      backgroundColor: nativeTheme.shouldUseDarkColors ? '#17181a' : '#f7f7f8',
      webPreferences: { preload: path.join(appDir, 'preload.cjs'), sandbox: true, contextIsolation: true, nodeIntegration: false },
    });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    window.webContents.on('will-navigate', event => event.preventDefault());
    window.webContents.session.setPermissionRequestHandler((_contents, _permission, done) => done(false));
    window.once('ready-to-show', () => window.show());
    nativeTheme.on('updated', () => {
      if (window && !window.isDestroyed()) window.webContents.send('reader:theme-changed', nativeTheme.shouldUseDarkColors ? 'dark' : 'light');
    });
    await window.loadFile(viewer);
  }).catch(error => {
    dialog.showErrorBox('文献库无法启动', error.message);
    app.quit();
  });
  app.on('window-all-closed', () => app.quit());
  app.on('before-quit', () => { void client.close(); });
}
