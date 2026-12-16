import { ensureDailyNews, NEWS_DAILY_COUNT, peekDailyNews } from "./techNews.js";

/**
 * Background pack maintenance is intentionally news-only.
 * Quiz questions are read from the existing database pool; no AI generation runs here.
 */
async function fillDailyPack() {
  const news = await peekDailyNews();
  if (news.length < NEWS_DAILY_COUNT) {
    const filled = await ensureDailyNews();
    console.log(`[daily-pack] news count=${filled.length}`);
  }
}

export function startDailyPackCron() {
  const tickMs = 15 * 60 * 1000;
  const run = () => {
    void fillDailyPack().catch((err) => console.warn("[daily-pack]", err));
  };
  setTimeout(run, 25_000);
  const timer = setInterval(run, tickMs);
  if (typeof timer === "object" && "unref" in timer) timer.unref();
}
