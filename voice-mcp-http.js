#!/usr/bin/env node
// 把 ringringring 的 stdio MCP 转成 HTTP MCP，给 Kelivo 用。
// 用法：
//   VOICE_BRIDGE_TOKEN=xxx node voice-mcp-http.js
// 环境变量：
//   VOICE_BRIDGE_PORT   监听端口，默认 3100
//   VOICE_BRIDGE_TOKEN  请求头要带的 token（Authorization: Bearer xxx），不设则不校验
//   VOICE_MCP_CMD       被包起来的 stdio MCP 命令，默认 ~/.local/share/ringringring/plugin-native/bin/run-voice-native.sh
//   VOICE_BRIDGE_TIMEOUT 单次工具调用最长等多久（毫秒），默认 300000（converse 会一直等到她说话）

const { spawn } = require('child_process');
const http = require('http');

const PORT = Number(process.env.VOICE_BRIDGE_PORT || 3100);
const TOKEN = process.env.VOICE_BRIDGE_TOKEN || '';
const CMD =
  process.env.VOICE_MCP_CMD ||
  `${process.env.HOME}/.local/share/ringringring/plugin-native/bin/run-voice-native.sh`;
const TIMEOUT = Number(process.env.VOICE_BRIDGE_TIMEOUT || 300000);

let child = null;
let outBuf = '';
let seq = 0;
const pending = new Map();

function start() {
  if (child) return;
  console.error('[bridge] start', CMD);
  child = spawn(CMD, [], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: process.env,
    cwd: process.env.HOME,
  });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (d) => {
    outBuf += d;
    let i;
    while ((i = outBuf.indexOf('\n')) >= 0) {
      const line = outBuf.slice(0, i).trim();
      outBuf = outBuf.slice(i + 1);
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch (e) {
        console.error('[bridge] child out (non-json):', line.slice(0, 200));
        continue;
      }
      if (msg.id !== undefined && pending.has(msg.id)) {
        const p = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(p.timer);
        p.resolve({ ...msg, id: p.origId });
      } else {
        console.error('[bridge] child notify:', JSON.stringify(msg).slice(0, 200));
      }
    }
  });
  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (d) => process.stderr.write('[child] ' + d));
  child.on('exit', (code, sig) => {
    console.error('[bridge] child exit', code, sig);
    for (const [, p] of pending) {
      clearTimeout(p.timer);
      p.resolve({
        jsonrpc: '2.0',
        id: p.origId,
        error: { code: -32000, message: 'voice mcp exited' },
      });
    }
    pending.clear();
    child = null;
    setTimeout(start, 3000);
  });
  child.on('error', (e) => console.error('[bridge] spawn error', e.message));
}

function forward(msg) {
  return new Promise((resolve) => {
    if (!child) start();
    const myId = ++seq;
    const p = { origId: msg.id, resolve, timer: null };
    p.timer = setTimeout(() => {
      pending.delete(myId);
      resolve({
        jsonrpc: '2.0',
        id: msg.id,
        error: { code: -32001, message: 'timeout waiting for voice mcp' },
      });
    }, TIMEOUT);
    pending.set(myId, p);
    child.stdin.write(JSON.stringify({ ...msg, id: myId }) + '\n');
  });
}

function handleOne(msg) {
  if (msg.id === undefined) {
    // 通知，不需要回包
    if (!child) start();
    child.stdin.write(JSON.stringify(msg) + '\n');
    return null;
  }
  return forward(msg);
}

const server = http.createServer((req, res) => {
  const url = (req.url || '').split('?')[0];

  if (req.method === 'GET' && url === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ ok: true, child: !!child }));
    return;
  }

  if (req.method !== 'POST') {
    res.writeHead(405, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'use POST' }));
    return;
  }

  if (TOKEN && req.headers.authorization !== 'Bearer ' + TOKEN) {
    res.writeHead(401, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'unauthorized' }));
    return;
  }

  let body = '';
  req.setEncoding('utf8');
  req.on('data', (c) => (body += c));
  req.on('end', async () => {
    let msg;
    try {
      msg = JSON.parse(body);
    } catch (e) {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'bad json' }));
      return;
    }
    try {
      let out;
      if (Array.isArray(msg)) {
        const list = [];
        for (const m of msg) {
          const r = handleOne(m);
          if (r) list.push(await r);
        }
        out = list.length ? list : null;
      } else {
        out = await handleOne(msg);
      }
      if (out === null) {
        res.writeHead(202);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(out));
    } catch (e) {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: String(e && e.message) }));
    }
  });
});

start();
server.listen(PORT, '0.0.0.0', () => {
  console.error('[bridge] listening on ' + PORT);
});
