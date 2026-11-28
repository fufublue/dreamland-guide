import type { ActivityDataResponse, ActivityEvent } from "../types";
import { DATA_VERSIONS } from "./dataVersions";
import { fetchWithVersionCache } from "../versionCache";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isActivityEvent(value: unknown): value is ActivityEvent {
  if (!isRecord(value)) return false;

  const requiredStringFields = [
    "id",
    "cnStartDate",
    "startDate",
    "endDate",
    "dateText",
    "rerun",
    "name",
    "type",
  ];

  if (!requiredStringFields.every((field) => typeof value[field] === "string")) {
    return false;
  }

  if (value.images !== undefined && !isRecord(value.images)) return false;
  if (value.note !== undefined && typeof value.note !== "string") return false;
  if (value.link !== undefined && typeof value.link !== "string") return false;

  return true;
}

function validateActivityData(value: unknown): ActivityDataResponse {
  if (!isRecord(value)) {
    throw new Error("活動資料格式錯誤：最外層必須是物件。");
  }

  if (
    value.success !== true ||
    typeof value.updatedAt !== "string" ||
    !Array.isArray(value.events)
  ) {
    throw new Error("活動資料格式錯誤：缺少 success、updatedAt 或 events。");
  }

  if (!value.events.every(isActivityEvent)) {
    throw new Error("活動資料格式錯誤：有活動缺少新版必要欄位。");
  }

  const events = value.events;
  const ids = new Set<string>();

  for (const event of events) {
    if (ids.has(event.id)) {
      throw new Error(`活動資料格式錯誤：活動 ID 重複（${event.id}）。`);
    }
    ids.add(event.id);
  }

  return {
    success: true,
    updatedAt: value.updatedAt,
    count: typeof value.count === "number" ? value.count : events.length,
    events,
  };
}

/** 統一讀取 GitHub Pages 上的新版活動 JSON，供各功能共用。 */
export async function loadActivityData(): Promise<ActivityDataResponse> {
  return fetchWithVersionCache(
    "activity-data",
    DATA_VERSIONS.activityData,
    async () => {
      const response = await fetch(
        `${import.meta.env.BASE_URL}data/activities.json`,
        { cache: "no-cache" },
      );

      if (!response.ok) {
        throw new Error(`活動資料讀取失敗（HTTP ${response.status}）。`);
      }

      const rawData: unknown = await response.json();
      return validateActivityData(rawData);
    },
  );
}
