/* eslint-disable no-undef */

jest.mock("undici", () => ({
  fetch: jest.fn(),
  Agent: jest.fn().mockImplementation(() => ({})),
}));

const { fetch: mockFetch } = require("undici");
const SessionBuilder = require("../src/SessionBuilder");

// Формирует минимальный mock ответа с нужным статусом.
// Для 2xx добавляет headers и json — они читаются в Session.get().
function makeResponse(status, data = {}, headers = {}) {
  const ok = status >= 200 && status < 300;
  return {
    status,
    headers: { get: name => headers[name] ?? (name === "content-type" && ok ? "application/json" : null) },
    json: () => Promise.resolve(data),
    text: () => Promise.resolve(""),
  };
}

function makeNetworkError(message = "Network failure") {
  return Object.assign(new Error(message), { name: "TypeError" });
}

// Хелпер для тестов где ожидаем УСПЕХ и нужно пропустить backoff-задержки.
// Advance на 30s покрывает максимально возможный суммарный backoff (retries <= 3).
async function awaitWithTimers(promise) {
  promise.catch(() => {}); // подавляем unhandled rejection до settle
  await jest.advanceTimersByTimeAsync(30000);
  return promise;
}

// Хелпер для тестов где ожидаем ОШИБКУ — возвращает объект ошибки.
async function catchWithTimers(promise) {
  let error;
  promise.catch((e) => { error = e; });
  await jest.advanceTimersByTimeAsync(30000);
  await promise.catch(() => {});
  return error;
}

beforeEach(() => {
  mockFetch.mockClear();
  jest.useFakeTimers();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

// ---------------------------------------------------------------------------

describe("SessionBuilder.create()", () => {
  test("создаёт сессию с методом get", () => {
    const session = SessionBuilder.create();
    expect(typeof session.get).toBe("function");
  });

  test("retries по умолчанию — 3", async () => {
    const session = SessionBuilder.create();
    mockFetch
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(200, { ok: true }));

    const result = await awaitWithTimers(session.get("http://test.com"));
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(4); // 1 попытка + 3 retry
  });
});

describe("SessionBuilder.readToken()", () => {
  const fs = require("fs");
  const path = require("path");
  const projectRoot = path.resolve(__dirname, "../consumer-project");
  const projectTokenFile = path.join(projectRoot, ".wbaas_token");
  const packageTokenFile = path.resolve(__dirname, "../.wbaas_token");
  const future = Number.MAX_SAFE_INTEGER;
  let readTokenFixture;

  beforeEach(() => {
    jest.replaceProperty(process, "env", { ...process.env });
    delete process.env.WBAAS_TOKEN;
    jest.spyOn(process, "cwd").mockReturnValue(projectRoot);

    const originalRead = fs.readFileSync.bind(fs);
    readTokenFixture = jest.fn(file => {
      if (file === packageTokenFile) return JSON.stringify({ token: "package-token", expires_at: future });
      throw Object.assign(new Error("Missing project token"), { code: "ENOENT" });
    });
    jest.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (file === projectTokenFile || file === packageTokenFile) return readTokenFixture(file);
      return originalRead(file, ...args);
    });
  });

  test("читает файл из рабочего каталога приложения", () => {
    readTokenFixture.mockReturnValueOnce(JSON.stringify({ token: "project-token", expires_at: future }));

    expect(SessionBuilder.readToken()).toBe("project-token");
    expect(readTokenFixture.mock.calls).toEqual([[projectTokenFile]]);
  });

  test("читает файл рядом с пакетом, если в рабочем каталоге файла нет", () => {
    expect(SessionBuilder.readToken()).toBe("package-token");
    expect(readTokenFixture.mock.calls).toEqual([[projectTokenFile], [packageTokenFile]]);
  });

  test("переменная WBAAS_TOKEN имеет приоритет над файлами", () => {
    process.env.WBAAS_TOKEN = "env-token";

    expect(SessionBuilder.readToken()).toBe("env-token");
    expect(readTokenFixture).not.toHaveBeenCalled();
  });

  test("явный параметр wbaasToken имеет приоритет над переменной окружения", () => {
    const WBPrivateAPI = require("../src/WBPrivateAPI");
    const setToken = jest.spyOn(SessionBuilder, "setAntibotToken");
    process.env.WBAAS_TOKEN = "env-token";

    const api = new WBPrivateAPI({ wbaasToken: "explicit-token" });

    expect(setToken).toHaveBeenCalledWith(api.session, "explicit-token");
    expect(readTokenFixture).not.toHaveBeenCalled();
  });

  test.each([
    ["содержит битый JSON", "{broken"],
    ["содержит просроченный токен", JSON.stringify({ token: "expired-token", expires_at: 1 })],
    ["содержит токен неверного типа", JSON.stringify({ token: true, expires_at: future })],
  ])("отклоняет файл, который %s", (_, content) => {
    readTokenFixture.mockReturnValueOnce(content);

    expect(SessionBuilder.readToken()).toBeNull();
    expect(readTokenFixture.mock.calls).toEqual([[projectTokenFile]]);
  });

  test("не использует файл из пакета при ошибке доступа к проектному файлу", () => {
    readTokenFixture.mockImplementationOnce(() => {
      throw Object.assign(new Error("Access denied"), { code: "EACCES" });
    });

    expect(SessionBuilder.readToken()).toBeNull();
    expect(readTokenFixture.mock.calls).toEqual([[projectTokenFile]]);
  });
});

// ---------------------------------------------------------------------------

describe("Session.get() — успешные запросы", () => {
  test("возвращает данные при 200 без повторов", async () => {
    const session = SessionBuilder.create({ retries: 3 });
    mockFetch.mockResolvedValueOnce(makeResponse(200, { id: 1 }));

    const result = await session.get("http://test.com");
    expect(result.status).toBe(200);
    expect(result.data).toEqual({ id: 1 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("опция omitCookies исключает Cookie из одного запроса", async () => {
    const session = SessionBuilder.create();
    session.defaults.headers.common.Cookie = "session=test";
    mockFetch.mockResolvedValueOnce(makeResponse(200)).mockResolvedValueOnce(makeResponse(200));

    await session.get("https://cdn.example.com/reviews", {
      omitCookies: true,
      headers: { cookie: "other=test" },
    });
    await session.get("https://example.com");

    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty("Cookie");
    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty("cookie");
    expect(mockFetch.mock.calls[1][1].headers.Cookie).toBe("session=test");
  });
});

describe("Session — область действия x_wbaas_token", () => {
  let session;

  beforeEach(() => {
    session = SessionBuilder.create({ retries: 0 });
    SessionBuilder.setAntibotToken(session, "test-token");
    mockFetch.mockResolvedValueOnce(makeResponse(200)).mockResolvedValueOnce(makeResponse(200));
  });

  test.each([
    "https://cdn.example.com/reviews",
    "https://feedback01.wbbasket.ru/reviews",
    "https://questions.wildberries.ru/api/v1/questions",
    "https://www.wildberries.ru.example.com/api",
    "https://www.wildberries.ru:8443/api",
    "http://www.wildberries.ru/api",
  ])("не отправляет автоматически установленный токен на %s", async (url) => {
    await session.get(url);
    await session.post(url, {});

    expect(mockFetch.mock.calls.map(([, options]) => options.headers.Cookie)).toEqual([
      undefined,
      undefined,
    ]);
  });

  test("отправляет токен на разрешённый origin для GET и POST", async () => {
    const url = "https://www.wildberries.ru:443/api";

    await session.get(url);
    await session.post(url, {});

    expect(mockFetch.mock.calls.map(([, options]) => options.headers.Cookie)).toEqual([
      "x_wbaas_token=test-token",
      "x_wbaas_token=test-token",
    ]);
  });

  test("сохраняет Cookie, заданную вызывающим кодом", async () => {
    session.defaults.headers.common.Cookie = "session=test";
    await session.get("https://cdn.example.com/reviews");
    await session.post("https://cdn.example.com/reviews", {}, {
      headers: { Cookie: "override=test" },
    });

    expect(mockFetch.mock.calls.map(([, options]) => options.headers.Cookie)).toEqual([
      "session=test",
      "override=test",
    ]);
  });

  test("разрешает заменить токен явно заданной cookie без учёта регистра", async () => {
    const url = "https://www.wildberries.ru/api";
    await session.get(url, { headers: { cookie: "caller=test" } });
    await session.post(url, {}, { headers: { cookie: "caller=test" } });

    for (const [, { headers }] of mockFetch.mock.calls) {
      expect(headers).not.toHaveProperty("Cookie");
      expect(headers.cookie).toBe("caller=test");
    }
  });

  test("учитывает omitCookies для разрешённого origin только в текущем запросе", async () => {
    const url = "https://www.wildberries.ru/api";
    await session.get(url, { omitCookies: true });
    await session.get(url);

    expect(mockFetch.mock.calls[0][1].headers).not.toHaveProperty("Cookie");
    expect(mockFetch.mock.calls[1][1].headers.Cookie).toBe("x_wbaas_token=test-token");
  });
});

describe("Session.get() — кодирование параметров URL", () => {
  test.each([
    "джинсы мужские",
    "джинсы мужские&fbrand=84375",
    "джинсы мужские#1",
    "джинсы мужские+modjimoda",
    "джинсы мужские 50% / ?=",
  ])("сохраняет запрос %s одним параметром и не теряет страницу", async (query) => {
    const session = SessionBuilder.create({ retries: 0 });
    mockFetch.mockResolvedValueOnce(makeResponse(200));

    await session.get("https://test.com/search", { params: { query, page: 2 } });

    const received = new URL(mockFetch.mock.calls[0][0]);
    expect(received.searchParams.get("query")).toBe(query);
    expect(received.searchParams.get("page")).toBe("2");
    expect(received.searchParams.has("fbrand")).toBe(false);
    expect(received.hash).toBe("");
  });

  test("сохраняет разделители артикулов после декодирования параметров", async () => {
    const session = SessionBuilder.create({ retries: 0 });
    mockFetch.mockResolvedValueOnce(makeResponse(200));

    await session.get("https://test.com/cards", {
      params: { nm: "435697969;435697968", ids: [79468, 84375] },
    });

    const received = new URL(mockFetch.mock.calls[0][0]);
    expect(received.searchParams.get("nm")).toBe("435697969;435697968");
    expect(received.searchParams.get("ids")).toBe("79468,84375");
  });
});

describe("Session.get() — кеш deviceid", () => {
  const fs = require("fs");
  const crypto = require("crypto");
  const isDeviceFile = file => String(file).endsWith(".deviceid");
  let builder;
  let isolatedFetch;

  beforeEach(() => {
    // Новый экземпляр модуля позволяет проверить первое получение deviceid.
    jest.isolateModules(() => {
      builder = require("../src/SessionBuilder");
      isolatedFetch = require("undici").fetch;
    });
    isolatedFetch.mockResolvedValue(makeResponse(200));
  });

  async function requestFromTwoSessions() {
    const first = builder.create({ retries: 0 });
    const second = builder.create({ retries: 0 });
    builder.setAntibotToken(first, "test-token");
    builder.setAntibotToken(second, "test-token");
    await first.get("https://search.wb.ru/search");
    await first.get("https://search.wb.ru/search");
    await second.get("https://search.wb.ru/search");
    return isolatedFetch.mock.calls.map(([, options]) => options.headers.deviceid);
  }

  test("читает сохранённый идентификатор один раз для всех сессий", async () => {
    const originalRead = fs.readFileSync.bind(fs);
    const read = jest.spyOn(fs, "readFileSync").mockImplementation((file, ...args) =>
      isDeviceFile(file) ? "site_0123456789abcdef0123456789abcdef\n" : originalRead(file, ...args));

    expect(await requestFromTwoSessions()).toEqual([
      "site_0123456789abcdef0123456789abcdef",
      "site_0123456789abcdef0123456789abcdef",
      "site_0123456789abcdef0123456789abcdef",
    ]);
    expect(isolatedFetch).toHaveBeenNthCalledWith(
      1,
      "https://www.wildberries.ru/__internal/search/search",
      expect.objectContaining({
        headers: expect.objectContaining({ Cookie: "x_wbaas_token=test-token" }),
      }),
    );
    expect(read.mock.calls.filter(([file]) => isDeviceFile(file))).toHaveLength(1);
  });

  test.each([false, true])("сохраняет сгенерированный идентификатор в памяти, ошибка записи: %s", async (writeFails) => {
    const originalRead = fs.readFileSync.bind(fs);
    const originalWrite = fs.writeFileSync.bind(fs);
    const read = jest.spyOn(fs, "readFileSync").mockImplementation((file, ...args) => {
      if (isDeviceFile(file)) throw Object.assign(new Error("Missing deviceid"), { code: "ENOENT" });
      return originalRead(file, ...args);
    });
    const write = jest.spyOn(fs, "writeFileSync").mockImplementation((file, ...args) => {
      if (!isDeviceFile(file)) return originalWrite(file, ...args);
      if (writeFails) throw Object.assign(new Error("Read-only store"), { code: "EACCES" });
    });
    jest.spyOn(crypto, "randomUUID")
      .mockReturnValueOnce("01234567-89ab-4def-8123-456789abcdef")
      .mockReturnValue("fedcba98-7654-4321-8123-456789abcdef");

    expect(await requestFromTwoSessions()).toEqual([
      "site_0123456789ab4def8123456789abcdef",
      "site_0123456789ab4def8123456789abcdef",
      "site_0123456789ab4def8123456789abcdef",
    ]);
    expect(read.mock.calls.filter(([file]) => isDeviceFile(file))).toHaveLength(1);
    expect(write.mock.calls.filter(([file]) => isDeviceFile(file))).toHaveLength(1);
  });
});

// ---------------------------------------------------------------------------

describe("Session.get() — HTTP retry (замечание 1, часть 1)", () => {
  test("повтор при 429, успех со второй попытки", async () => {
    const session = SessionBuilder.create({ retries: 1 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(200, { ok: true }));

    const result = await awaitWithTimers(session.get("http://test.com"));
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test("повтор при 500, успех со второй попытки", async () => {
    const session = SessionBuilder.create({ retries: 1 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(500))
      .mockResolvedValueOnce(makeResponse(200, {}));

    const result = await awaitWithTimers(session.get("http://test.com"));
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test("бросает ошибку когда все HTTP retry исчерпаны", async () => {
    const session = SessionBuilder.create({ retries: 2 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(429));

    const error = await catchWithTimers(session.get("http://test.com"));
    expect(error.message).toContain("429");
    expect(error.response.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(3); // 1 + 2 retry
  });
});

describe("Session — очередь запросов", () => {
  test("запускает таймер GET и POST после освобождения слота, отдельно для каждого origin", async () => {
    const session = SessionBuilder.create({ maxSockets: 1, retries: 0, timeout: 100 });
    const timeout = jest.spyOn(AbortSignal, "timeout");
    const slowResponse = makeResponse(200, {});
    let finishBody;
    slowResponse.json = () => new Promise(resolve => { finishBody = resolve; });
    mockFetch.mockResolvedValueOnce(slowResponse)
      .mockResolvedValueOnce(makeResponse(200))
      .mockResolvedValueOnce(makeResponse(200));

    const first = session.get("https://test.com/first");
    const waiting = session.post("https://test.com:443/waiting", {});
    const otherOrigin = session.get("https://other.test/parallel");
    await otherOrigin;
    await jest.advanceTimersByTimeAsync(200);

    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test.com/first",
      "https://other.test/parallel",
    ]);
    expect(timeout).toHaveBeenCalledTimes(2);

    finishBody({});
    await Promise.all([first, waiting]);
    expect(mockFetch).toHaveBeenLastCalledWith("https://test.com:443/waiting", expect.objectContaining({ method: "POST" }));
    expect(timeout).toHaveBeenCalledTimes(3);
  });

  test("освобождает слот после ошибки чтения ответа", async () => {
    const session = SessionBuilder.create({ maxSockets: 1, retries: 0 });
    const badResponse = makeResponse(200);
    badResponse.json = async () => { throw new SyntaxError("Bad JSON"); };
    mockFetch.mockResolvedValueOnce(badResponse)
      .mockResolvedValueOnce(makeResponse(200));

    const [failure, next] = await Promise.allSettled([
      session.get("https://test.com/invalid"),
      session.get("https://test.com/next"),
    ]);
    expect(failure.reason).toBeInstanceOf(SyntaxError);
    expect(next.value.status).toBe(200);
  });

  test("ждёт отмены непрочитанного тела, если retryCondition бросает ошибку", async () => {
    const session = SessionBuilder.create({ maxSockets: 1, retries: 1 });
    const response = makeResponse(429);
    let finishCancel;
    response.body = { cancel: jest.fn(() => new Promise(resolve => { finishCancel = resolve; })) };
    mockFetch.mockResolvedValueOnce(response)
      .mockResolvedValueOnce(makeResponse(200));
    const policyError = new Error("Retry policy failed");

    const failed = session.get("https://test.com/limited", {
      retryOptions: { retryCondition: () => { throw policyError; } },
    });
    const waiting = session.get("https://test.com/next");
    const results = Promise.allSettled([failed, waiting]);
    await jest.advanceTimersByTimeAsync(0);

    expect(response.body.cancel).toHaveBeenCalledTimes(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    finishCancel();
    const [failure, next] = await results;
    expect(failure.reason).toBe(policyError);
    expect(next.value.status).toBe(200);
  });
});

describe("Session — Retry-After", () => {
  test.each([
    ["get", 429, "12", 12000],
    ["post", 503, "Thu, 01 Jan 2026 00:00:04 GMT", 4000],
    ["get", 429, "2147484", 2147484000],
  ])("ждёт указанное сервером время для %s при %i и Retry-After %s", async (method, status, header, delay) => {
    jest.setSystemTime(new Date("2026-01-01T00:00:00Z"));
    const session = SessionBuilder.create({ retries: 1 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(status, {}, { "retry-after": header }))
      .mockResolvedValueOnce(makeResponse(200));

    const pending = session[method]("https://test.com/limited");
    await jest.advanceTimersByTimeAsync(delay - 1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(200);
  });

  test.each([
    ["отсутствует", undefined],
    ["содержит текст", "invalid"],
    ["содержит дробное число", "0.5"],
    ["содержит отрицательное число", "-1"],
    ["выходит за пределы представимых значений", "9".repeat(400)],
  ])("использует обычный backoff, если Retry-After %s", async (_, header) => {
    jest.spyOn(Math, "random").mockReturnValue(0);
    const session = SessionBuilder.create({ retries: 1 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(429, {}, { "retry-after": header }))
      .mockResolvedValueOnce(makeResponse(200));

    const pending = session.get("https://test.com/limited");
    await jest.advanceTimersByTimeAsync(1999);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(1);
    expect((await pending).status).toBe(200);
  });

  test("освобождает слот перед ожиданием повторной попытки", async () => {
    const session = SessionBuilder.create({ maxSockets: 1, retries: 1 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(429, {}, { "retry-after": "5" }))
      .mockResolvedValueOnce(makeResponse(200))
      .mockResolvedValueOnce(makeResponse(200));

    const limited = session.get("https://test.com/limited");
    const next = session.post("https://test.com/next", {});
    expect((await next).status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
    await jest.advanceTimersByTimeAsync(5000);
    expect((await limited).status).toBe(200);
    expect(mockFetch.mock.calls.map(([url]) => url)).toEqual([
      "https://test.com/limited",
      "https://test.com/next",
      "https://test.com/limited",
    ]);
  });
});

// ---------------------------------------------------------------------------

describe("Session.get() — network/transport retry (замечание 1, часть 2)", () => {
  test("повтор при network-ошибке (fetch throws), успех со второй попытки", async () => {
    const session = SessionBuilder.create({ retries: 1 });
    mockFetch
      .mockRejectedValueOnce(makeNetworkError())
      .mockResolvedValueOnce(makeResponse(200, { ok: true }));

    const result = await awaitWithTimers(session.get("http://test.com"));
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test("бросает ошибку когда все network retry исчерпаны", async () => {
    const session = SessionBuilder.create({ retries: 2 });
    mockFetch
      .mockRejectedValueOnce(makeNetworkError())
      .mockRejectedValueOnce(makeNetworkError())
      .mockRejectedValueOnce(makeNetworkError());

    const error = await catchWithTimers(session.get("http://test.com"));
    expect(error.message).toBe("Network failure");
    expect(mockFetch).toHaveBeenCalledTimes(3);
  });
});

// ---------------------------------------------------------------------------

describe("Session.get() — retryOptions (замечание 2)", () => {
  test("retryOptions.retries: 0 отключает retry — fetch вызывается ровно 1 раз", async () => {
    const session = SessionBuilder.create({ retries: 3 });
    mockFetch.mockResolvedValueOnce(makeResponse(429));

    // retries: 0 → никакого sleep, promise отклоняется сразу
    const error = await catchWithTimers(
      session.get("http://test.com", { retryOptions: { retries: 0 } })
    );
    expect(error.response.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  test("retryOptions.retries: 1 делает ровно один повтор (2 вызова fetch)", async () => {
    const session = SessionBuilder.create({ retries: 3 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(429))
      .mockResolvedValueOnce(makeResponse(429));

    const error = await catchWithTimers(
      session.get("http://test.com", { retryOptions: { retries: 1 } })
    );
    expect(error.response.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(2); // не 4 (от сессионных retries: 3)
  });

  test("без retryOptions используются retries сессии", async () => {
    const session = SessionBuilder.create({ retries: 1 });
    mockFetch
      .mockResolvedValueOnce(makeResponse(500))
      .mockResolvedValueOnce(makeResponse(200, {}));

    const result = await awaitWithTimers(session.get("http://test.com"));
    expect(result.status).toBe(200);
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  test("кастомный retryCondition переопределяет дефолтный", async () => {
    const session = SessionBuilder.create({ retries: 3 });
    mockFetch.mockResolvedValueOnce(makeResponse(429));

    const error = await catchWithTimers(
      session.get("http://test.com", {
        retryOptions: { retryCondition: () => false },
      })
    );
    expect(error.response.status).toBe(429);
    expect(mockFetch).toHaveBeenCalledTimes(1); // условие всегда false — retry нет
  });
});
