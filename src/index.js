
function getWeekStartMoscow() {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Europe/Moscow",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date());

  const values = {};
  for (const part of parts) {
    values[part.type] = part.value;
  }

  const date = new Date(Date.UTC(
    Number(values.year),
    Number(values.month) - 1,
    Number(values.day)
  ));

  const day = date.getUTCDay();
  const daysSinceMonday = (day + 6) % 7;

  date.setUTCDate(date.getUTCDate() - daysSinceMonday);

  return date.toISOString().slice(0, 10);
}

function shuffle(array) {
  const result = [...array];

  for (let i = result.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [result[i], result[j]] = [result[j], result[i]];
  }

  return result;
}

function json(data, status = 200) {
  return Response.json(data, {
    status,
    headers: {
      "Cache-Control": "no-store"
    }
  });
}

async function getCards(env, ids) {
  const placeholders = ids.map(() => "?").join(",");

  const { results } = await env.DB.prepare(`
    SELECT id, name, title, image, prediction
    FROM cards
    WHERE id IN (${placeholders})
  `).bind(...ids).all();

  return ids.map(id => results.find(card => card.id === id));
}

async function ensureReading(env, vkId) {
  const weekStart = getWeekStartMoscow();

  await env.DB.prepare(`
    INSERT OR IGNORE INTO users (vk_id)
    VALUES (?)
  `).bind(vkId).run();

  let reading = await env.DB.prepare(`
    SELECT *
    FROM weekly_readings
    WHERE vk_id = ? AND week_start = ?
  `).bind(vkId, weekStart).first();

  if (!reading) {
    const { results } = await env.DB.prepare(`
      SELECT id
      FROM cards
      WHERE active = 1
    `).all();

    if (results.length < 3) {
      throw new Error("Для гадания нужно минимум три активные карты");
    }

    const selected = shuffle(results).slice(0, 3);

    await env.DB.prepare(`
      INSERT OR IGNORE INTO weekly_readings
      (vk_id, week_start, card_1_id, card_2_id, card_3_id)
      VALUES (?, ?, ?, ?, ?)
    `).bind(
      vkId,
      weekStart,
      selected[0].id,
      selected[1].id,
      selected[2].id
    ).run();

    reading = await env.DB.prepare(`
      SELECT *
      FROM weekly_readings
      WHERE vk_id = ? AND week_start = ?
    `).bind(vkId, weekStart).first();
  }

  return reading;
}

async function readingData(env, reading) {
  const ids = [
    reading.card_1_id,
    reading.card_2_id,
    reading.card_3_id
  ];

  const cards = await getCards(env, ids);

  if (cards.some(card => !card)) {
    throw new Error("Не удалось загрузить карты расклада");
  }

  const pickedCard = reading.picked_index === null
    ? null
    : cards[reading.picked_index];

  return {
    week_start: reading.week_start,
    cards,
    picked_index: reading.picked_index,
    picked_card: pickedCard
  };
}

async function uploadPhotoOnServer(request) {
  const form = await request.formData();
  const blob = form.get("photo");
  const accessToken = form.get("access_token");

  if (!blob || typeof blob.stream !== "function") {
    return json({ error: "PNG-файл не получен" }, 400);
  }

  if (!accessToken || typeof accessToken !== "string") {
    return json({ error: "Не передан токен VK" }, 400);
  }

  if (blob.size > 10 * 1024 * 1024) {
    return json({ error: "Изображение больше 10 МБ" }, 400);
  }

  // Получаем адрес загрузки через VK API
  const params = new URLSearchParams({
    access_token: accessToken,
    v: "5.199"
  });

  const serverResponse = await fetch(
    "https://api.vk.com/method/photos.getWallUploadServer",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: params.toString()
    }
  );

  const serverData = await serverResponse.json();

  if (serverData.error) {
    throw new Error(
      "VK getWallUploadServer: " + serverData.error.error_msg
    );
  }

  const uploadUrl = serverData.response?.upload_url;

  if (!uploadUrl) {
    throw new Error("VK не вернул адрес загрузки");
  }

  // Передаём PNG серверу VK
  const uploadForm = new FormData();
  uploadForm.append("photo", blob, "literary-tarot.png");

  const uploadResponse = await fetch(uploadUrl, {
    method: "POST",
    body: uploadForm
  });

  if (!uploadResponse.ok) {
    throw new Error("Ошибка передачи PNG серверу VK");
  }

  const uploadData = await uploadResponse.json();

  if (!uploadData.photo || !uploadData.server || !uploadData.hash) {
    throw new Error("VK не принял PNG");
  }

  // Сохраняем фотографию на стене пользователя
  const saveParams = new URLSearchParams({
    access_token: accessToken,
    v: "5.199",
    photo: uploadData.photo,
    server: String(uploadData.server),
    hash: uploadData.hash
  });

  const saveResponse = await fetch(
    "https://api.vk.com/method/photos.saveWallPhoto",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/x-www-form-urlencoded"
      },
      body: saveParams.toString()
    }
  );

  const saveData = await saveResponse.json();

  if (saveData.error) {
    throw new Error(
      "VK photos.saveWallPhoto: " + saveData.error.error_msg
    );
  }

  const photo = saveData.response?.[0];

  if (!photo || !photo.id || !photo.owner_id) {
    throw new Error("VK не вернул сохранённую фотографию");
  }

  return json({ photo });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

try {
      // Загрузка PNG в ВКонтакте
      if (url.pathname === "/api/share/photo" && request.method === "POST") {
        try {
          return await uploadPhotoOnServer(request);
        } catch (error) {
          console.error("VK photo upload error:", error);
          return json({ error: error.message }, 500);
        }
      }
      // Список всех активных карт
      if (url.pathname === "/api/cards" && request.method === "GET") {
        const { results } = await env.DB.prepare(`
          SELECT id, name, title, image, prediction
          FROM cards
          WHERE active = 1
          ORDER BY id
        `).all();

        return json(results);
      }

      // Создание или получение недельного расклада
      if (url.pathname === "/api/reading/start" && request.method === "POST") {
        const body = await request.json();
        const vkId = String(body.vk_user_id || "");

        if (!/^\d+$/.test(vkId)) {
          return json({ error: "Некорректный VK ID" }, 400);
        }

        const reading = await ensureReading(env, vkId);

        return json(await readingData(env, reading));
      }

      // Выбор карты
      if (url.pathname === "/api/reading/pick" && request.method === "POST") {
        const body = await request.json();
        const vkId = String(body.vk_user_id || "");
        const index = Number(body.index);

        if (!/^\d+$/.test(vkId)) {
          return json({ error: "Некорректный VK ID" }, 400);
        }

        if (!Number.isInteger(index) || index < 0 || index > 2) {
          return json({ error: "Некорректный номер карты" }, 400);
        }

        const reading = await ensureReading(env, vkId);

        // Сохраняем выбор только один раз.
        await env.DB.prepare(`
          UPDATE weekly_readings
          SET picked_index = ?, picked_at = CURRENT_TIMESTAMP
          WHERE vk_id = ?
            AND week_start = ?
            AND picked_index IS NULL
        `).bind(index, vkId, reading.week_start).run();

        // Получаем фактически сохранённый результат.
        const updated = await env.DB.prepare(`
          SELECT *
          FROM weekly_readings
          WHERE vk_id = ? AND week_start = ?
        `).bind(vkId, reading.week_start).first();

        return json(await readingData(env, updated));
      }

      return env.ASSETS.fetch(request);

    } catch (error) {
      console.error("Worker error:", error);

      return json({
        error: "Внутренняя ошибка сервера"
      }, 500);
    }
  }
};
