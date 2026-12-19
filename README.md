# CatVisuals Launcher

Десктопный лаунчер на Electron. Версия игры — **Minecraft Java 1.21.4**, как указано в метаданных исходного JAR.

## Запуск

В распакованной Windows-сборке откройте `CatVisuals.exe`. Для запуска из исходников нужны Node.js 22+ и npm:

```sh
npm ci
npm start
```

Команда `npm run package:windows` собирает переносимую папку `dist/CatVisuals-win32-x64`. Для раздачи архивируйте папку целиком. Исполняемый файл использует соседние ресурсы Electron.

## Подключение сайта

Лаунчер подключается к https://catvisuals.ru автоматически. Нажмите «Войти через сайт», подтвердите аккаунт в браузере и вернитесь в лаунчер. Для запуска требуется активная подписка. Токен хранится через Electron Safe Storage при наличии системного шифрования.

Для разработки адрес можно переопределить через `CATVISUALS_URL` или `launcher-config.json`. Тестовый сервер должен поддерживать [API входа Cat Visuals](https://github.com/sad1devdiscord-tech/catvisualssite/blob/main/LAUNCHER_API.md) и возвращать ссылку подтверждения на своём домене. Список друзей требует отдельного API сайта.

## Minecraft

CatVisuals сам скачивает Minecraft 1.21.4, Fabric Loader 0.19.2, Fabric API, ресурсы и Java 21. На Windows папка по умолчанию — `C:\CatVisuals`. Встроенный JAR копируется в `mods`. После установки CatVisuals запускает Java напрямую. Настройка памяти задаёт `-Xmx`, а поведение окна привязано к процессу игры.

Вход на сайт CatVisuals и подписка проверяются перед установкой. Для запуска Minecraft используется отдельный вход в Microsoft через браузер с аккаунтом, у которого есть Minecraft Java Edition. В `launcher-config.json` рядом с EXE укажите `microsoftClientId` приложения Microsoft Entra с поддержкой личных аккаунтов и включённым public client device-code flow. Приложение должно иметь доступ к Xbox Live и Minecraft Services. Для разработки поддерживается переменная `CATVISUALS_MICROSOFT_CLIENT_ID`. Секрет приложения в лаунчере не нужен. Пока ID отсутствует, кнопка устанавливает сборку и сообщает о неподключённой авторизации Microsoft.
