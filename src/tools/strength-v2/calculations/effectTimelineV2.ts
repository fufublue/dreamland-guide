import type { EngineEffect } from '../../../engine/types/effect';

/**
 * 新版效果時間軸中的單次成功效果紀錄。
 *
 * 與舊版 TimedEffect 不同：這裡不建立效果群組，也不覆蓋同類效果。
 * 每次成功發動都保留獨立紀錄，交由 effectResolutionV2.ts 在計算目標傷害時解析重疊。
 */
export type RawTimedEffectV2 = {
    /** 同一次施放中每筆效果的唯一識別，不代表效果覆蓋群組。 */
    applicationId: string;
    /** 原始解析結果，保留來源、範圍、目標及文字。 */
    effect: EngineEffect;
    appliedAt: number;
    expiresAt: number;
    magnitudeValue: number | null;
};

export type EffectTimelineStateV2 = {
    activeEffects: RawTimedEffectV2[];
    probability: number;
};

export type EffectTimelineResultV2 = {
    states: EffectTimelineStateV2[];
    warnings: string[];
};


/**
 * 產生不依來源 ID／來源文字區分的傷害效果歷史識別值。
 * 只有會影響目標解析、效果分組、幅度或持續時間的欄位參與狀態比較，
 * 讓不同來源但效果結果完全相同的機率分支可以合併。
 */
// 效果紀錄建立後不會再修改；不同分支會大量共用同一批紀錄物件。
// 以 WeakMap 快取單筆紀錄的識別字串，避免每次建立搜尋 memo key 時，
// 都重新 JSON.stringify 長歷史中的每一筆效果。WeakMap 不會阻止舊紀錄回收。
const damageEffectRecordKeyCache = new WeakMap<RawTimedEffectV2, string>();

function getDamageEffectRecordKeyV2(record: RawTimedEffectV2): string {
    const cached = damageEffectRecordKeyCache.get(record);
    if (cached !== undefined) return cached;

    const key = JSON.stringify({
        appliedAt: record.appliedAt,
        expiresAt: record.expiresAt,
        magnitudeValue: record.magnitudeValue,
        action: record.effect.action,
        targetSide: record.effect.targetSide,
        range: record.effect.range,
        targetEnemyId: record.effect.targetEnemyId ?? null,
        category: record.effect.category,
        attribute: record.effect.attribute,
        magnitude: record.effect.magnitude,
        value: record.effect.value,
    });
    damageEffectRecordKeyCache.set(record, key);
    return key;
}

// 效果歷史陣列採不可變方式傳遞：新增效果、清除效果時都會建立新陣列，
// 搜尋分支不會原地 push／splice。相同陣列會在大量搜尋狀態間重複使用，
// 因此直接快取整份歷史的狀態鍵，避免每次都重新 Set、排序及 JSON.stringify。
const damageEffectHistoryStateKeyCache = new WeakMap<RawTimedEffectV2[], string>();

export function getDamageEffectHistoryStateKeyV2(records: RawTimedEffectV2[]): string {
    const cached = damageEffectHistoryStateKeyCache.get(records);
    if (cached !== undefined) return cached;

    // 相同語意、相同施放時間與期限的重複紀錄，對效果解析沒有額外影響。
    // 直接排序後原地去重，避免 Set + Array.from 產生額外容器與配置；
    // 最終字串仍是排序後的唯一紀錄清單，與原本狀態鍵完全相同。
    const serializedRecords = records.map(getDamageEffectRecordKeyV2);
    serializedRecords.sort();

    let uniqueCount = 0;
    for (let index = 0; index < serializedRecords.length; index += 1) {
        const recordKey = serializedRecords[index];
        if (uniqueCount === 0 || serializedRecords[uniqueCount - 1] !== recordKey) {
            serializedRecords[uniqueCount] = recordKey;
            uniqueCount += 1;
        }
    }
    serializedRecords.length = uniqueCount;

    const key = JSON.stringify(serializedRecords);
    damageEffectHistoryStateKeyCache.set(records, key);
    return key;
}

export function createInitialEffectTimelineStateV2(): EffectTimelineStateV2[] {
    return [{ activeEffects: [], probability: 1 }];
}

function parsePercent(value: string | null | undefined): number | null {
    if (!value) return null;
    const match = value.match(/-?\d+(?:\.\d+)?/);
    if (!match) return null;
    const parsed = Number(match[0]);
    return Number.isFinite(parsed) ? parsed : null;
}

function parseChance(chance: string | null | undefined): number | null {
    if (!chance || !chance.trim()) return 1;
    const value = parsePercent(chance);
    if (value === null) return null;
    return Math.max(0, Math.min(100, value)) / 100;
}

function parseDurationSeconds(duration: string | null | undefined): number | null {
    if (!duration || !duration.trim()) return null;
    const match = duration.trim().match(/(\d+(?:\.\d+)?)\s*(秒|分鐘|分)/);
    if (!match) return null;
    const value = Number(match[1]);
    if (!Number.isFinite(value) || value < 0) return null;
    return match[2] === '秒' ? value : value * 60;
}

function isImmediateEffect(effect: EngineEffect): boolean {
    const text = effect.originalText || '';
    return (
        effect.action === 'heal' ||
        effect.action === 'clear' ||
        /回血|治療|清除|必殺值|立即退場/.test(text) ||
        /自身生命\d+%以上/.test(text)
    );
}

/**
 * 建立狀態識別值。原始效果資料也納入比較，避免不同來源或不同目標
 * 的效果狀態被錯誤合併；效果紀錄順序則不影響識別。
 */
function createStateKey(state: EffectTimelineStateV2): string {
    return getDamageEffectHistoryStateKeyV2(state.activeEffects);
}

export function mergeEffectTimelineStatesV2(
    states: EffectTimelineStateV2[],
): EffectTimelineStateV2[] {
    const merged = new Map<string, EffectTimelineStateV2>();

    for (const state of states) {
        if (state.probability <= 0) continue;
        const key = createStateKey(state);
        const existing = merged.get(key);
        if (existing) {
            existing.probability += state.probability;
        } else {
            // activeEffects 不會被原地修改，可安全共用不可變陣列。
            merged.set(key, {
                activeEffects: state.activeEffects,
                probability: state.probability,
            });
        }
    }

    return Array.from(merged.values());
}

/**
 * 在技能施放時建立新版時間軸分支。
 *
 * - 每筆效果各自依機率判定。
 * - 未標示機率視為 100%。
 * - 不拆分雙攻／雙防，避免拆分後變成兩次獨立機率判定。
 * - 不依效果種類或來源覆蓋紀錄；所有成功施放的紀錄都先保留。
 * - 效果到期時間等於施放時間時，仍保留至當次傷害計算結束。
 */
export function applyEffectsAtCastV2(
    states: EffectTimelineStateV2[],
    effects: EngineEffect[],
    castTime: number,
): EffectTimelineResultV2 {
    // 不在施放新效果時刪除已過期的原始紀錄。
    // 某筆較強效果可能已被「到期前施加的較弱效果」刷新期限；
    // 即使較強效果自己的 expiresAt 已經過去，解析器仍需要它的幅度，
    // 才能將較強幅度延續到刷新後的新期限。
    // 時間軸紀錄採不可變方式使用；初始分支可直接共用陣列，
    // 避免每次施放都複製整段歷史。新增成功效果時才建立新陣列。
    let currentStates = states;

    const warnings: string[] = [];

    effects.forEach((effect, effectIndex) => {
        if (isImmediateEffect(effect)) return;

        const durationSeconds = parseDurationSeconds(effect.duration);
        if (durationSeconds === null) {
            warnings.push(
                `效果持續時間未提供或無法辨識：「${effect.duration || '空白'}」，此效果暫不加入新版時間軸。`,
            );
            return;
        }

        const chance = parseChance(effect.chance);
        if (chance === null) {
            warnings.push(
                `效果發動機率無法辨識：「${effect.chance}」，此效果暫不加入新版時間軸。`,
            );
            return;
        }
        if (chance <= 0) return;

        const magnitudeValue =
            parsePercent(effect.magnitude) ?? parsePercent(effect.value);
        const applicationId = `${effect.id}@${castTime}#${effectIndex}`;
        const record: RawTimedEffectV2 = {
            applicationId,
            effect,
            appliedAt: castTime,
            expiresAt: castTime + durationSeconds,
            magnitudeValue,
        };

        const nextStates: EffectTimelineStateV2[] = [];
        for (const state of currentStates) {
            if (chance < 1) {
                nextStates.push({
                    activeEffects: [...state.activeEffects],
                    probability: state.probability * (1 - chance),
                });
            }
            nextStates.push({
                activeEffects: [...state.activeEffects, record],
                probability: state.probability * chance,
            });
        }
        currentStates = mergeEffectTimelineStatesV2(nextStates);
    });

    return {
        states: currentStates,
        warnings: Array.from(new Set(warnings)),
    };
}

/** 取得指定時間點仍有效的原始效果紀錄（到期時間包含邊界）。 */
export function getActiveEffectsAtTimeV2(
    state: EffectTimelineStateV2,
    time: number,
): RawTimedEffectV2[] {
    return state.activeEffects.filter(
        item => item.appliedAt <= time && item.expiresAt >= time,
    );
}

/**
 * 新版時間軸暫時保留完整原始紀錄，不在單次傷害後直接刪除到期紀錄。
 * 解析器需要歷史紀錄，才能判斷較弱的新效果是否刷新了較強舊效果的期限。
 * 後續若要降低長戰鬥的記憶體用量，應在「效果鏈解析完成」後安全壓縮，
 * 不可只用單筆原始紀錄的 expiresAt 作為刪除依據。
 */
export function expireEffectsAfterDamageV2(
    state: EffectTimelineStateV2,
    _actionTime: number,
): EffectTimelineStateV2 {
    return {
        activeEffects: [...state.activeEffects],
        probability: state.probability,
    };
}
