
import type { ToolGroup } from "../types";

export const toolGroups: ToolGroup[] = [
    {
        id: "gacha",
        title: "抽卡與資源",
        description: "計算抽卡資源及查詢卡池資訊",
        tools: [
            {
                id: "gacha-calculator",
                title: "抽卡資源計算",
                description: "計算目前資源與抽卡所需數量",
                icon: "gacha-calculator.svg",
            },
            {
                id: "pool-search",
                title: "混池範圍查詢",
                description: "查詢角色混池與卡池範圍",
                icon: "pool-search.svg",
            },
            {
                id: "seventy-converter",
                title: "挑戰券換算",
                description: "換算挑戰券與相關資源",
                icon: "challenge-ticket-converter.svg",
            },
        ],
    },
    {
        id: "lookup",
        title: "效果資料查詢",
        description: "查找遊戲內技能效果及對應角色",
        tools: [
            {
                id: "function-search",
                title: "功能查找",
                description: "查找擁有目標效果的角色",
                icon: "function-search.svg",
            },
        ],
    },
    {
        id: "analysis",
        title: "角色分析與模擬",
        description: "分析角色能力及戰鬥表現",
        tools: [
            {
                id: "strength-calculator",
                title: "強度計算",
                description: "計算及比較角色的戰鬥表現",
                icon: "新強度計算.svg",
            },
            {
                id: "specified-comparison",
                title: "指定比較",
                description: "自行選擇兩位角色及各自條件，比較戰鬥表現",
                icon: "新指定比較.svg",
            },
            {
                id: "stack-score-simulator",
                title: "疊分樂模擬",
                description: "模擬三人隊伍在第三波的共同戰鬥表現",
                icon: "疊分樂模擬.svg",
            },
        ],
    },
];
