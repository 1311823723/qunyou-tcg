import { lessonById, type LessonId } from "../lib/battle-practice";

const prefix = "qunyou-tutorial-v1:";
export function clearedLesson(id: LessonId) { return localStorage.getItem(prefix + id) === "cleared"; }
export function saveLesson(id: LessonId, room: string, cleared: boolean) {
  if (cleared) localStorage.setItem(prefix + id, "cleared");
  localStorage.setItem(prefix + "room", JSON.stringify({ id, room, cleared }));
}
export function lastLesson(): { id: LessonId; room: string; cleared: boolean } | undefined {
  try {
    const entry = JSON.parse(localStorage.getItem(prefix + "room") || "null");
    if (lessonById(entry?.id) && /^[A-Z0-9]{6}$/.test(entry.room)) return entry;
  } catch { /* Start from the level list when saved progress is unreadable. */ }
}
