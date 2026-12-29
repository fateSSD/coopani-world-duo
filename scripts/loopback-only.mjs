// Preload before tests (including the local PGlite cloud fixture).
import net from 'node:net';
import { registerHooks, syncBuiltinESMExports } from 'node:module';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const allow = host => {
  if (!['127.0.0.1', 'localhost', '[::1]', '::1'].includes(host)) {
    process.exitCode = 1;
    throw Error('Non-loopback connection refused');
  }
};
const fetchLocal = globalThis.fetch;
globalThis.fetch = (input, init) => {
  allow(new URL(input.url ?? input).hostname);
  return fetchLocal(input, { ...init, redirect: 'error' });
};
const connect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const opt = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (!opt?.path && typeof opt !== 'string') allow(opt?.host ?? (typeof args[1] === 'string' ? args[1] : 'localhost'));
  return connect.apply(this, args);
};
syncBuiltinESMExports();
if (process.env.DUO_LLFE_DIR) registerHooks({ resolve(s,ctx,next) {
  return next(s.startsWith('../../llfe/') ? pathToFileURL(join(process.env.DUO_LLFE_DIR,s.slice(11))).href : s,ctx);
}});
