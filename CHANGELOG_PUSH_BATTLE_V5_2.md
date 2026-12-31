# PUSH BATTLE — CHANGELOG V5.2–V5.3

**Дата:** 30 декабря 2026 года
**Этап:** гостевое сохранение матча и случайный подбор соперника
**Статус:** V5.2 уже в `main`; V5.3 запушена коммитом `520d951`, SQL применён и прошёл read-only проверку ACL/RLS, `npm run build` прошёл. Vercel отдаёт новый bundle; end-to-end сценарии ещё не проверены.

## Реализовано

- Добавлен `src/lib/repOutbox.ts` с IndexedDB очередью повторений. Перед сетевой отправкой каждое событие получает UUID и сохраняется локально.
- `App.tsx` загружает матч и счёт через `get_or_create_push_battle_match_v1`; стартовый `score: 0` в Broadcast больше не отправляется.
- Для guest входа используется `claim_push_battle_guest_v6`. Старый `claim_push_battle_guest_v5` и legacy heartbeat/leave сохранены в SQL для переходного периода.
- Добавлены серверные действия ready, start, pause/resume, event +1 и новый матч после completed.
- Повторная отправка того же `event_id` безопасна; на клиенте очередь идёт по одному событию.
- Realtime событие `match_updated` инициирует перечитывание доверенного snapshot из PostgreSQL. Realtime не задаёт счёт.
- События предыдущего `match_id` отображаются как конфликт и не переносятся автоматически. Очистка старых событий сохраняет локальную очередь текущего матча.
- В SQL удалена логика автопаузы при удалении/истечении heartbeat. Только явная пауза или leave action ставит матч на паузу.
- Исправлена остановка счётчика после запуска камеры до старта матча: цикл камеры теперь читает актуальные callback и цель из refs вместо устаревших значений первого render.
- Обновлены паспорт и инструкция, подготовлен финальный файл `PUSH_BATTLE_V5_2_MATCH_PERSISTENCE.sql`.
- Supabase V5.2 migration применена 30 декабря. Новые таблицы имеют RLS; прямые `anon` SELECT/INSERT и `authenticated` SELECT запрещены. Новые RPC появились с ожидаемыми сигнатурами и ACL.

## Проверки и фактический статус

- `npm run build` — успешно 30 декабря 2026 года.
- Vite сообщил о чанке около 643 kB после minify; сборка завершилась успешно.
- `src/lib/poseCounter.ts` не менялся.
- Read-only сверка подтвердила room/player колонки, primary keys и legacy RPC до миграции.
- Supabase Security Advisor сообщает об anon-доступе к `SECURITY DEFINER` RPC. Это ожидаемо для гостевого API без Supabase Auth; новые V5.2 RPC проверяют recovery token. Advisor также показывает старый `join_push_battle_room` и V5.1 trigger helper с legacy grants; hardening отложен до перехода клиентских копий.
- Перед исправлением Supabase логи показывали успешные room/ready/start RPC, но ни одного запроса `record_push_battle_rep_v1` за 15 минут; после исправления build прошёл.
- Два браузера/устройства, закрытие страницы, offline outbox, guest token transfer, pause/resume и reset не проверялись end-to-end.
- GitHub push выполнен; Vercel deployment не проверялся.

## Следующие шаги

Проверить Vercel deployment и выполнить сценарии на двух браузерах. После rollout закрыть старые token-less RPC отдельной hardening-миграцией.

## V5.3 — случайный подбор соперника (31 декабря 2026 года)

- Добавлен отдельный на главном экране сценарий «Найти соперника». Он не заменяет личную комнату по коду и ответ на вызов.
- Поиск собирает случайных игроков в одну очередь с фиксированной целью 25 повторений. После пары Supabase создаёт лобби и назначает места host/guest.
- Добавлены `find_push_battle_opponent_v1`, `cancel_push_battle_search_v1` и `finish_push_battle_matchmaking_v1`. Кнопка отмены учитывает случай, когда пара успела собраться одновременно с отменой.
- Очередь размещена в `push_battle_private`, содержит хэш recovery-токена и недоступна для прямого чтения/записи ролям `anon` и `authenticated`.
- RPC проверены read-only: `SECURITY DEFINER`, пустой `search_path`, execute только для `anon`; таблица с включённым RLS и без прямого доступа.
- Обновление страницы в браузере восстанавливает поиск. Неактивные записи автоматически очищаются.
- `PUSH_BATTLE_V5_3_RANDOM_MATCHMAKING.sql` применена в активном проекте Supabase. Vercel вернул новый bundle HTTP 200; проверка двух пользователей не подтверждена.
