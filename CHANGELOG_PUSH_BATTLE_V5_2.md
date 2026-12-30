# PUSH BATTLE — CHANGELOG V5.2

**Дата:** 30 декабря 2026 года
**Этап:** гостевое сохранение матча и восстановление счёта
**Статус:** клиент запушен в `main` коммитом `5c57c69`; SQL-миграция применена и проверена в Supabase, `npm run build` прошёл. Vercel deployment и end-to-end проверки ещё не подтверждены.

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
