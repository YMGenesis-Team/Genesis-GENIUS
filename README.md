# Genesis-GENIUS

Официальный аддон **Genius** для **Yandex Music Genesis**:
- Авторизация через Genius OAuth (`response_type=token`) через `https://genesis.ikuza.space/auth/genius/callback` → `ymgenesis://addon/genius/oauth`.
- Информация об исполнителях, альбомах/синглах и треках в нативном стиле темы Genesis.
- Загрузка текстов песен и аннотаций (включая Verified Artist) через `lyrics.provider`.
- Пометка привязанных треков нативными бейджами.

## Настройка Genius OAuth (для разработчика/мейнтейнера)

1. Откройте [https://genius.com/api-clients/new](https://genius.com/api-clients/new) и создайте новое приложение.
2. Укажите **Redirect URI**:
   ```
   https://genesis.ikuza.space/auth/genius/callback
   ```
3. Скопируйте выданный **Client ID** и вставьте его в константу `GENIUS_CLIENT_ID` в начале [`main.js`](main.js).
4. Опубликуйте релиз с тегом (например, `v1.0.0`) — GitHub Actions автоматически соберёт `genius.gaddon` и `genius.gaddon.sha256`.
