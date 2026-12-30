/**
 * 本地/局域网网关：一个长期稳定的 OpenAI 兼容端点。
 *
 * **为什么需要它**：CNB 工作区地址每次重启都会变（`xxx-9001.cnb.run` 换域名），
 * 而 DSH 的官方供应商卡片只认一个固定 baseURL。这个网关把「会变的地址」
 * 藏在后面：调用方只记 `http://<host>:<port>/v1`，地址跟随、账号切换、
 * 额度耗尽换人都发生在这里。
 *
 * 监听 0.0.0.0 等于把「花你的额度」这件事开放给整个局域网，所以**没有密钥
 * 就不许监听非回环地址**，且每个请求都要带 `Authorization: Bearer <key>`。
 *
 * @module dsh-cnb2api/gateway
 */

import http from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { networkInterfaces } from 'node:os';
import { noticeVars, remainPercentOf, renderNotice } from './quota.mjs';
import { pickMessage } from './upstream.mjs';

// ---------- Anthropic Messages 兼容（与 android-cnb2api 的 AnthropicConvert 对齐） ----------

/** Anthropic system 字段：字符串或文本块数组 → 文本。 */
function anthropicSystem(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) return value.map((b) => String((b && b.text) || '')).filter(Boolean).join('\n');
  return '';
}

/** Anthropic content（字符串或 block 数组）→ OpenAI content（字符串或 part 数组）。 */
function anthropicContent(value) {
  if (typeof value === 'string') return value;
  if (!Array.isArray(value)) return '';
  const parts = [];
  const texts = [];
  for (const block of value) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') { const t = String(block.text || ''); if (t) texts.push(t); }
    else if (block.type === 'image') {
      const src = block.source || {};
      const url = src.type === 'base64' ? `data:${src.media_type || 'image/png'};base64,${src.data || ''}` : String(src.url || '');
      if (url) parts.push({ type: 'image_url', image_url: { url } });
    } else if (block.type === 'tool_use') texts.push(`[tool_use ${block.name || ''}]`);
    else if (block.type === 'tool_result') texts.push('[tool_result]');
  }
  if (texts.length) parts.unshift({ type: 'text', text: texts.join('\n') });
  if (parts.length === 1 && parts[0].type === 'text') return parts[0].text;
  return parts;
}

/** Anthropic 请求 JSON → OpenAI Chat Completions 请求 JSON。claude-* 映射为配置模型。 */
export function anthropicToOpenAI(req, fallbackModel) {
  const requested = String(req.model || '');
  const model = (!requested || requested.toLowerCase().startsWith('claude-')) ? fallbackModel : requested;
  const messages = [];
  const system = anthropicSystem(req.system);
  if (system.trim()) messages.push({ role: 'system', content: system });
  if (Array.isArray(req.messages)) {
    for (const m of req.messages) {
      if (!m) continue;
      messages.push({ role: String(m.role || 'user'), content: anthropicContent(m.content) });
    }
  }
  const out = { model, messages };
  if (Number(req.max_tokens) > 0) out.max_tokens = Number(req.max_tokens);
  if ('temperature' in req) out.temperature = req.temperature;
  if ('top_p' in req) out.top_p = req.top_p;
  if (Array.isArray(req.stop_sequences) && req.stop_sequences.length) out.stop = req.stop_sequences;
  if (req.stream === true) out.stream = true;
  return out;
}

/** OpenAI ChatCompletion JSON → Anthropic Message JSON。 */
export function openAIToAnthropic(o, model) {
  const choice = o && Array.isArray(o.choices) ? o.choices[0] : null;
  const c = choice && choice.message ? choice.message.content : '';
  const content = typeof c === 'string' ? c : (Array.isArray(c) ? c.map((x) => (x && x.text) || '').filter(Boolean).join('') : '');
  const usage = (o && o.usage) || {};
  const finish = String((choice && choice.finish_reason) || '');
  const stopReason = finish === 'length' ? 'max_tokens' : (finish ? 'end_turn' : null);
  return {
    id: `msg_${(o && o.id) || ''}`,
    type: 'message', role: 'assistant',
    content: [{ type: 'text', text: content }],
    model,
    stop_reason: stopReason,
    stop_sequence: null,
    usage: { input_tokens: usage.prompt_tokens || 0, output_tokens: usage.completion_tokens || 0 },
  };
}

/** OpenAI SSE 文本 → Anthropic SSE 文本（message_start → content_block_delta → message_stop）。 */
export function anthropicSseFromOpenAI(text, model) {
  const out = [];
  const ev = (name, data) => out.push(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`);
  ev('message_start', { type: 'message_start', message: { id: 'msg_stream', type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
  ev('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
  let outputTokens = 0;
  let stop = 'end_turn';
  for (const line of String(text).split(/\r?\n/)) {
    if (!line.startsWith('data:')) continue;
    const data = line.slice(5).trim();
    if (!data || data === '[DONE]') continue;
    let o;
    try { o = JSON.parse(data); } catch { continue; }
    const ch = o && Array.isArray(o.choices) ? o.choices[0] : null;
    const delta = ch && ch.delta ? ch.delta.content : '';
    if (typeof delta === 'string' && delta) ev('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } });
    if (ch && ch.finish_reason === 'length') stop = 'max_tokens';
    if (o && o.usage && Number(o.usage.completion_tokens) > 0) outputTokens = Number(o.usage.completion_tokens);
  }
  ev('content_block_stop', { type: 'content_block_stop', index: 0 });
  ev('message_delta', { type: 'message_delta', delta: { stop_reason: stop, output_tokens: outputTokens }, usage: { output_tokens: outputTokens } });
  ev('message_stop', { type: 'message_stop' });
  return out.join('');
}

/** 流式 /v1/messages 的翻译 response：把 OpenAI SSE chunk 边到边翻成 Anthropic SSE 写给真连接。 */
function createAnthropicStreamResponse(real, model) {
  let status = 200;
  let started = false;
  let blockOpen = false;
  let buf = '';
  let errBuf = '';
  let stop = 'end_turn';
  let outputTokens = 0;
  const dec = new TextDecoder();
  const send = (name, data) => { real.write(`event: ${name}\ndata: ${JSON.stringify(data)}\n\n`); };
  const start = () => {
    if (started) return;
    started = true;
    real.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-cache', 'access-control-allow-origin': '*' });
    send('message_start', { type: 'message_start', message: { id: 'msg_stream', type: 'message', role: 'assistant', content: [], model, stop_reason: null, stop_sequence: null, usage: { input_tokens: 0, output_tokens: 0 } } });
    send('content_block_start', { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
    blockOpen = true;
  };
  const feed = (txt) => {
    buf += txt;
    let at;
    while ((at = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, at).replace(/\r$/, '');
      buf = buf.slice(at + 1);
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let o;
      try { o = JSON.parse(data); } catch { continue; }
      const ch = o && Array.isArray(o.choices) ? o.choices[0] : null;
      const delta = ch && ch.delta ? ch.delta.content : '';
      if (typeof delta === 'string' && delta) send('content_block_delta', { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: delta } });
      if (ch && ch.finish_reason === 'length') stop = 'max_tokens';
      if (o && o.usage && Number(o.usage.completion_tokens) > 0) outputTokens = Number(o.usage.completion_tokens);
    }
  };
  const obj = {
    get destroyed() { return real.destroyed; },
    get writableEnded() { return real.writableEnded; },
    get headersSent() { return real.headersSent; },
    get statusCode() { return status; },
    writeHead(code) { status = Number(code) || 200; if (status >= 200 && status < 300) start(); return obj; },
    write(chunk) { if (status >= 200 && status < 300) feed(typeof chunk === 'string' ? chunk : dec.decode(chunk, { stream: true })); else errBuf += String(chunk); return true; },
    end(chunk) {
      if (chunk) obj.write(chunk);
      if (status >= 200 && status < 300) {
        if (blockOpen) send('content_block_stop', { type: 'content_block_stop', index: 0 });
        send('message_delta', { type: 'message_delta', delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: outputTokens } });
        send('message_stop', { type: 'message_stop' });
        real.end();
      } else {
        let message = errBuf.slice(0, 300);
        try { const j = JSON.parse(errBuf); message = (j && j.error && (j.error.message || j.error.type)) || (j && j.message) || message; } catch { /* keep */ }
        sendJson(real, status, { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : 'api_error', message: String(message || 'upstream error') } });
      }
      obj.writableEnded = true;
    },
    destroy(err) { real.destroy(err); },
    on() { return obj; }, once() { return obj; }, off() { return obj; },
  };
  return { res: obj, get statusCode() { return status; }, get text() { return errBuf; } };
}

/** 供 /v1/messages 使用的假 response：只收集正文，不发到真实连接。 */
function createCaptureResponse() {
  const chunks = [];
  let statusCode = 200;
  const res = {
    headersSent: false, destroyed: false, writableEnded: false,
    writeHead(code) { statusCode = code; res.headersSent = true; return res; },
    write(chunk) { chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); return true; },
    end(chunk) { if (chunk) res.write(chunk); res.writableEnded = true; res.headersSent = true; },
    on() { return res; }, once() { return res; }, destroy() { res.destroyed = true; },
  };
  return { res, get statusCode() { return statusCode; }, get text() { return Buffer.concat(chunks).toString('utf8'); } };
}

/** 默认端口：高位、少见，避开开发常用端口。 */
export const DEFAULT_PORT = 41729;
/** 默认监听地址：局域网可用。 */
export const DEFAULT_HOST = '0.0.0.0';
/** 端口被占用时依次尝试的数量。 */
const PORT_TRIES = 10;
/**
 * 上游请求的硬上限。
 *
 * 没有它的话，上游一卡住，这个请求就永远挂着 —— 而「永远挂着」比报错更糟：
 * 调用方既拿不到结果也无法重试，只能等超时或手动中断。
 * 180 秒与 monitor 的单次请求超时一致；流式响应的空闲由 Node 自身处理。
 */
const UPSTREAM_TIMEOUT_MS = 180_000;
/**
 * 响应体的**空闲**上限：多久没有一个字节就认为上游死了。
 *
 * 不能用「整个请求的总时长」来限制：模型回答可能持续好几分钟，
 * 按总时长掐会在半句话处把流切断。只有「长时间没有任何数据」才是异常。
 */
const UPSTREAM_IDLE_MS = 120_000;
/**
 * 请求体上限。
 *
 * 对话请求可能带图片（base64），但无限增长会直接把宿主进程的内存吃穿。
 * 64MiB 足够容纳多张图 + 长历史，同时是个明确的上界。
 */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
/**
 * 账号失败后的冷却时长。
 *
 * 一个账号额度用尽或令牌失效后，接下来一分钟里的每个请求都还排在第一位，
 * 于是每次都要先撞一次失败再换人 —— 用户付出的是「每一轮对话都多一次往返」。
 * 冷却让它在期内降到最后，但**不排除**：额度可能刚好恢复，令牌可能刚好修好。
 */
const COOLDOWN_MS = 60_000;
/** 连续多少次失败进入冷却。 */
const COOLDOWN_AFTER = 1;
/**
 * 这些状态码说明「这个账号本身不行」，换一个还有意义。
 *
 * 401 密钥不对、402 额度用尽、403 没权限、429 限流、5xx 上游故障。
 * 400/422 是请求本身的问题 —— 换账号只会把同一个错误放大成几份。
 */
const RETRYABLE_STATUS = new Set([401, 402, 403, 408, 425, 429, 500, 502, 503, 504, 522, 524]);

/**
 * 值得换账号的状态码：所有 5xx 加上面那几个。
 * 网关前面的 CDN 会自己发明状态码（522 连接超时、524 响应超时），
 * 逐个枚举必然漏，所以按范围判断。
 * @param {number} status - 状态码。
 * @returns {boolean} 是否可重试。
 */
function retryable(status) {
  if (RETRYABLE_STATUS.has(status)) return true;
  return status >= 500 && status < 600;
}
/**
 * 连接层的错误码：请求**还没有拿到响应**时发生，换账号是安全的。
 *
 * 一旦响应头已经发给调用方，就不能再换人了 —— 那会在同一条流里写两遍。
 */
const RETRYABLE_CODES = new Set([
  'ECONNREFUSED', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND', 'EAI_AGAIN',
  'EHOSTUNREACH', 'ENETUNREACH', 'EPIPE', 'UND_ERR_CONNECT_TIMEOUT',
  'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_SOCKET',
  // AbortSignal.timeout() 抛的是 TimeoutError；换一个账号是合理的
  'ABORT_ERR', 'TimeoutError', 'UND_ERR_ABORTED',
]);
/** 不转发的逐跳头。 */
const HOP_HEADERS = new Set([
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive',
  'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade',
  'accept-encoding',
]);

/**
 * 恒定时间比较两个字符串。
 * @param {string} a - 其一。
 * @param {string} b - 其二。
 * @returns {boolean} 是否相同。
 */
function sameSecret(a, b) {
  const left = createHash('sha256').update(String(a)).digest();
  const right = createHash('sha256').update(String(b)).digest();
  return timingSafeEqual(left, right);
}

/**
 * 请求带的密钥。
 * @param {import('node:http').IncomingMessage} request - 请求。
 * @returns {string} 密钥，或空串。
 */
function presentedKey(request) {
  const auth = String(request.headers.authorization || '');
  const bearer = /^bearer\s+(.+)$/i.exec(auth);
  if (bearer) return bearer[1].trim();
  const header = request.headers['x-api-key'];
  if (typeof header === 'string') return header.trim();
  return '';
}

/**
 * 监听地址是否是回环。
 * @param {string} host - 监听地址。
 * @returns {boolean} 是否只在本机。
 */
export function isLoopbackHost(host) {
  return host === '127.0.0.1' || host === '::1' || host === 'localhost';
}

/**
 * 本机的局域网地址，用于把可用 URL 展示给用户。
 * @returns {string[]} IPv4 地址（不含回环）。
 */
export function lanAddresses() {
  const found = [];
  for (const entries of Object.values(networkInterfaces())) {
    for (const entry of entries ?? []) {
      if (entry.family !== 'IPv4' || entry.internal) continue;
      found.push(entry.address);
    }
  }
  return found;
}

/**
 * 发一个 JSON 响应。
 * @param {import('node:http').ServerResponse} response - 响应。
 * @param {number} status - 状态码。
 * @param {object} body - 响应体。
 * @returns {void}
 */
function sendJson(response, status, body) {
  const payload = Buffer.from(JSON.stringify(body));
  response.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': payload.length,
    'access-control-allow-origin': '*',
  });
  response.end(payload);
}

/**
 * 写一块数据，必要时等待内核缓冲排空。
 *
 * `response.write()` 返回 false 表示发送缓冲已满，此时继续写只会把数据
 * 堆进进程内存：上游推得比客户端读得快时（慢消费者、暂停的 UI、移动网络），
 * 缓冲区会无界增长直到把宿主进程吃穿 —— 实测 160MiB 流 + 只读 64KiB 的客户端，
 * 网关 RSS 涨了 224MiB。等 `drain` 才能把压力反推回上游。
 * @param {import('node:http').ServerResponse} response - 响应。
 * @param {Uint8Array} chunk - 待写数据。
 * @returns {Promise<void>} 写完（或至少可以继续写）时 resolve。
 */
async function writeWithBackpressure(response, chunk) {
  // 客户端可能已断开（destroyed）：此时 write() 返回 false 且 drain/close/error 都不会再触发，
  // 继续等会永久挂起并泄漏上游流。直接抛错，交给上层走「已发头不换号」的收尾。
  if (response.destroyed || response.writableEnded) {
    throw Object.assign(new Error('client disconnected'), { status: 502, headersSent: response.headersSent === true });
  }
  if (response.write(chunk)) return;
  // 客户端断开时 'drain' 不会再来，'close' 会 —— 两者任一都放行，
  // 由调用方的 `response.destroyed` 判断决定是否继续。
  // 注意：用单个 Promise + 一次性摘掉全部监听，不能用 Promise.race([once,once])——
  // 落败那侧的 once 监听不会被移除，长流上每次背压都残留 2 个监听器直到连接关闭。
  await new Promise((resolve) => {
    const done = () => {
      response.off('drain', done);
      response.off('close', done);
      response.off('error', done);
      resolve();
    };
    response.once('drain', done);
    response.once('close', done);
    response.once('error', done);
  });
}

/**
 * 转发时要用的上游请求头。
 * @param {import('node:http').IncomingHttpHeaders} headers - 客户端请求头。
 * @param {string} key - 上游密钥。
 * @returns {Headers} 上游请求头。
 */
function upstreamHeaders(headers, key) {
  const out = new Headers();
  for (const [name, value] of Object.entries(headers)) {
    if (HOP_HEADERS.has(name) || value === undefined) continue;
    // 客户端的密钥只用于访问本网关，上游一律换成工作区自己的 PROXY_KEY
    if (name === 'authorization' || name === 'x-api-key') continue;
    // 路由头是本网关内部的约定，上游不认识它，不该收到
    if (name === 'x-cnb2api-account') continue;
    out.set(name, Array.isArray(value) ? value.join(', ') : String(value));
  }
  // 强制不压缩：转发响应时我们会丢掉上游的 content-encoding 再原样转发字节，
  // 若上游压缩过，字节就是 gzip 而头说没有，客户端会拿到乱码。
  out.set('accept-encoding', 'identity');
  if (key) out.set('authorization', `Bearer ${key}`);
  return out;
}

/**
 * 给一个异步可读流加「空闲超时」。
 *
 * 每次等下一块时开一个定时器；超过 `idleMs` 没有数据就 abort 整个请求。
 * 收到数据就重置 —— 所以「慢但持续」的流不会被误杀，只有真卡死才会。
 * @param {AsyncIterable<Uint8Array>} body - 上游响应体。
 * @param {number} idleMs - 空闲上限（毫秒）。
 * @param {AbortController} controller - 用于中断上游请求。
 * @param {object} [options] - 选项。
 * @param {boolean} [options.skipFirstIdle] - 首块不设空闲上限。
 * @returns {AsyncGenerator<Uint8Array>} 原始块。
 */
async function* withIdleTimeout(body, idleMs, controller, { skipFirstIdle = false } = {}) {
  const iterator = body[Symbol.asyncIterator]();
  let timer;
  let first = true;
  try {
    for (;;) {
      const next = iterator.next();
      if (skipFirstIdle && first) {
        // 首块之前是「上游正常排队生成第一个 token」的时间，可能远超 idle 阈值。
        // 这段不该用 idle 卡：卡住只会把健康的慢模型误判成故障、还给账号记冷却。
        // 它的兜底是调用方的 headTimer（upstreamTimeoutMs），语义上更贴切。
        first = false;
        const value = await next;
        if (value.done) return;
        yield value.value;
        continue;
      }
      first = false;
      const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
          controller.abort(Object.assign(new Error('upstream idle timeout'), { name: 'TimeoutError' }));
          reject(Object.assign(new Error('upstream idle timeout'), { name: 'TimeoutError' }));
        }, idleMs);
      });
      let result;
      try {
        result = await Promise.race([next, timeout]);
      } finally {
        clearTimeout(timer);
      }
      if (result.done) return;
      yield result.value;
    }
  } finally {
    // 提前退出（调用方不再读）时也要让上游停止，否则连接会一直挂着
    iterator.return?.().catch(() => {});
  }
}

/**
 * 读一个请求的 body。
 * @param {import('node:http').IncomingMessage} request - 请求。
 * @returns {Promise<Buffer>} body。
 */
async function readBody(request, limit = MAX_BODY_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += chunk.length;
    if (size > limit) {
      throw Object.assign(new Error(`请求体超过 ${Math.round(limit / 1024 / 1024)}MiB 上限`), {
        status: 413,
        tooLarge: true,
      });
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

/**
 * 判断一次失败是否值得换一个账号重试。
 * @param {unknown} error - 抛出的错误。
 * @returns {{retry: boolean, cooldown: boolean}} 是否换人、是否给这个账号记冷却。
 */
/** 从上游 429 响应体读 retry_after（如 {"retry_policy":{"retry_after":30}}），没有则 null。 */
export function retryAfterSeconds(text) {
  const m = /retry_after"?\s*:\s*(\d+)/.exec(String(text || ''));
  if (!m) return null;
  const n = Number(m[1]);
  return Number.isFinite(n) && n > 0 ? n : null;
}

export function classifyFailure(error) {
  const status = Number(error?.status);
  if (Number.isFinite(status) && status > 0) {
    // 429 是模型繁忙/全局限流，不是这个账号坏了：可以换账号试，但不要给账号记冷却。
    if (status === 429) return { retry: true, cooldown: false };
    return { retry: retryable(status), cooldown: retryable(status) };
  }
  // code 可能是字符串（ECONNRESET）也可能是数字（DOMException 的 23），
  // 超时还会把原因放在 name 里，所以两处都看。
  for (const candidate of [error?.code, error?.name, error?.cause?.code, error?.cause?.name]) {
    if (candidate && RETRYABLE_CODES.has(String(candidate))) return { retry: true, cooldown: true };
  }
  // 其它（调用方主动取消、400、序列化错误…）：换账号也一样
  return { retry: false, cooldown: false };
}

/**
 * 把底层异常翻成一句人能看懂的话。
 *
 * fetch 的网络失败统一是 `TypeError: fetch failed`，原样透给用户等于什么都没说：
 * 既看不出是连不上、超时还是密钥不对。与 lib/cnb.mjs 的 `describe()` 同一个口径。
 * @param {unknown} error - 捕获到的异常。
 * @returns {string} 人话。
 */
export function describeGatewayError(error) {
  const message = String(error?.message || error || '');
  if (!message) return '没有可用账号';
  for (const code of [error?.code, error?.cause?.code, error?.name, error?.cause?.name]) {
    const value = String(code || '');
    if (value === 'ECONNREFUSED') return '网关拒绝连接 · 工作区可能尚未监听';
    if (value === 'ENOTFOUND' || value === 'EAI_AGAIN') return '域名解析失败 · 检查网络';
    if (value === 'ETIMEDOUT' || value === 'UND_ERR_CONNECT_TIMEOUT' || value === 'TimeoutError'
      || value === 'UND_ERR_HEADERS_TIMEOUT') return '连接超时 · 工作区可能正在重启';
    if (value === 'ECONNRESET' || value === 'EPIPE' || value === 'UND_ERR_SOCKET') return '连接被断开';
  }
  if (/fetch failed/i.test(message)) return '连不上网关 · 工作区可能正在重启';
  return message;
}

/**
 * 建一个网关。它不持有地址状态，每次请求都问监视器要**现在**能用的那个。
 * @param {object} deps - 依赖。
 * @param {() => object|null} deps.pickMonitor - 取当前要用的监视器。
 * @param {(exclude: object) => object[]} deps.fallbacks - 备用监视器。
 * @param {() => string} deps.getKey - 取访问密钥。
 * @param {() => string} deps.getHost - 取监听地址。
 * @param {() => number} deps.getPort - 取监听端口。
 * @param {(line: string) => void} [deps.log] - 日志。
 * @returns {object} 网关。
 */
export function createGateway({
  pickMonitor,
  fallbacks = () => [],
  getKey = () => '',
  getHost = () => DEFAULT_HOST,
  getPort = () => DEFAULT_PORT,
  threshold = () => 5,
  noticeTemplate = () => '',
  /** 被限流（429）时的策略：'switch' 换账号（默认）/ 'stay' 保持原位交回调用方。 */
  onRateLimit = () => 'switch',
  /** 没有任何可用账号时，给调用方一句具体原因（没配 / 全低于保底线…）。 */
  unavailableReason = () => '',
  /** Anthropic /v1/messages：缺省/ claude-* 模型名映射到的配置模型。 */
  getDefaultModel = () => '',
  upstreamTimeoutMs = UPSTREAM_TIMEOUT_MS,
  upstreamIdleMs = UPSTREAM_IDLE_MS,
  maxBodyBytes = MAX_BODY_BYTES,
  log = () => {},
}) {
  let server = null;
  let listening = false;
  let wantStop = false;
  let host = DEFAULT_HOST;
  /** 回退用的临时监听地址；null 表示按 getHost() 来。 */
  let hostOverride = null;
  /** 回退用的临时监听端口；null 表示按 getPort() 来。 */
  let portOverride = null;
  let port = DEFAULT_PORT;
  const stats = { requests: 0, refused: 0, failures: 0, failovers: 0, startedAt: 0 };
  /**
   * 账号冷却簿：identity → { until, count, reason }。
   *
   * 只降权、不排除：额度可能刚好恢复，令牌可能刚好修好，永久拉黑会让
   * 「修好了却还是不用它」变成一个没法解释的故障。
   */
  const cooldowns = new Map();

  /**
   * 账号的冷却状态。
   * @param {object} monitor - 监视器。
   * @returns {{active: boolean, remainingMs: number, reason: string}} 状态。
   */
  function cooldownOf(monitor) {
    const row = cooldowns.get(monitor?.identity ?? monitor?.label);
    const now = Date.now();
    if (!row || row.until <= now) {
      if (row) cooldowns.delete(monitor?.identity ?? monitor?.label);
      return { active: false, remainingMs: 0, reason: '' };
    }
    return { active: true, remainingMs: row.until - now, reason: row.reason };
  }

  /**
   * 记一次失败；到阈值就进冷却。
   * @param {object} monitor - 监视器。
   * @param {string} reason - 失败原因（给人看）。
   * @returns {void}
   */
  function penalize(monitor, reason) {
    const key = monitor?.identity ?? monitor?.label;
    if (!key) return;
    const row = cooldowns.get(key) ?? { count: 0, until: 0, reason: '' };
    row.count += 1;
    row.reason = reason;
    if (row.count >= COOLDOWN_AFTER) row.until = Date.now() + COOLDOWN_MS;
    cooldowns.set(key, row);
    log(`账号 ${monitor.label} 进入冷却 ${Math.round(COOLDOWN_MS / 1000)}s · ${reason}`);
  }

  /**
   * 一个账号的余额状态。
   * @param {object} monitor - 监视器。
   * @returns {{remain: number, total: number, low: boolean}|null} 状态，取不到时 null。
   */
  function creditState(monitor) {
    const credit = monitor?.quotaCache?.ledger?.credit;
    if (!credit || !Number.isFinite(credit.total) || credit.total <= 0) return null;
    if (!Number.isFinite(credit.remain)) return null;
    const ratio = remainPercentOf(credit) ?? 100;
    const limit = Number.isFinite(Number(threshold())) ? Number(threshold()) : 5;
    const low = ratio < limit;
    return {
      remain: Math.round(credit.remain * 100) / 100,
      total: Math.round(credit.total * 100) / 100,
      low,
      // 自定义文案已渲染；调用方拿到的是成品句子，不必自己拼数字
      notice: low
        ? renderNotice(noticeTemplate(),
          noticeVars({ account: monitor?.label ?? '', ledger: monitor?.quotaCache?.ledger, threshold: limit }))
        : '',
    };
  }

  /**
   * 一次成功就清掉计数：偶发失败不该累积成永久降权。
   * @param {object} monitor - 监视器。
   * @returns {void}
   */
  function reward(monitor) {
    const key = monitor?.identity ?? monitor?.label;
    if (key) cooldowns.delete(key);
  }

  /**
   * 把一次请求转发到一个监视器。
   *
   * 先拿到响应头再决定要不要换账号：4xx/5xx 时 body 很小，读掉重试；
   * 2xx 时**边读边写**，绝不能整体缓冲 —— 缓冲会让流式输出变成等全部生成完
   * 才一次性吐出，对话就"卡住"了。
   * @param {import('node:http').IncomingMessage} request - 请求。
   * @param {import('node:http').ServerResponse} response - 响应。
   * @param {object} monitor - 目标监视器。
   * @param {string} path - 上游路径（含查询）。
   * @param {Buffer} body - 请求体。
   * @returns {Promise<boolean>} 是否已经把响应交给调用方。
   */
  async function forward(request, response, monitor, path, body) {
    // 不在这里重复探测：监视器已经在巡检里维护了地址与可达性，
    // 每个候选再探一次只是浪费一次往返。地址缺失时才补一次 sync。
    if (!monitor.url) {
      await monitor.sync('gateway').catch(() => {});
      if ((!monitor.url || !monitor.reachable) && monitor.starting) {
        await monitor.waitUntilReady(60_000).catch(() => {});
      }
      if (!monitor.url) return false;
    } else if (!monitor.reachable && monitor.starting) {
      await monitor.waitUntilReady(60_000).catch(() => {});
    }

    // 超时只管「拿到响应头（含首个字节）」这一段。拿到之后立刻清掉定时器，
    // 否则长回答会在这里被拦腰切断（AbortSignal.timeout 会连流一起 abort）。
    //
    // 注意 fetch 的 resolve 时机：undici 在**响应头到达时**就 resolve（实测 ~20ms，
    // 与首字节无关）。因此从 resolve 到首块到手是一段无保护窗口，仍由 headTimer 兜底：
    // 上游发完头就不说话时会在 upstreamTimeoutMs 后 abort。拿到首块之后才交给
    // withIdleTimeout 用更短的 upstreamIdleMs 判定「发了头却迟迟不给数据」。
    const controller = new AbortController();
    const headTimer = setTimeout(() => {
      controller.abort(Object.assign(new Error('upstream timeout'), { name: 'TimeoutError' }));
    }, upstreamTimeoutMs);
    let upstream;
    try {
      upstream = await fetch(`${monitor.url}${path}`, {
        method: request.method,
        headers: upstreamHeaders(request.headers, monitor.proxyKey),
        body: body.length > 0 ? body : undefined,
        redirect: 'manual',
        signal: controller.signal,
      });
    } catch (error) {
      clearTimeout(headTimer);
      throw error;
    }

    // 值得换一个账号再试的状态：先把小响应读完，把上游的原话带上，
    // 免得用户只看到「502」而不知道是额度问题还是密钥问题。
    if (retryable(upstream.status) || upstream.status === 400 || upstream.status === 422) {
      // 400/422 不换账号（请求本身有问题），但原话要透出去 ——
      // 否则用户只看到"400"，不知道是模型名错了还是参数不认识。
      //
      // 这段读取必须仍然受 headTimer 保护：上游可能回了 500 的头却卡住不发正文
      // （或只发一半），此前这里在 finally 里已经清掉定时器，于是 `await text()`
      // 会无限期挂住 —— 一个 500 就能把整个网关拖成静默挂死。
      let text = '';
      try {
        text = await upstream.text();
      } catch {
        // 读正文失败（超时/断开）不该盖掉状态码：状态码本身就够定位了
        text = '';
      } finally {
        clearTimeout(headTimer);
      }
      const next = Object.assign(new Error(`upstream ${upstream.status}`), {
        status: upstream.status,
        text,
      });
      throw next;
    }
    // 注意：这里**不能** clearTimeout(headTimer) —— 首块还没到手，
    // 从「头到达」到「首字节」之间仍归它管（见下方延迟写头处的说明）。

    const headers = {};
    for (const [name, value] of upstream.headers) {
      if (HOP_HEADERS.has(name) || name === 'content-encoding') continue;
      headers[name] = value;
    }
    headers['access-control-allow-origin'] = '*';
    // 余额状态随每个响应带出去：调用方（界面、脚本）在对话开始前
    // 就能看到快到线了，而不是等 402 才反应过来。
    const credit = creditState(monitor);
    if (credit) {
      headers['x-cnb2api-credit-remain'] = String(credit.remain);
      headers['x-cnb2api-credit-total'] = String(credit.total);
      if (credit.low) headers['x-cnb2api-credit-low'] = '1';
      // 自定义提醒：HTTP 头只能是 ASCII，所以做 percent-encoding，
      // 调用方用 decodeURIComponent 还原。没配自定义文案时不下发。
      if (credit.low && credit.notice) {
        headers['x-cnb2api-credit-notice'] = encodeURIComponent(credit.notice);
      }
    }
    // **先不写响应头**：等第一块数据到手再写。
    //
    // 为什么要等：响应头一旦发出，就只能把连接销毁，不能换账号重试。
    // 而「上游回了 200/头却一个字节都不给」是真实会发生的（模型排队卡住、
    // 上游进程半死）。此时若能换账号，用户拿到的是完整回答；否则拿到的是
    // 「零个数据事件的 200 + 断线」—— 看起来像模型什么都没说。
    // 延迟写头不改变正常行为：首个 chunk 与头是同一个 tick 内发出的。
    //
    // 注意 `headTimer` **还没清**：undici 的 fetch 在响应头到达时就 resolve
    // （实测 ~20ms，与首字节无关），所以从这里到首块到手之间是一段无保护窗口。
    // 把它交给 `withIdleTimeout` 也不对 —— 那段是「上游正常排队生成首个 token」
    // 的时间，用更短的 idle 去卡会把健康账号误判成故障。这个窗口仍归 headTimer
    // 管（上限是 upstreamTimeoutMs），首块到手后才切成 idle 语义。
    const iterator = upstream.body ? withIdleTimeout(upstream.body, upstreamIdleMs, controller, { skipFirstIdle: true }) : null;
    let first = { done: true, value: undefined };
    if (iterator) {
      try {
        first = await iterator.next();
      } catch (error) {
        clearTimeout(headTimer);
        // 还没发出任何字节：可以安全地交给下一个账号
        throw Object.assign(new Error(`stream from ${monitor.label} broke before first byte: ${error?.message || error}`), {
          status: 502,
        });
      }
    }
    clearTimeout(headTimer);

    // 零字节响应：上游说 200 却什么都没给（content-length: 0 / 上游直接 end）。
    // 这与「发完头卡住」一样是「这个账号没给东西」，应该换一个再试，
    // 而不是把空 200 原样交给调用方 —— 那看起来像「模型什么都没说」。
    if (first.done) {
      // HEAD、204、304 合法地没有正文：正常结束，别当「账号没给东西」去换号。
      const status = Number(upstream.status);
      const noBody = String(request.method || '').toUpperCase() === 'HEAD' || status === 204 || status === 304;
      if (noBody) {
        response.writeHead(upstream.status, headers);
        response.end();
        return true;
      }
      throw Object.assign(new Error(`upstream ${monitor.label} returned an empty body`), { status: 502 });
    }

    response.writeHead(upstream.status, headers);
    // 逐块转发：SSE 的实时性就靠这一句。空闲超时防止「上游不说话也不断开」。
    try {
      await writeWithBackpressure(response, first.value);
      for await (const chunk of iterator) {
        if (response.destroyed) break;
        await writeWithBackpressure(response, chunk);
      }
    } catch (error) {
      // 响应头已经发出去了，换账号会在同一条流里写第二份内容。
      // 这里必须**销毁**连接：正常 end() 会让调用方以为「回答就这么短」，
      // 而实际是被截断的 —— 悄悄截断比报错危险得多。
      const broken = Object.assign(new Error(`stream from ${monitor.label} broke: ${error?.message || error}`), {
        status: 502,
        headersSent: true,
      });
      response.destroy(broken);
      throw broken;
    }
    response.end();
    return true;
  }

  /**
   * 处理一次请求。
   * @param {import('node:http').IncomingMessage} request - 请求。
   * @param {import('node:http').ServerResponse} response - 响应。
   * @returns {Promise<void>} 完成。
   */
  async function handle(request, response) {
    stats.requests += 1;
    // 只接受 origin-form（`/v1/...`）的请求行。absolute-form
    // （`GET http://evil.example/internal/admin`，代理场景常见）会让
    // `new URL()` 丢掉 base、把 pathname 换成那个外部 URI 的路径 ——
    // 于是任何持有密钥的客户端都能让网关向上游请求任意路径。故这里只接受 `/` 开头的
    // origin-form，absolute-form 一律拒绝。
    const rawUrl = String(request.url || '');
    if (!rawUrl.startsWith('/')) {
      stats.failures += 1;
      sendJson(response, 400, {
        ok: false,
        reason: '请求行必须是 / 开头的路径（不支持绝对地址形式）',
      });
      return;
    }
    const url = new URL(rawUrl, 'http://localhost');

    // 免密钥健康检查（与 Android GatewayServer 的 GET /health 对齐；只回 {status:'ok'}，无敏感信息）
    if (url.pathname === '/health' && (request.method === 'GET' || request.method === 'HEAD')) {
      sendJson(response, 200, { status: 'ok' });
      return;
    }

    if (request.method === 'OPTIONS') {
      response.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type, x-api-key, x-cnb2api-account',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      response.end();
      return;
    }

    const key = String(getKey() || '');
    const isAnthropicPath = url.pathname === '/v1/messages';
    const authFail = (message) => sendJson(response, 401, isAnthropicPath
      ? { type: 'error', error: { type: 'authentication_error', message } }
      : { ok: false, reason: message });
    const anthropicFail = (status, message) => sendJson(response, status, isAnthropicPath
      ? { type: 'error', error: { type: status === 429 ? 'rate_limit_error' : status === 400 ? 'invalid_request_error' : 'api_error', message: String(message || '') } }
      : { ok: false, reason: message });
    if (!key) {
      stats.refused += 1;
      authFail('网关没有设置访问密钥 · 在插件设置里生成或填写一个');
      return;
    }
    const presented = presentedKey(request);
    if (!presented) {
      stats.refused += 1;
      authFail('缺少访问密钥 · 加 Authorization: Bearer <key>，或 x-api-key: <key>');
      return;
    }
    if (!sameSecret(presented, key)) {
      stats.refused += 1;
      authFail('访问密钥不正确 · 用插件设置里显示的那个');
      return;
    }

    let path = `${url.pathname}${url.search}`;
    let body;
    try {
      body = ['GET', 'HEAD'].includes(String(request.method))
        ? Buffer.alloc(0)
        : await readBody(request, maxBodyBytes);
    } catch (error) {
      if (error?.tooLarge) {
        anthropicFail(413, error.message);
        return;
      }
      throw error;
    }

    // Anthropic Messages 兼容：/v1/messages → 转 OpenAI chat/completions（对齐 android-cnb2api）
    const isAnthropic = url.pathname === '/v1/messages' && String(request.method).toUpperCase() === 'POST';
    let anthropicModel = '';
    let anthropicStream = false;
    let anthropicRes = null;
    if (isAnthropic) {
      let reqJson = null;
      try { reqJson = JSON.parse(body.toString('utf8')); } catch { /* null */ }
      if (!reqJson || typeof reqJson !== 'object') {
        sendJson(response, 400, { type: 'error', error: { type: 'invalid_request_error', message: '不是合法的 JSON' } });
        return;
      }
      anthropicModel = String(reqJson.model || '');
      anthropicStream = reqJson.stream === true;
      const fallback = String(getDefaultModel() || '').trim() || 'deepseek-v4.1-flash';
      path = `/v1/chat/completions${url.search}`;
      body = Buffer.from(JSON.stringify(anthropicToOpenAI(reqJson, fallback)));
      anthropicRes = anthropicStream ? createAnthropicStreamResponse(response, anthropicModel || '') : createCaptureResponse();
    }

    // 显式指定账号优先，其次按可用性挑 —— 不能永远取第一个：
    // 多账号下第一个往往正是额度用尽的那个。
    const wanted = String(request.headers['x-cnb2api-account'] || '').trim();
    // pickMonitor 只调一次：它每次都可能返回不同的监视器（额度/状态在变），
    // 调两次会让「首选」和「备用列表的排除项」不是同一个账号。
    const primary = pickMonitor();
    const all = [primary, ...fallbacks(primary)].filter(Boolean);
    const ordered = wanted
      ? [...all].sort((a, b) => Number(b.repo === wanted || b.label === wanted)
        - Number(a.repo === wanted || a.label === wanted))
      : all;
    const candidates = [];
    for (const monitor of ordered) if (!candidates.includes(monitor)) candidates.push(monitor);

    // 显式点名了一个账号，但它当前不可用（低于保底线 / 不可达）：如实拒绝，
    // 不要悄悄改用别的账号 —— 调用方以为走了 A，实际写到了 B 的额度里。
    if (wanted && candidates.length > 0
      && !candidates.some((m) => m.repo === wanted || m.label === wanted)) {
      stats.failures += 1;
      anthropicFail(503, `指定的账号 ${wanted} 当前不可用（低于保底线、不可达或未运行）`);
      return;
    }

    if (candidates.length === 0) {
      stats.failures += 1;
      // 「没配账号」和「都低于保底线」是两回事，说清楚用户才知道该去做什么
      const why = String(unavailableReason() || '').trim();
      anthropicFail(503, why || '尚未配置 CNB 账号 · 在插件设置里添加一个');
      return;
    }

    // 冷却中的账号排到最后，但仍然会试 —— 额度可能刚好恢复。
    // 显式点名要某个账号时不打乱它的位置：用户的意思比启发式更准。
    const ranked = wanted
      ? candidates
      : [...candidates].sort((a, b) => Number(cooldownOf(a).active) - Number(cooldownOf(b).active));

    let lastError = null;
    // 已经失败过的账号数：用它判断「这一次成功之前是不是换过账号」。
    // 之前只在 catch 分支自增，而 forward() 返回 false（账号没有可用地址）
    // 那条路不经过 catch —— 于是真实发生的 A→B 切换不计入 failovers。
    let failed = 0;
    let lastMonitor = null;
    for (const monitor of ranked) {
      lastMonitor = monitor;
      try {
        const target = anthropicRes ? anthropicRes.res : response;
        if (await forward(request, target, monitor, path, body)) {
          if (anthropicRes && (anthropicRes.statusCode < 200 || anthropicRes.statusCode >= 300)) {
            const raw = anthropicRes.text || '';
            let message = raw.slice(0, 300);
            try { const j = JSON.parse(raw); message = (j && j.error && (j.error.message || j.error.type)) || (j && j.message) || message; } catch { /* keep */ }
            sendJson(response, anthropicRes.statusCode, { type: 'error', error: { type: anthropicRes.statusCode === 429 ? 'rate_limit_error' : 'api_error', message: String(message || 'upstream error') } });
            stats.failures += 1;
            return;
          }
          reward(monitor);
          if (failed > 0) stats.failovers += 1;
          if (anthropicRes && !anthropicStream) {
            const shownModel = anthropicModel || '';
            let parsed = null;
            try { parsed = JSON.parse(anthropicRes.text); } catch { /* null */ }
            sendJson(response, 200, openAIToAnthropic(parsed, shownModel || (parsed && parsed.model) || ''));
          }
          // 流式：createAnthropicStreamResponse 已在 forward 期间边到边写出 Anthropic SSE 并 end()
          return;
        }
        lastError = new Error(monitor.lastError || '网关地址不可用');
        penalize(monitor, lastError.message);
        failed += 1;
      } catch (error) {
        lastError = error;
        // 被限流且配置为「保持原位」：不换账号、不记冷却，把 429 交回调用方重试。
        if (Number(error?.status) === 429 && onRateLimit() === 'stay') break;
        const verdict = classifyFailure(error);
        // 响应已发出（多为客户端中断导致的下游写失败）：不换号、也不再给账号记冷却。
        if (verdict.cooldown && !error?.headersSent) penalize(monitor, error?.message || String(error));
        // 响应头已经发出去了：换账号会在同一条流里写第二份内容
        if (error?.headersSent) break;
        // 还没写出任何字节就失败了：无论错误是否「可重试」，都已经试过这个账号
        failed += 1;
        if (!verdict.retry) break;
      }
    }

    stats.failures += 1;
    if (response.headersSent) {
      // 流式中途失败已 destroy 过：别再对已销毁的响应 end()（会抛 ERR_STREAM_DESTROYED）
      if (!response.destroyed && !response.writableEnded) response.end();
      return;
    }
    const detail = lastError?.text ? pickMessage(lastError.text) : '';
    // 请求本身有错（400/422）时原样返回该状态码：改写成 503 会让调用方
    // 以为是服务不可用、去重试一个注定失败的请求。
    const upstreamStatus = Number(lastError?.status);
    const badRequest = upstreamStatus === 400 || upstreamStatus === 422;
    // 限流保留 429 语义交回调用方退避，不要改写成 503（否则客户端不会退避、只会狂重试）。
    const rateLimited = upstreamStatus === 429;
    const retryAfter = retryAfterSeconds(lastError?.text || detail);
    const status = badRequest || rateLimited ? upstreamStatus : 503;
    const failReason = badRequest
      ? `cnb2api 拒绝了这次请求 · ${detail || lastError?.message || ''}`
      : rateLimited
        ? `cnb2api 上游限流（429）· ${detail || lastError?.message || ''}`
        : `cnb2api 不可用 · ${describeGatewayError(lastError)}`;
    if (isAnthropicPath) { anthropicFail(status, failReason); return; }
    sendJson(response, status, {
      ok: false,
      reason: failReason,
      ...(detail && !badRequest ? { upstream: detail } : {}),
      hint: lastMonitor?.creditExhausted
        ? '额度补足后工作区会自动启动'
        : rateLimited
          ? `上游模型繁忙（429）· ${retryAfter ? `约 ${retryAfter} 秒后重试` : '稍候重试'}，或切换到其它模型`
          : (upstreamStatus === 401 || upstreamStatus === 403)
            ? '检查账号的 PROXY_KEY 与令牌权限（account-engage:r / repo-cnb-trigger:r）'
            : badRequest
              ? '请求格式有问题 · 检查模型名与参数'
              : '工作区可能正在重启或网络不通 · 稍等几秒重试，或在账号页点「刷新」',
    });
  }

  /**
   * 在给定端口上开始监听，占用则顺延。
   * @param {number} attempt - 已经尝试的次数。
   * @returns {Promise<void>} 绑定完成。
   */
  function listen(attempt = 0) {
    const configured = Number(portOverride ?? getPort());
    // 0 = 让内核分配空闲端口（测试与「随便找个端口」的场景）
    const wantPort = configured === 0 ? 0 : (configured || DEFAULT_PORT);
    const tryPort = wantPort === 0 ? 0 : wantPort + attempt;
    return new Promise((resolve, reject) => {
      const candidate = http.createServer((request, response) => {
        handle(request, response).catch((error) => {
          stats.failures += 1;
          if (!response.headersSent) {
            sendJson(response, 500, { ok: false, reason: error?.message || 'gateway error' });
          } else {
            response.end();
          }
        });
      });
      candidate.once('error', (error) => {
        if (error?.code === 'EADDRINUSE' && tryPort !== 0 && attempt + 1 < PORT_TRIES) {
          // 这个 candidate 已经 bind 失败、不会再监听，但它的句柄仍挂在
          // 事件循环上。不显式 close 的话，每跳过一个端口就泄漏一个 server ——
          // 默认端口 41729 常被占用，这是常态路径而不是边角。
          candidate.close(() => {});
          listen(attempt + 1).then(resolve, reject);
          return;
        }
        reject(error);
      });
      candidate.listen(tryPort, host, () => {
        server = candidate;
        // 传 0 时由内核分配，实际端口只能问 socket 要
        port = candidate.address().port;
        listening = true;
        // 不因为这个监听套接字把宿主进程钉住：DSH 自己有事件循环，
        // 而测试/CLI 场景下没它就该能正常退出
        candidate.unref?.();
        resolve();
        // start() 还没返回就被 stop() 了：这里补一次停止，
        // 否则监听套接字会一直活着，进程退不出去
        if (wantStop) {
          wantStop = false;
          candidate.close();
          server = null;
          listening = false;
        }
      });
    });
  }

  return {
    /**
     * 启动网关。
     *
     * 监听非回环地址时**必须有密钥**：没有鉴权的 0.0.0.0 等于把用户的额度
     * 开放给整个局域网。
     * @returns {Promise<{port: number, host: string}>} 实际监听。
     */
    async start() {
      if (listening) return { port, host };
      host = hostOverride || String(getHost() || DEFAULT_HOST);
      if (!isLoopbackHost(host) && !String(getKey() || '')) {
        throw new Error('监听局域网地址前必须先设置访问密钥');
      }
      await listen();
      stats.startedAt = Date.now();
      log(`网关已监听 ${host}:${port}`);
      return { port, host };
    },

    /**
     * 停止网关。
     * @returns {Promise<void>} 完成。
     */
    async stop() {
      if (!server && !listening) {
        // 可能正处在 start() 中间：记下来，绑定完成后立刻关掉
        wantStop = true;
        return;
      }
      const current = server;
      server = null;
      listening = false;
      await new Promise((resolve) => {
        // server.close() 只是停止接受新连接，要等**所有既有连接**结束才回调。
        // 而本网关承载 SSE 长流（可能持续数分钟），期间 close() 永不回调 ——
        // 改监听地址触发的 restart() 会被卡死在这里。所以关掉监听后主动断开
        // 既有连接：网关是被我们独占的进程内服务，没有「温和排空」的必要。
        current.close(() => resolve());
        current.closeAllConnections?.();
      });
    },

    /**
     * 用指定监听地址临时重启一次（与配置里的地址无关）。
     *
     * 主要用在「监听局域网地址绑定失败」时退回回环地址，保证仍有一个可用端点。
     * @param {string} next - 临时监听地址。
     * @returns {Promise<void>} 完成。
     */
    async restartOn(next) {
      const previous = hostOverride;
      hostOverride = String(next || '127.0.0.1');
      try {
        await this.restart();
      } finally {
        // 只让这一次生效：之后仍按 getHost() 来
        hostOverride = previous;
      }
    },

    /** 端口被占用等原因换了端口后重启。 */
    async restart() {
      // 记住旧地址：新地址绑不上时（IP 写错、端口被占满到 PORT_TRIES 之外）
      // 必须回退。否则 stop() 已经销毁了旧监听，网关切底停摆，而调用方
      // 只会显示「发布失败」——用户所有对话立刻失败，且不会自动恢复。
      const previousHost = host;
      // 回退目标是「上次能用的 host + 上次能用的**实际**端口」：
      // 配 0（内核分配）或端口顺延后，配置端口并不是当时真正在用的那个，
      // 拿配置端口回退会撞上同一个占用区间，回退等于没做。
      const previousPort = port;
      const wasListening = listening;
      await this.stop();
      // stop() 在「当前未监听」时只会置 wantStop 标记（那是给 stop-during-start 用的）。
      // 这里是重启，紧接着要 start()，必须清掉该标记，否则 listen 回调会立刻把刚建好的
      // 监听关掉，导致重启后反而不再监听。
      wantStop = false;
      try {
        await this.start();
      } catch (error) {
        // 回退：用原来那个能用的地址再起一次，保住「有一个可用端点」这个前提
        if (wasListening) {
          try {
            hostOverride = previousHost;
            portOverride = previousPort;
            await this.start();
            // 回退成功后端口可能已被内核重新分配（配置 0 或顺延），日志用**实际**端口
            log(`新地址绑定失败 · 已回退到 ${hostOverride || host}:${port}`);
            return;
          } catch { /* 回退也失败：保持抛错，由调用方显示 */ }
          finally { hostOverride = null; portOverride = null; }
        }
        throw error;
      }
    },

    /**
     * 给调用方用的基址。
     * @param {string} [address] - 指定地址，缺省用回环。
     * @returns {string} 形如 `http://127.0.0.1:41729/v1`。
     */
    baseUrl(address = '127.0.0.1') {
      return `http://${address}:${port}/v1`;
    },

    /**
     * 当前状态。
     * @returns {object} 状态快照。
     */
    status() {
      const cooling = {};
      for (const [key, row] of cooldowns) {
        if (row.until > Date.now()) cooling[key] = { remainingMs: row.until - Date.now(), reason: row.reason };
      }
      return {
        cooling,
        listening,
        host,
        port,
        baseUrl: this.baseUrl(),
        lan: lanAddresses().map((address) => this.baseUrl(address)),
        ...stats,
      };
    },
  };
}
