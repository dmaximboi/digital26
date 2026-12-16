import { prisma } from "../db/prisma.js";

export const QUIZ_PLAY = 10;
export const QUIZ_PACK = 50;

export type StoredQuestion = {
  id: string;
  prompt: string;
  choices: string[];
  answerIndex: number;
};

export type PublicQuestion = {
  id: string;
  prompt: string;
  choices: string[];
};

function utcDateKey(d = new Date()): string {
  return d.toISOString().slice(0, 10);
}

export function quizDateFromKey(key: string): Date {
  return new Date(`${key}T00:00:00.000Z`);
}

function promptKey(prompt: string): string {
  return prompt.trim().toLowerCase().replace(/\s+/g, " ");
}

export function asStoredQuestions(raw: unknown): StoredQuestion[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter((row): row is StoredQuestion => {
    if (!row || typeof row !== "object") return false;
    const q = row as StoredQuestion;
    return (
      typeof q.id === "string" &&
      typeof q.prompt === "string" &&
      Array.isArray(q.choices) &&
      q.choices.length >= 3 &&
      q.choices.length <= 6 &&
      q.choices.every((choice) => typeof choice === "string") &&
      Number.isInteger(q.answerIndex) &&
      q.answerIndex >= 0 &&
      q.answerIndex < q.choices.length
    );
  });
}

export function toPublicQuestions(questions: StoredQuestion[]): PublicQuestion[] {
  return questions.map(({ id, prompt, choices }) => ({ id, prompt, choices }));
}

/** Read-only quiz retrieval. AI question generation has been deliberately removed. */
export async function peekDailyQuiz(dateKey = utcDateKey()) {
  const quizDate = quizDateFromKey(dateKey);
  let existing = await prisma.dailyQuiz.findUnique({ where: { quizDate } });
  let kept = existing ? asStoredQuestions(existing.questions) : [];
  if (kept.length === 0) {
    existing = await prisma.dailyQuiz.findFirst({ orderBy: { quizDate: "desc" } });
    kept = existing ? asStoredQuestions(existing.questions) : [];
  }
  return { existing, kept };
}

export async function peekQuizPack(
  count = QUIZ_PACK,
  exclude: string[] = [],
): Promise<StoredQuestion[]> {
  const take = Math.min(Math.max(count, 1), 80);
  const excludeSet = new Set(exclude.filter(Boolean));
  const rows = await prisma.dailyQuiz.findMany({
    orderBy: { quizDate: "desc" },
    take: 10,
  });
  const out: StoredQuestion[] = [];
  const seenPrompt = new Set<string>();
  const seenId = new Set<string>();
  for (const row of rows) {
    for (const q of asStoredQuestions(row.questions)) {
      const key = promptKey(q.prompt);
      if (!key || excludeSet.has(q.id) || seenId.has(q.id) || seenPrompt.has(key)) continue;
      seenId.add(q.id);
      seenPrompt.add(key);
      out.push(q);
      if (out.length >= take) return out;
    }
  }
  return out;
}

export function todayKey(): string {
  return utcDateKey();
}
