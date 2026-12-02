// src/cards.js
export const CARDS = [
  {
    id: 1,
    name: "Бильбо Бэггинс",
    image: "https://ВАШ_РАЗДЕЛ_GITHUB/raw/main/ПАПКА/bilbo.jpg",
    prediction: "Описание"
  },
  // ... остальные карты
];

// src/index.js
import { CARDS } from './cards.js';

function getWeekKey(d) {
  // yyyy-WW (ISO week)
  const date = d ? new Date(d) : new Date();
  const year = date.getUTCFullYear();
  const onejan = new Date(Date.UTC(year, 0, 1));
  const week = Math.ceil((((date - onejan) / 86400000) + onejan.getUTCDay() + 1) / 7);
  return `${year}-${week}`;
}

async function getUserReading(db, vk_id) {
  // Получает запись о гадании (если она была)
  const week = getWeekKey();
  const row = await db.prepare(
    'SELECT * FROM readings WHERE vk_id=? AND week=?'
  ).bind(vk_id, week).first();
  return row;
}

async function saveReading(db, vk_id, week, cards) {
  // Фиксирует старт гадания
  await db.prepare(
    'INSERT OR REPLACE INTO readings (vk_id, week, cards) VALUES (?, ?, ?)'
  ).bind(vk_id, week, JSON.stringify(cards)).run();
}

async function pickCard(db, vk_id, picked_index) {
  const week = getWeekKey();
  await db.prepare(
    'UPDATE readings SET picked_index=? WHERE vk_id=? AND week=?'
  ).bind(picked_index, vk_id, week).run();
}

export default {
  async fetch(request, env, ctx) {
    // Парсим url и query
    const url = new URL(request.url);
    const db = env.DB; // Ваш binding к D1 в wrangler.toml/.json
    const path = url.pathname;

    if (path === '/api/reading/status') {
      const vk_id = url.searchParams.get('vk_id');
      if (!vk_id) return new Response('Bad Request', { status: 400 });

      const row = await getUserReading(db, vk_id);
      if (row) {
        let cards = JSON.parse(row.cards);
        let result = null;
        if (row.picked_index !== null && row.picked_index !== undefined) {
          const card_id = cards[row.picked_index];
          result = CARDS.find(c => c.id === card_id);
        }
        return Response.json({
          blocked: true,
          week: row.week,
          picked: row.picked_index,
          cards,
          result
        });
      } else {
        return Response.json({ blocked: false });
      }
    }

    if (path === '/api/reading/start' && request.method === 'POST') {
      const body = await request.json();
      const vk_id = body.vk_id;
      if (!vk_id) return new Response('Bad Request', { status: 400 });
      const week = getWeekKey();

      // Проверка: уже гадал или нет
      const row = await getUserReading(db, vk_id);
      if (row) {
        return new Response('Already guessed', { status: 429 });
      }
      // Генерируем 3 уникальных карты
      const ids = Array.from(CARDS.map(c => c.id));
      for (let i = ids.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [ids[i], ids[j]] = [ids[j], ids[i]];
      }
      const chosen = ids.slice(0, 3);
      await saveReading(db, vk_id, week, chosen);

      return Response.json({ cards: chosen });
    }

    if (path === '/api/reading/pick' && request.method === 'POST') {
      const body = await request.json();
      const vk_id = body.vk_id;
      const picked_index = body.picked_index;
      if (!vk_id || (picked_index === undefined)) return new Response('Bad Request', { status: 400 });

      const row = await getUserReading(db, vk_id);
      if (!row) return new Response('Not Started', { status: 400 });

      if (row.picked_index !== null && row.picked_index !== undefined)
        return new Response('Already Picked', { status: 429 });

      await pickCard(db, vk_id, picked_index);

      const cards = JSON.parse(row.cards);
      const card_id = cards[picked_index];
      const result = CARDS.find(c => c.id === card_id);

      return Response.json({ result });
    }

    // По умолчанию — 404.
    return new Response('Not found', { status: 404 });
  }
}
