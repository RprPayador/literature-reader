import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import net, { type Socket } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import type { CoreOptions } from './coreRuntime.js';

const handshakeTimeoutMs = 2_000;
const idleTimeoutMs = 5 * 60_000;

function locations(options: CoreOptions) {
  const fsPath = path.resolve(options.dataDir);
  const canonicalPath = fs.existsSync(fsPath) ? fs.realpathSync.native(fsPath) : fsPath;
  const id = createHash('sha256').update(`${os.homedir().toLowerCase()}\0${canonicalPath.toLowerCase()}`).digest('hex').slice(0, 32);
  const runtimeDir = path.join(process.env.LOCALAPPDATA || os.homedir(), 'LiteratureReader', 'runtime');
  return {
    pipe: `\\\\.\\pipe\\literature-reader-${id}`,
    tokenPath: path.join(runtimeDir, `${id}.token`),
  };
}

function handshake(socket: Socket): Promise<string> {
  return new Promise((resolve, reject) => {
    let received = Buffer.alloc(0);
    const timer = setTimeout(() => fail(new Error('核心服务握手超时')), handshakeTimeoutMs);
    const closed = () => fail(new Error('核心服务连接已关闭'));
    const cleanup = () => {
      clearTimeout(timer);
      socket.off('data', data);
      socket.off('close', closed);
      socket.off('error', fail);
    };
    const fail = (error: Error) => {
      cleanup();
      socket.pause();
      reject(error);
    };
    const data = (chunk: Buffer) => {
      const newline = chunk.indexOf(10);
      const header = newline < 0 ? chunk : chunk.subarray(0, newline);
      if (received.length + header.length > 256) {
        fail(new Error('核心服务握手无效'));
        return;
      }
      received = Buffer.concat([received, header]);
      if (newline < 0) return;
      cleanup();
      socket.pause();
      if (newline + 1 < chunk.length) socket.unshift(chunk.subarray(newline + 1));
      resolve(received.toString('ascii'));
    };
    socket.on('error', fail);
    socket.on('close', closed);
    socket.on('data', data);
    socket.resume();
  });
}

function configKey(options: CoreOptions) {
  return createHash('sha256').update(JSON.stringify([
    options.libraryRoot ? path.resolve(options.libraryRoot).toLowerCase() : '',
    options.qaDbPath ? path.resolve(options.qaDbPath).toLowerCase() : '',
  ])).digest('hex');
}

const noncePattern = /^[a-f0-9]{64}$/;
const nonce = () => randomBytes(32).toString('hex');

function proof(token: string, role: 'client' | 'server', clientNonce: string, serverNonce: string, key: string) {
  return createHmac('sha256', token).update(`${role}\0${clientNonce}\0${serverNonce}\0${key}`).digest('hex');
}

function matchesProof(input: string, expected: string) {
  return noncePattern.test(input) && timingSafeEqual(Buffer.from(input), Buffer.from(expected));
}

export type McpProfile = 'reader' | 'agent';

export async function serveCorePipe(options: CoreOptions, prepare: () => (socket: Socket, profile: McpProfile) => void) {
  const { pipe, tokenPath } = locations(options);
  const token = nonce();
  const key = configKey(options);
  let idle: NodeJS.Timeout;
  let accept: (socket: Socket, profile: McpProfile) => void;
  const server = net.createServer(async socket => {
    clearTimeout(idle);
    socket.on('error', () => socket.destroy());
    socket.on('close', scheduleIdle);
    try {
      const serverNonce = nonce();
      const request = handshake(socket);
      socket.write(`v2 ${serverNonce}\n`);
      const [profile, clientNonce, clientProof] = (await request).split(' ');
      if ((profile !== 'reader' && profile !== 'agent') || !noncePattern.test(clientNonce) ||
          !matchesProof(clientProof, proof(token, 'client', clientNonce, serverNonce, `${key}:${profile}`))) {
        socket.end('REJECTED\n');
        return;
      }
      socket.write(`${proof(token, 'server', clientNonce, serverNonce, `${key}:${profile}`)}\n`);
      accept(socket, profile);
    } catch {
      socket.destroy();
    }
  });
  function scheduleIdle() {
    clearTimeout(idle);
    server.getConnections((error, count) => {
      if (error || count !== 0) return;
      // The check runs again at expiration because another client may have joined since scheduling.
      idle = setTimeout(() => server.getConnections((err, active) => {
        if (!err && active === 0) server.close();
      }), idleTimeoutMs);
    });
  }

  // The OS owns the pipe name. A second launcher losing this race never opens the data stores.
  server.listen(pipe);
  await once(server, 'listening');
  try {
    accept = prepare();
    fs.mkdirSync(path.dirname(tokenPath), { recursive: true, mode: 0o700 });
    const tempPath = `${tokenPath}.${process.pid}.tmp`;
    fs.writeFileSync(tempPath, token, { mode: 0o600 });
    try {
      fs.renameSync(tempPath, tokenPath);
    } finally {
      fs.rmSync(tempPath, { force: true });
    }
  } catch (error) {
    server.close();
    throw error;
  }
  scheduleIdle();
}

export async function connectCorePipe(options: CoreOptions, launch: () => void, profile: McpProfile): Promise<Socket> {
  const { pipe, tokenPath } = locations(options);
  const key = `${configKey(options)}:${profile}`;
  const deadline = Date.now() + 6_000;
  for (let attempt = 0; Date.now() < deadline; attempt++) {
    let socket: Socket | undefined;
    let rejected = false;
    try {
      const token = fs.readFileSync(tokenPath, 'utf8');
      if (!/^[a-f0-9]{64}$/.test(token)) throw new Error('核心服务凭据无效');
      socket = net.connect(pipe);
      socket.on('error', () => socket?.destroy());
      await once(socket, 'connect');
      const [version, serverNonce] = (await handshake(socket)).split(' ');
      if (version !== 'v2' || !noncePattern.test(serverNonce)) throw new Error('核心服务协议不匹配');
      const clientNonce = nonce();
      const reply = handshake(socket);
      socket.write(`${profile} ${clientNonce} ${proof(token, 'client', clientNonce, serverNonce, key)}\n`);
      const result = await reply;
      rejected = result === 'REJECTED';
      if (matchesProof(result, proof(token, 'server', clientNonce, serverNonce, key))) return socket;
      throw new Error('核心服务配置不匹配');
    } catch {
      socket?.destroy();
      if (rejected && attempt >= 5) {
        throw new Error('共享核心服务正在运行，但文献库或问答库的启动配置不同');
      }
      if (attempt === 0) launch();
      await delay(100);
    }
  }
  throw new Error('无法启动文献库核心服务，请检查 Node.js 版本和数据目录权限');
}

export async function proxyStdio(options: CoreOptions, args: string[], profile: McpProfile = 'reader') {
  let launchError: Error | undefined;
  const socket = await connectCorePipe(options, () => {
    const subprocess = spawn(process.execPath, [...process.execArgv, ...args, '--core-service'], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    subprocess.on('error', error => { launchError = error; });
    subprocess.unref();
  }, profile).catch((error: unknown) => { throw launchError ?? error; });

  process.stdin.pipe(socket);
  socket.pipe(process.stdout, { end: false });
  socket.once('close', () => {
    process.stdin.unpipe(socket);
    process.stdin.pause();
  });
}
