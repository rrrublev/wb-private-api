/* eslint-disable no-undef */
const Constants = require("../src/Constants");
const { Card } = require("../src/Utils");
const WBProduct = require("../src/WBProduct");

describe("Утилиты для работы с URL из Constants", () => {
  describe("URL Builder - вспомогательные функции", () => {
    test.each([
      [177899980, "basket-12.wbbasket.ru/vol1778/part177899"],
      [60059650, "basket-04.wbbasket.ru/vol600/part60059"],
      [304390393, "basket-18.wbbasket.ru/vol3043/part304390"],
      [67858518, "basket-04.wbbasket.ru/vol678/part67858"],
      [313669313, "basket-19.wbbasket.ru/vol3136/part313669"],
      [960599999, "basket-40.wbbasket.ru/vol9605/part960599"],
      [960600000, "basket-41.wbbasket.ru/vol9606/part960600"],
    ])("строит URL карточки товара %s", async (productId, route) => {
      const session = { get: jest.fn().mockResolvedValue({ data: {} }) };
      const product = new WBProduct(productId, { session });

      await product.getProductData();

      expect(session.get).toHaveBeenCalledWith(
        `https://${route}/${productId}/info/ru/card.json`,
      );
    });

    test.each([
      ["TINY", "tm"],
      ["BIG", "big"],
      ["SMALL", "c246x328"],
      ["MEDIUM", "c516x688"],
    ])("строит URL изображения товара в размере %s", (imageType, sizePath) => {
      const url = new URL(Card.imageURL(313669313, imageType));

      expect(`${url.origin}${url.pathname}`).toBe(
        `https://basket-19.wbbasket.ru/vol3136/part313669/313669313/images/${sizePath}/1.webp`,
      );
    });

    test("Корректное построение URL поставщика", () => {
      const supplierIds = [1136572, 18740, 206198, 244907];

      supplierIds.forEach((supplierId) => {
        const infoUrl = Constants.URLS.SUPPLIER.INFO.replace("{0}", supplierId);
        const shipmentUrl = Constants.URLS.SUPPLIER.SHIPMENT.replace(
          "{0}",
          supplierId,
        );

        expect(infoUrl).toContain(`supplier-by-id/${supplierId}.json`);
        expect(shipmentUrl).toContain(`suppliers/${supplierId}`);

        console.log(`✅ Поставщик ${supplierId}:`);
        console.log(`   INFO: ${infoUrl}`);
        console.log(`   SHIPMENT: ${shipmentUrl}`);
      });
    });

    test.each([
      [4497231913, "vol44/part4431/4431913", 4497231913],
      ["584303139", "vol83/part8303/8303139", 584303139],
      [14399999, "vol143/part14399/14399999", 14399999],
      [14400000, "vol0/part0/0", 14400000],
    ])("строит CDN URL отзывов для imt_id %s", (input, path, imtId) => {
      expect(Card.feedbacksURL(input)).toBe(
        `https://feedback01.wbbasket.ru/${path}/reviews/v1/ru/ru/imt/list/date/${imtId}.json`,
      );
    });
  });

  describe("Валидация параметров URL", () => {
    test("Все плейсхолдеры должны быть заменены", () => {
      const urlsWithPlaceholders = [
        {
          name: "BRAND.IMAGE",
          template: Constants.URLS.BRAND.IMAGE,
          params: [123456],
        },
        {
          name: "SUPPLIER.INFO",
          template: Constants.URLS.SUPPLIER.INFO,
          params: [123456],
        },
        {
          name: "SUPPLIER.SHIPMENT",
          template: Constants.URLS.SUPPLIER.SHIPMENT,
          params: [123456],
        },
      ];

      urlsWithPlaceholders.forEach(({ name, template, params }) => {
        let url = template;
        params.forEach((param, index) => {
          url = url.replace(`{${index}}`, param).replace("{}", param);
        });

        // После замены не должно остаться плейсхолдеров
        expect(url).not.toMatch(/\{[0-9]*\}/);
        expect(url).toContain(params[0].toString());

        console.log(`✅ ${name}: плейсхолдеры заменены корректно`);
        console.log(`   ${url}`);
      });
    });

    test("URL должны содержать правильные протоколы", () => {
      const allUrls = getAllUrlsFromConstants();

      allUrls.forEach(({ path, url }) => {
        if (!url.includes("{")) {
          // Только для URL без плейсхолдеров
          expect(url).toMatch(/^https:\/\//);
          console.log(`✅ ${path}: использует HTTPS`);
        }
      });
    });

    test("URL должны содержать правильные домены Wildberries", () => {
      const allowedDomains = [
        "wb.ru",
        "wbbasket.ru",
        "wbstatic.net",
        "wildberries.ru",
      ];

      const allUrls = getAllUrlsFromConstants();

      allUrls.forEach(({ path, url }) => {
        const hasAllowedDomain = allowedDomains.some((domain) =>
          url.includes(domain),
        );
        expect(hasAllowedDomain).toBeTruthy();

        const matchedDomain = allowedDomains.find((domain) =>
          url.includes(domain),
        );
        console.log(`✅ ${path}: домен ${matchedDomain} разрешен`);
      });
    });
  });

  describe("Тестирование граничных случаев", () => {
    test.each([
      [123, "01"],
      [12345, "01"],
      [1234567, "01"],
      [123456789, "09"],
    ])("определяет корзину товара %s", (productId, basket) => {
      expect(Card.getBasketNumber(productId)).toBe(basket);
    });

    test("Обработка некорректных ID поставщиков", () => {
      const invalidSupplierIds = [0, -1, null, undefined, "", "abc"];

      invalidSupplierIds.forEach((invalidId) => {
        const infoUrl = Constants.URLS.SUPPLIER.INFO.replace("{0}", invalidId);

        // URL должен быть построен, но может быть некорректным
        expect(infoUrl).toBeDefined();
        expect(typeof infoUrl).toBe("string");

        console.log(`⚠️  Некорректный ID поставщика ${invalidId}: ${infoUrl}`);
      });
    });

    test("Обработка специальных символов в параметрах", () => {
      const specialChars = ["<script>", "'; DROP TABLE", "%20", "&amp;"];

      specialChars.forEach((specialChar) => {
        const encodedChar = encodeURIComponent(specialChar);

        // Проверяем что специальные символы кодируются
        expect(encodedChar).not.toBe(specialChar);

        console.log(`✅ Спецсимвол "${specialChar}" -> "${encodedChar}"`);
      });
    });
  });

  // Вспомогательная функция для получения всех URL из констант
  function getAllUrlsFromConstants() {
    const urls = [];

    function extractUrls(obj, path = "") {
      for (const [key, value] of Object.entries(obj)) {
        const currentPath = path ? `${path}.${key}` : key;

        if (typeof value === "string" && value.startsWith("http")) {
          urls.push({ path: currentPath, url: value });
        } else if (typeof value === "object" && value !== null) {
          extractUrls(value, currentPath);
        }
      }
    }

    extractUrls(Constants.URLS);
    return urls;
  }
});
