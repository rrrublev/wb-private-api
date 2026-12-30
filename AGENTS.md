# Работа с `wb-private-api`

`wb-private-api` — библиотека Node.js для API Wildberries. Публичные экспорты определены в [`index.js`](index.js), контракт методов описан в [README.md](README.md#api).

## Локальные проверки

Запускайте команды из корня репозитория. Node.js 24 подходит для локальной работы. Поддерживаемые CI версии указаны в [матрице](.github/workflows/node.js.yml).

- `npm ci` устанавливает зависимости из lock-файла.
- `npm test` запускает unit-тесты без сети и токена. Если окружение запрещает дочерние процессы Jest, используйте `npm test -- --runInBand`.
- Для точечной проверки добавьте `--runTestsByPath`, например `npm test -- --runInBand --runTestsByPath tests/SessionBuilder.test.js`.
- При создании нового тестового файла добавьте его путь в `testMatch` нужного проекта в [`jest.config.js`](jest.config.js).
- В unit-тестах методов API подменяйте сессию по примеру [`tests/WBPrivateAPI.unit.test.js`](tests/WBPrivateAPI.unit.test.js). При тестировании самого `SessionBuilder` мокайте `undici` по примеру [`tests/SessionBuilder.test.js`](tests/SessionBuilder.test.js).
- `npm run test:integration` требует сеть и токен. Используйте его, когда нужно проверить поведение реального API. Настройка описана в [tests/README.md](tests/README.md). Храните `.wbaas_token` локально, не выводите токен в логи или ответы.

## Где менять код

- Шаблоны URL добавляйте в `Constants.URLs` в [`src/Constants.js`](src/Constants.js). Запросы проводите через [`src/SessionBuilder.js`](src/SessionBuilder.js), который отвечает за общие заголовки, кодирование параметров и повторные попытки.
- Генерация URL изображений и видео в [`src/Utils.js`](src/Utils.js) должна работать без сети. Обновляйте снимок [`src/UpstreamRoutes.js`](src/UpstreamRoutes.js) через `node scripts/update-upstreams-routes.js`. Генератор проверяет, что новые диапазоны только добавляются в конец, а опубликованные границы сохраняются.

## Версия пакета и GitHub

- В обычных PR сохраняйте текущую версию пакета. Её изменение в `main` запускает проверку релиза, а [workflow публикации](.github/workflows/release.yml) разрешает автоматическую публикацию только для штатного PR обновления маршрутов.
- Для операций с GitHub используйте `gh`.
