/* eslint-disable no-undef */

jest.mock("undici", () => ({
  fetch: jest.fn(),
  Agent: jest.fn().mockImplementation(() => ({})),
}));

const Constants = require("../src/Constants");
const WBProduct = require("../src/WBProduct");
const WBFeedback = require("../src/WBFeedback");
const WBQuestion = require("../src/WBQuestion");

// Создаёт WBProduct с mocked session.get.
// totalQuestions задаётся через _rawResponse.imt_id и totalQuestions.
function makeProduct(totalQuestions, imtId = 12345678) {
  const product = new WBProduct(imtId);
  product.totalQuestions = totalQuestions;
  product._rawResponse.imt_id = imtId;
  product.session = { get: jest.fn() };
  return product;
}

// Формирует ответ API для страницы вопросов с `count` записями.
function makeQuestionsResponse(count) {
  const questions = Array.from({ length: count }, (_, i) => ({
    id: String(i + 1),
    text: `Question ${i + 1}`,
    answer: null,
    productDetails: { imtId: 12345678 },
    createdDate: "2024-01-01T00:00:00Z",
  }));
  return { status: 200, data: { questions } };
}

describe("WBProduct — отзывы с CDN", () => {
  const url = "https://feedback01.wbbasket.ru/vol44/part4431/4431913/reviews/v1/ru/ru/imt/list/date/4497231913.json";

  test("загружает статистику и создаёт WBFeedback из того же формата", async () => {
    const userDetails = { country: "RU", name: "Покупатель", hasPhoto: false };
    const data = {
      feedbackCount: 5630,
      valuation: "5.0",
      feedbacks: [{
        id: "feedback-1",
        userDetails,
        photos: [{ key: "5/8fba42ef-d28a-4666-b34a-08b1611ae15b" }],
      }],
    };
    const session = { get: jest.fn().mockResolvedValue({ status: 200, data }) };
    const product = new WBProduct({ id: 2392407912, imt_id: "4497231913" }, { session });

    const raw = await product.getFeedbacksData();
    expect(raw).toBe(data);
    const feedbacks = await product.getFeedbacks();

    expect(session.get.mock.calls).toEqual([
      [url, { omitCookies: true }],
      [url, { omitCookies: true }],
    ]);
    expect(feedbacks).toBe(product.feedbacks);
    expect(feedbacks[0]).toBeInstanceOf(WBFeedback);
    expect(feedbacks[0].wbUserDetails).toBe(userDetails);
    expect(feedbacks[0].userDetails).toBe(userDetails);
    expect(raw.feedbacks[0]).not.toHaveProperty("wbUserDetails");
    expect(feedbacks[0].getPhotos()).toEqual([
      "https://feedback-05.wbbasket.ru/8fba42ef-d28a-4666-b34a-08b1611ae15b/ms.webp",
    ]);
    expect(feedbacks[0].getPhotos("full")).toEqual([
      "https://feedback-05.wbbasket.ru/8fba42ef-d28a-4666-b34a-08b1611ae15b/fs.webp",
    ]);
  });

  test("сохраняет wbUserDetails, если поле уже есть в ответе", () => {
    const wbUserDetails = { name: "Автор" };
    const feedback = new WBFeedback({ wbUserDetails, userDetails: { name: "Покупатель" } });

    expect(feedback.wbUserDetails).toBe(wbUserDetails);
  });

  test("без imt_id возвращает пустой список без запроса", async () => {
    const session = { get: jest.fn() };
    const product = new WBProduct(2392407912, { session });

    expect(await product.getFeedbacksData()).toBeNull();
    expect(await product.getFeedbacks()).toEqual([]);
    expect(session.get).not.toHaveBeenCalled();
  });

  test("сохраняет ссылки на фото из старых ответов", () => {
    const feedback = new WBFeedback({
      photos: [{ minSizeUri: "small.webp", fullSizeUri: "large.webp" }, null, { key: "bad" }],
    });

    expect(feedback.getPhotos()).toEqual(["https://feedbackphotos.wbstatic.net/small.webp"]);
    expect(feedback.getPhotos("full")).toEqual(["https://feedbackphotos.wbstatic.net/large.webp"]);
  });
});

// ---------------------------------------------------------------------------

describe("WBProduct.getQuestions() — структура ответа", () => {
  test("возвращает объект с items, totalQuestions, fetchedQuestions, truncated", async () => {
    const product = makeProduct(Constants.QUESTIONS_PER_PAGE);
    product.session.get
      .mockResolvedValueOnce(makeQuestionsResponse(Constants.QUESTIONS_PER_PAGE))
      .mockResolvedValueOnce(makeQuestionsResponse(0)); // пустая страница — стоп

    const result = await product.getQuestions();

    expect(result).toHaveProperty("items");
    expect(result).toHaveProperty("totalQuestions");
    expect(result).toHaveProperty("fetchedQuestions");
    expect(result).toHaveProperty("truncated");
  });

  test("items содержат экземпляры WBQuestion", async () => {
    const product = makeProduct(1);
    product.session.get.mockResolvedValueOnce(makeQuestionsResponse(1));

    const result = await product.getQuestions();

    expect(result.items.length).toBe(1);
    expect(result.items[0]).toBeInstanceOf(WBQuestion);
  });
});

// ---------------------------------------------------------------------------

describe("WBProduct.getQuestions() — truncated: false (полная выдача)", () => {
  test("truncated: false когда fetched === total", async () => {
    const count = Constants.QUESTIONS_PER_PAGE;
    const product = makeProduct(count);
    product.session.get
      .mockResolvedValueOnce(makeQuestionsResponse(count))
      .mockResolvedValueOnce(makeQuestionsResponse(0));

    const result = await product.getQuestions();

    expect(result.fetchedQuestions).toBe(count);
    expect(result.totalQuestions).toBe(count);
    expect(result.truncated).toBe(false);
  });

  test("totalQuestions: 0 → truncated: false, items: []", async () => {
    const product = makeProduct(0);
    product.session.get.mockResolvedValueOnce(makeQuestionsResponse(0));

    const result = await product.getQuestions();

    expect(result.items).toEqual([]);
    expect(result.fetchedQuestions).toBe(0);
    expect(result.truncated).toBe(false);
  });
});

// ---------------------------------------------------------------------------

describe("WBProduct.getQuestions() — truncated: true (API обрезал выдачу)", () => {
  test("truncated: true когда пустая страница приходит раньше конца", async () => {
    // API говорит 60 вопросов, но отдаёт только одну страницу (30), потом пустую
    const product = makeProduct(Constants.QUESTIONS_PER_PAGE * 2);
    product.session.get
      .mockResolvedValueOnce(makeQuestionsResponse(Constants.QUESTIONS_PER_PAGE))
      .mockResolvedValueOnce(makeQuestionsResponse(0)); // WB API обрезал

    const result = await product.getQuestions();

    expect(result.fetchedQuestions).toBe(Constants.QUESTIONS_PER_PAGE);
    expect(result.totalQuestions).toBe(Constants.QUESTIONS_PER_PAGE * 2);
    expect(result.truncated).toBe(true);
  });
});

// ---------------------------------------------------------------------------

describe("WBProduct.getQuestions() — side effects", () => {
  test("this.questions содержит массив items после вызова", async () => {
    const count = 5;
    const product = makeProduct(count);
    product.session.get
      .mockResolvedValueOnce(makeQuestionsResponse(count))
      .mockResolvedValueOnce(makeQuestionsResponse(0));

    const result = await product.getQuestions();

    expect(product.questions).toBe(result.items);
    expect(Array.isArray(product.questions)).toBe(true);
  });

  test("this.questionsMeta совпадает с возвращённым объектом", async () => {
    const count = 5;
    const product = makeProduct(count);
    product.session.get
      .mockResolvedValueOnce(makeQuestionsResponse(count))
      .mockResolvedValueOnce(makeQuestionsResponse(0));

    const result = await product.getQuestions();

    expect(product.questionsMeta).toBe(result);
  });
});
