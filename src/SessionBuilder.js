const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const { fetch, Agent } = require("undici");
const { stringify } = require("qs");
const Constants = require("./Constants");

const TOKEN_FILENAME = ".wbaas_token";
const PACKAGE_TOKEN_FILE = path.resolve(__dirname, "..", TOKEN_FILENAME);
const DEVICE_ID_FILE = path.resolve(__dirname, "../.deviceid");
let cachedDeviceId;

/**
 * Возвращает стабильный deviceid, кешируя его в памяти и файле `.deviceid`.
 *
 * Воспроизводит алгоритм фронтенда WB (sessionService.getSession):
 * `site_` + UUID v4 без дефисов. На сайте значение хранится в
 * localStorage["wbx__sessionID"]; здесь — в файле, чтобы id был
 * постоянным между запусками.
 *
 * @returns {string}
 */
function getDeviceId() {
  if (cachedDeviceId) return cachedDeviceId;

  try {
    const cached = fs.readFileSync(DEVICE_ID_FILE, "utf8").trim();
    if (/^site_[0-9a-f]{32}$/.test(cached)) {
      cachedDeviceId = cached;
      return cachedDeviceId;
    }
  } catch {}

  const deviceId = `site_${crypto.randomUUID().replace(/-/g, "")}`;
  cachedDeviceId = deviceId;
  try {
    fs.writeFileSync(DEVICE_ID_FILE, deviceId, "utf8");
  } catch {}
  return deviceId;
}

const noopLogger = {
  debug() {},
  info() {},
  warn() {},
  error() {},
};

function defaultRequestLogger({ method, url, body }) {
  const suffix = body === undefined ? "" : `  ${JSON.stringify(body)}`;
  console.log(`  -> ${method.padEnd(4)} ${url}${suffix}`);
}

function createHttpError(status, url, method, data) {
  const wbError = Constants.WB_ERRORS_BY_STATUS[status];
  const message = wbError
    ? `${wbError.message}: ${status}`
    : `Request failed with status code ${status}`;
  const err = new Error(message);
  if (wbError) {
    err.name = wbError.name;
    err.code = wbError.code;
  }
  err.response = data === undefined ? { status } : { status, data };
  err.config = { url, method };
  return err;
}

const MAX_TIMER_DELAY = 0x7fffffff;
const HTTP_DATE_FORMATS = [
  /^[A-Za-z]{3}, \d{2} [A-Za-z]{3} \d{4} \d{2}:\d{2}:\d{2} GMT$/,
  /^[A-Za-z]+, \d{2}-[A-Za-z]{3}-\d{2} \d{2}:\d{2}:\d{2} GMT$/,
  /^[A-Za-z]{3} [A-Za-z]{3} (?: \d|\d{2}) \d{2}:\d{2}:\d{2} \d{4}$/,
];

async function sleep(ms) {
  // Node's timers turn anything above MAX_TIMER_DELAY into a 1 ms wait.
  while (ms > 0) {
    const delay = Math.min(ms, MAX_TIMER_DELAY);
    await new Promise(resolve => setTimeout(resolve, delay));
    ms -= delay;
  }
}

function getRetryDeadline(response) {
  const { TOO_MANY_REQUESTS, SERVICE_UNAVAILABLE } = Constants.HTTP_STATUS;
  if (response.status !== TOO_MANY_REQUESTS && response.status !== SERVICE_UNAVAILABLE) return undefined;

  const value = response.headers.get("retry-after")?.trim();
  if (!value) return undefined;
  if (/^\d+$/.test(value)) {
    const deadline = Date.now() + Number(value) * 1000;
    return Number.isSafeInteger(deadline) ? deadline : undefined;
  }
  if (!HTTP_DATE_FORMATS.some(format => format.test(value))) return undefined;

  // The obsolete asctime format omits the time zone, but HTTP dates are UTC.
  const deadline = Date.parse(value.endsWith("GMT") ? value : `${value} GMT`);
  return Number.isNaN(deadline) ? undefined : deadline;
}

function defaultRetryCondition(ctx) {
  return ctx.status === Constants.HTTP_STATUS.TOO_MANY_REQUESTS ||
    ctx.status >= Constants.HTTP_STATUS.INTERNAL_SERVER_ERROR ||
    Boolean(ctx.error);
}

async function readResponseData(response, responseType = "auto") {
  if (responseType === "text") {
    return response.text();
  }
  if (responseType === "json") {
    return response.json();
  }

  const contentType = response.headers.get("content-type") || "";
  if (contentType.includes("application/json")) {
    return response.json();
  }

  const text = await response.text();
  const trimmed = text.trimStart();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(text); } catch { return text; }
  }
  return text;
}

const WB_WEB_ORIGIN = "https://www.wildberries.ru";

// Домены из исходников WB (urls.json), для которых подтверждён proxy-путь /__internal/<subdomain>/
const PROXY_DOMAINS = new Set([
  "catalog", "search", "card", "suggests",
  "recom", "meta", "banners", "user-geo-data",
  "u-catalog", "u-search", "u-card", "u-suggests",
  "u-recom", "search-tags", "u-search-tags",
]);

function toProxyUrl(url) {
  return url.replace(
    /^https:\/\/([\w-]+)\.wb\.ru\//,
    (match, subdomain) =>
      PROXY_DOMAINS.has(subdomain)
        ? `${WB_WEB_ORIGIN}/__internal/${subdomain}/`
        : match
  );
}

class Session {
  constructor(config) {
    this._config = config;
    this._logger = config.logger || noopLogger;
    this._requestLogger = config.requestLogger || null;
    this._agent = new Agent({
      keepAliveTimeout: 30000,
      keepAliveMaxTimeout: 30000,
      connections: config.maxSockets,
    });
    this._requestSlots = new Map();
    this.defaults = {
      headers: { common: {} },
    };
  }

  _hasToken() {
    return !!(this._antibotCookie || this.defaults.headers.common["Cookie"]);
  }

  resolveUrl(url) {
    return this._hasToken() ? toProxyUrl(url) : url;
  }

  _logRequest(method, url, body) {
    if (!this._requestLogger) return;
    const event = body === undefined ? { method, url } : { method, url, body };
    this._requestLogger(event);
  }

  _requestHeaders(url, headers, omitCookies = false) {
    const merged = {
      ...this._config.headers,
      ...this.defaults.headers.common,
      ...headers,
    };
    const cookieHeaders = Object.keys(merged).filter(name => name.toLowerCase() === "cookie");

    if (omitCookies) {
      for (const name of cookieHeaders) delete merged[name];
    } else if (this._antibotCookie && cookieHeaders.length === 0) {
      const target = URL.parse(url);
      if (target?.protocol === "https:" && target.origin === WB_WEB_ORIGIN) {
        merged.Cookie = this._antibotCookie;
      }
    }

    return merged;
  }

  async _acquireRequestSlot(origin) {
    let slots = this._requestSlots.get(origin);
    if (!slots) {
      slots = { active: 0, waiting: [] };
      this._requestSlots.set(origin, slots);
    }

    if (slots.active < this._config.maxSockets) {
      slots.active++;
    } else {
      await new Promise(resolve => slots.waiting.push(resolve));
    }

    return () => {
      const next = slots.waiting.shift();
      if (next) {
        next();
      } else if (--slots.active === 0) {
        this._requestSlots.delete(origin);
      }
    };
  }

  /** @returns {Promise<{status: number, data: any}>} */
  async get(url, options = {}) {
    const { params = {}, headers = {}, retryOptions, responseType = "auto", omitCookies = false } = options;

    const resolved = this.resolveUrl(url);
    const queryString = Object.keys(params).length
      ? "?" + stringify(params, { arrayFormat: "comma" })
      : "";
    const fullUrl = resolved + queryString;
    this._logRequest("GET", fullUrl);

    // DeviceId браузер шлёт только для запросов к www.wildberries.ru,
    // куда и проксируются __internal-эндпойнты. Признак — URL был переписан.
    const isInternal = resolved !== url;

    const mergedHeaders = this._requestHeaders(fullUrl, {
      ...(isInternal ? { deviceid: getDeviceId() } : {}),
      ...headers,
    }, omitCookies);

    return this._request("get", url, fullUrl, { headers: mergedHeaders, retryOptions, responseType });
  }

  /** @returns {Promise<{status: number, data: any}>} */
  async post(url, body, options = {}) {
    const { headers = {}, retryOptions } = options;
    this._logRequest("POST", url, body);

    const mergedHeaders = this._requestHeaders(url, {
      "Content-Type": "application/json",
      ...headers,
    });

    return this._request("post", url, url, { headers: mergedHeaders, body, retryOptions });
  }

  async _request(method, url, requestUrl, { headers, body, retryOptions, responseType }) {
    const { maxSockets, timeout } = this._config;
    const target = typeof requestUrl === "string" || requestUrl instanceof URL ? URL.parse(requestUrl) : null;
    const limitRequests = (target?.protocol === "http:" || target?.protocol === "https:") &&
      Number.isFinite(maxSockets) && maxSockets > 0;
    const retries = retryOptions?.retries ?? this._config.retries;
    const retryCondition = retryOptions?.retryCondition ?? defaultRetryCondition;

    let lastError;
    let retryDeadline;
    for (let attempt = 0; attempt <= retries; attempt++) {
      if (attempt > 0) {
        const delay = retryDeadline === undefined
          ? Math.min(Math.pow(2, attempt) * 1000 + Math.random() * 1000, 10000)
          : Math.max(0, retryDeadline - Date.now());
        this._logger.debug("Retry attempt", { attempt, url });
        await sleep(delay);
      }

      const release = limitRequests ? await this._acquireRequestSlot(target.origin) : undefined;
      const startTime = Date.now();
      let response;
      try {
        try {
          response = await fetch(requestUrl, {
            method: method.toUpperCase(),
            headers,
            ...(method === "post" ? { body: JSON.stringify(body) } : {}),
            dispatcher: this._agent,
            signal: AbortSignal.timeout(timeout),
          });
        } catch (error) {
          lastError = error;
          if (attempt >= retries || !retryCondition({ status: null, error, attempt, url, method })) {
            error.config = { url, method };
            throw error;
          }
          retryDeadline = undefined;
          continue;
        }

        const duration = Date.now() - startTime;
        if (method === "get" && duration > 5000) {
          this._logger.warn("Slow request detected", { url, duration });
        }

        if (response.status >= 200 && response.status < 300) {
          const data = await readResponseData(response, responseType);
          return { status: response.status, data };
        }

        const shouldRetry =
          attempt < retries &&
          retryCondition({ status: response.status, error: null, attempt, url, method });
        retryDeadline = shouldRetry ? getRetryDeadline(response) : undefined;
        const data = await readResponseData(response, responseType);
        lastError = createHttpError(response.status, url, method, data);
        if (!shouldRetry) {
          this._logger.error("Request failed", { url, status: response.status, data });
          throw lastError;
        }
      } finally {
        // A callback can throw before the response body has been consumed.
        if (response?.body && !response.bodyUsed) {
          await response.body.cancel().catch(() => {});
        }
        release?.();
      }
    }

    if (lastError) {
      lastError.config = { url, method };
      throw lastError;
    }
  }
}

class SessionBuilder {
  static create(options = {}) {
    const config = {
      timeout: options.timeout || 30000,
      retries: options.retries ?? 3,
      maxSockets: options.maxSockets || 10,
      logger: options.logger || noopLogger,
      requestLogger: options.requestLogger || (options.logRequests ? defaultRequestLogger : null),
      headers: {
        "User-Agent": options.userAgent || Constants.USERAGENT,
        "Accept-Encoding": "gzip, deflate, br",
        "Accept": "application/json, text/plain, */*",
        "Accept-Language": "en-US,en;q=0.9,ru;q=0.8",
        "Origin": "https://www.wildberries.ru",
        "Referer": "https://www.wildberries.ru/",
        "Cache-Control": "no-cache",
      },
    };
    return new Session(config);
  }

  static readToken() {
    const envToken = process.env.WBAAS_TOKEN;
    if (envToken?.trim()) return envToken;

    const projectTokenFile = path.resolve(process.cwd(), TOKEN_FILENAME);
    for (const tokenFile of new Set([projectTokenFile, PACKAGE_TOKEN_FILE])) {
      try {
        const data = JSON.parse(fs.readFileSync(tokenFile, "utf8"));
        if (typeof data?.token === "string" && data.token.trim() && data.expires_at > Date.now()) {
          return data.token;
        }
        return null;
      } catch (error) {
        if (error.code !== "ENOENT") return null;
      }
    }
    return null;
  }

  /**
   * Устанавливает антибот-токен для запросов к https://www.wildberries.ru.
   * @param {Session} session
   * @param {string} token — значение cookie x_wbaas_token
   */
  static setAntibotToken(session, token) {
    session._antibotCookie = `x_wbaas_token=${token}`;
  }
}

module.exports = SessionBuilder;
