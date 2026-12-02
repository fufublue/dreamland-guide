
/* ===== 主導覽頁面 ===== */

export type PageId =
    | "home"
    | "events"
    | "tools"
    | "database"
    | "personal";

export interface NavigationItem {
    id: PageId;
    label: string;
    icon: string;
    description: string;
}

/* ===== 工具中心 ===== */

export type ToolGroupId =
    | "gacha"
    | "lookup"
    | "analysis";

export type ToolId =
    | "gacha-calculator"
    | "pool-search"
    | "seventy-converter"
    | "function-search"
    | "physical-characters"
    | "magic-characters"
    | "strength-calculator"
    | "specified-comparison"
    | "stack-score-simulator";

export interface ToolItem {
    id: ToolId;
    title: string;
    description: string;
    icon: string;
}

export interface ToolGroup {
    id: ToolGroupId;
    title: string;
    description: string;
    tools: ToolItem[];
}

/* ===== 活動中心 ===== */

export interface ActivityImages {
    pool1?: string;
    pool2?: string;
    pool3?: string;
    freeCharacter?: string;
    ssr?: string;
    carriage?: string;
}

export interface ActivityEvent {
    /** 活動名稱 + 陸服首次開始日期，作為不受試算表列位影響的穩定 ID */
    id: string;
    /** 陸服活動開始日期（YYYY-MM-DD） */
    cnStartDate: string;
    /** 台服活動開始日期 */
    startDate: string;
    /** 台服活動結束日期 */
    endDate: string;
    /** 顯示用台服日期文字 */
    dateText: string;
    rerun: string;
    name: string;
    type: string;
    images?: ActivityImages;
    note?: string;
    link?: string;
}

/** GAS 與 GitHub 活動資料共用的外層回應格式 */
export interface ActivityDataResponse {
    success: boolean;
    updatedAt: string;
    count: number;
    events: ActivityEvent[];
}

/* ===== 活動中心共用型別 ===== */

export type ActivityView = "list" | "calendar";

export interface CalendarDay {
    date: Date;
    dateKey: string;
    isCurrentMonth: boolean;
    events: ActivityEvent[];
}

/* ===== 遊戲資料庫 ===== */

export type DatabaseItemId =
    | "physical-characters"
    | "magic-characters"
    | "monster-database";

    