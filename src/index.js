
function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store"
    }
  });
}

// Проверяем и нормализуем VK ID.
// Это проверка формата, а не криптографическая авторизация.
function getVkId(value) {
  const id = String(value ?? "");

  if (!/^[1-9]\d{0,19}$/.test(id)) {
    return null;
  }

  return id;
}

// Вычисляем понедельник текущей недели
// по московскому времени.
function getWeekStart() {
  const now = new Date();

  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(now);

  const values = {};

  for (const part of parts) {
    values[part.type] = part.value;
  }

  const year = Number(values.year);
  const month = Number(values.month);
  const day = Number(values.day);

  const localDate = new Date(Date.UTC(year, month - 1, day));

  // Воскресенье = 0, понедельник = 1.
  const dayOfWeek = localDate.getUTCDay();
  const daysSinceMonday = (dayOfWeek + 6) % 7;

  localDate.setUTCDate(localDate.getUTCDate() - daysSinceMonday);

  return localDate.toISOString().slice(0, 10);
}

// Создаём пользователя, если его ещё нет.
async function ensureUser(env, vkId) {
  await env.DB
    .prepare(`
      INSERT OR IGNORE INTO users (vk_id)
      VALUES (?)
    `)
    .bind(vkId)
    .run();
}

// Получаем сохранённый расклад и данные трёх карт.
async function getWeeklyReading(env, vkId, weekStart) {
  const reading = await env.DB
    .prepare(`
      SELECT
        id,
        vk_id,
        week_start,
        card_1_id,
        card_2_id,
        card_3_id,
        picked_index,
        created_at,
        picked_at
      FROM weekly_readings
      WHERE vk_id = ? AND week_start = ?
    `)
    .bind(vkId, weekStart)
    .first();

  if (!reading) {
    return null;
  }

  const { results } = await env.DB
    .prepare(`
      SELECT id, name, title, image, prediction
      FROM cards
      WHERE id IN (?, ?, ?)
    `)
    .bind(
      reading.card_1_id,
      reading.card_2_id,
      reading.card_3_id
    )
    .all();

  const cardsById = new Map(
    results.map(card => [card.id, card])
  );

  const cards = [
    cardsById.get(reading.card_1_id),
    cardsById.get(reading.card_2_id),
    cardsById.get(reading.card_3_id)
  ];

  if (cards.some(card => !card)) {
    throw new Error("Не удалось восстановить карты расклада");
  }

  const pickedIndex = reading.picked_index;

  return {
    week_start: reading.week_start,
    cards,
    picked_index: pickedIndex,
    picked_card:
      pickedIndex === null ? null : cards[pickedIndex],
    created_at: reading.created_at,
    picked_at: reading.picked_at
  };
}

// Создаём новый расклад или восстанавливаем существующий.
async function startReading(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Некорректный JSON" }, 400);
  }

  const vkId = getVkId(body.vk_user_id);

  if (!vkId) {
    return json({ error: "Не передан корректный VK ID" }, 400);
  }

  await ensureUser(env, vkId);

  const weekStart = getWeekStart();

  let reading = await getWeeklyReading(env, vkId, weekStart);

  if (!reading) {
    // Выбираем три разные активные карты.
    const { results } = await env.DB
      .prepare(`
        SELECT id
        FROM cards
        WHERE active = 1
        ORDER BY RANDOM()
        LIMIT 3
      `)
      .all();

    if (results.length < 3) {
      return json({
        error: "В колоде должно быть не менее трёх активных карт"
      }, 500);
    }

    const [card1, card2, card3] = results;

    // UNIQUE(vk_id, week_start) не даст создать
    // второй расклад за ту же неделю.
    await env.DB
      .prepare(`
        INSERT OR IGNORE INTO weekly_readings (
          vk_id,
          week_start,
          card_1_id,
          card_2_id,
          card_3_id
        )
        VALUES (?, ?, ?, ?, ?)
      `)
      .bind(
        vkId,
        weekStart,
        card1.id,
        card2.id,
        card3.id
      )
      .run();

    // Повторно читаем запись: это также защищает
    // от одновременного запуска приложения.
    reading = await getWeeklyReading(env, vkId, weekStart);
  }

  if (!reading) {
    throw new Error("Не удалось создать расклад");
  }

  return json(reading);
}

// Фиксируем выбор одной из трёх карт.
async function pickCard(request, env) {
  let body;

  try {
    body = await request.json();
  } catch {
    return json({ error: "Некорректный JSON" }, 400);
  }

  const vkId = getVkId(body.vk_user_id);
  const index = body.index;

  if (!vkId) {
    return json({ error: "Не передан корректный VK ID" }, 400);
  }

  if (!Number.isInteger(index) || index < 0 || index > 2) {
    return json({ error: "Неверный номер карты" }, 400);
  }

  const weekStart = getWeekStart();

  const existing = await getWeeklyReading(env, vkId, weekStart);

  if (!existing) {
    return json({
      error: "Сначала необходимо открыть расклад"
    }, 404);
  }

  // Выбор можно записать только один раз.
  await env.DB
    .prepare(`
      UPDATE weekly_readings
      SET
        picked_index = ?,
        picked_at = CURRENT_TIMESTAMP
      WHERE
        vk_id = ?
        AND week_start = ?
        AND picked_index IS NULL
    `)
    .bind(index, vkId, weekStart)
    .run();

  // Возвращаем именно тот результат, который сохранён
  // в базе. Если выбор уже был сделан, новый индекс
  // не перезапишет старый.
  const reading = await getWeeklyReading(env, vkId, weekStart);

  if (!reading || reading.picked_index === null) {
    throw new Error("Не удалось сохранить выбор карты");
  }

  return json(reading);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    try {
      // Старый маршрут оставляем без изменений.
      if (url.pathname === "/api/cards" && request.method === "GET") {
        const { results } = await env.DB
          .prepare(`
            SELECT id, name, title, image, prediction
            FROM cards
            WHERE active = 1
            ORDER BY id
          `)
          .all();

        return json(results);
      }

      if (
        url.pathname === "/api/reading/start" &&
        request.method === "POST"
      ) {
        return await startReading(request, env);
      }

      if (
        url.pathname === "/api/reading/pick" &&
        request.method === "POST"
      ) {
        return await pickCard(request, env);
      }

      return env.ASSETS.fetch(request);

    } catch (error) {
      console.error("Literary Tarot API error:", error);

      return json({
        error: "Внутренняя ошибка приложения",
        details: error.message
      }, 500);
    }
  }
};
